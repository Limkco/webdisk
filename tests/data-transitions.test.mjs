import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';
import {
    addFile, batchRename, checkRestoreConflicts, createFolder, moveItems,
    renameFile, renameFolder, restoreItems, softDeleteItems
} from '../src/data.js';

const storage = { async remove() {} };
const file = (message_id, fileName, overrides = {}) => ({
    message_id, fileName, mimetype: 'text/plain', file_id: `objects/${message_id}`,
    thumb_file_id: null, tg_message_id: null, date: Date.now(), size: 1, ...overrides
});
const add = (db, userId, folderId, id, name, storageId = null) => addFile(
    db, file(id, name), folderId, userId, 'webdav', storageId
);
const get = (db, sql, params = []) => db.get(sql, params);

function failFirstRun(db, predicate) {
    let failed = false;
    return {
        get: (...args) => db.get(...args),
        all: (...args) => db.all(...args),
        run: (sql, params) => {
            if (!failed && predicate(sql, params)) {
                failed = true;
                throw new Error('UNIQUE constraint failed: simulated');
            }
            return db.run(sql, params);
        }
    };
}

test('soft delete expands folder trees, revokes shares, rejects locked paths/mounts, and supports explicit override', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;

    assert.deepEqual(await softDeleteItems(db, null, null, userId), { success: true });
    const plain = await createFolder(db, 'Plain', rootId, userId);
    const child = await createFolder(db, 'Child', plain.id, userId);
    await add(db, userId, child.id, 'plain-file', 'plain.txt');
    await db.run(
        `INSERT INTO shares (token, item_type, item_id, user_id, created_at) VALUES ('plain-share', 'file', 'plain-file', ?, ?)`,
        [userId, Date.now()]
    );
    assert.deepEqual(await softDeleteItems(db, [], [plain.id], userId), { success: true });
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [plain.id])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [child.id])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT is_deleted, share_token FROM files WHERE message_id = ?', ['plain-file'])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM shares WHERE token = ?', ['plain-share'])).n, 0);

    const lockedParent = await createFolder(db, 'Locked parent', rootId, userId);
    const lockedChild = await createFolder(db, 'Locked child', lockedParent.id, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', lockedChild.id]);
    await add(db, userId, lockedChild.id, 'locked-file', 'locked.txt');
    await assert.rejects(softDeleteItems(db, [], [lockedChild.id], userId), /已加密保护/);
    await assert.rejects(softDeleteItems(db, [], [lockedParent.id], userId), /已加密保护/);
    await assert.rejects(softDeleteItems(db, ['locked-file'], [], userId), /已加密目录/);
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [lockedParent.id])).is_deleted, 0);
    assert.deepEqual(await softDeleteItems(db, [], [lockedParent.id], userId, { allowLocked: true }), { success: true });

    const mounted = await createFolder(db, 'Mounted', rootId, userId);
    await db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['source-a', '/remote', mounted.id]);
    await assert.rejects(softDeleteItems(db, [], [mounted.id], userId), /包含挂载点/);
    await assert.rejects(softDeleteItems(db, ['missing-file'], [], userId), /文件不存在或无权删除/);
    await assert.rejects(softDeleteItems(db, [], [999999], userId), /目录不存在或无权删除/);
});

test('moveItems covers conflict rename/skip/overwrite, folder merging, cycle guards, and source locks', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;

    assert.deepEqual(await moveItems(db, storage, null, null, rootId, userId), { success: true });
    assert.deepEqual(await moveItems(db, storage, [], [rootId], rootId, userId), { success: true });
    await assert.rejects(moveItems(db, storage, [], [], 999999, userId), /目标文件夹不存在/);
    const alreadyInTarget = await createFolder(db, 'Already in target', rootId, userId);
    assert.deepEqual(await moveItems(db, storage, [], [alreadyInTarget.id], rootId, userId), { success: true });

    const skipSource = await createFolder(db, 'Skip source', rootId, userId);
    const skipTarget = await createFolder(db, 'Skip target', rootId, userId);
    await add(db, userId, skipSource.id, 'skip-source-conflict', 'same.txt');
    await add(db, userId, skipTarget.id, 'skip-target-conflict', 'same.txt');
    await add(db, userId, skipSource.id, 'skip-source-free', 'free.txt');
    const skipFolder = await createFolder(db, 'Folder clash', skipSource.id, userId);
    const targetSkipFolder = await createFolder(db, 'Folder clash', skipTarget.id, userId);
    await add(db, userId, skipFolder.id, 'skip-child-file', 'inside.txt');
    assert.deepEqual(await moveItems(db, storage, ['skip-source-conflict', 'skip-source-free'], [skipFolder.id], skipTarget.id, userId, 'skip'), { success: true });
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['skip-source-conflict'])).folder_id, skipSource.id);
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['skip-source-free'])).folder_id, skipTarget.id);
    assert.equal((await get(db, 'SELECT parent_id FROM folders WHERE id = ?', [skipFolder.id])).parent_id, skipSource.id);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [targetSkipFolder.id])).n, 1);

    const renameSource = await createFolder(db, 'Rename source', rootId, userId);
    const renameTarget = await createFolder(db, 'Rename target', rootId, userId);
    await add(db, userId, renameSource.id, 'rename-source-file', 'same.txt');
    await add(db, userId, renameTarget.id, 'rename-target-file', 'same.txt');
    const renameFolder = await createFolder(db, 'Folder clash', renameSource.id, userId);
    await createFolder(db, 'Folder clash', renameTarget.id, userId);
    await moveItems(db, storage, ['rename-source-file'], [renameFolder.id], renameTarget.id, userId, 'rename');
    assert.equal((await get(db, 'SELECT fileName, folder_id FROM files WHERE message_id = ?', ['rename-source-file'])).fileName, 'same (1).txt');
    assert.deepEqual(await get(db, 'SELECT name, parent_id FROM folders WHERE id = ?', [renameFolder.id]), { name: 'Folder clash (1)', parent_id: renameTarget.id });

    const mergeSource = await createFolder(db, 'Merge source', rootId, userId);
    const mergeTarget = await createFolder(db, 'Merge target', rootId, userId);
    const mergeTargetRoot = await createFolder(db, 'Merge source', mergeTarget.id, userId);
    await add(db, userId, mergeSource.id, 'merge-file-live', 'same.txt');
    await add(db, userId, mergeTarget.id, 'merge-file-old', 'same.txt');
    await add(db, userId, mergeSource.id, 'merge-file-free', 'free.txt');
    const sourceChild = await createFolder(db, 'Nested', mergeSource.id, userId);
    const targetChild = await createFolder(db, 'Nested', mergeTargetRoot.id, userId);
    await add(db, userId, sourceChild.id, 'merge-nested-live', 'nested.txt');
    await add(db, userId, targetChild.id, 'merge-nested-old', 'nested.txt');
    await add(db, userId, sourceChild.id, 'merge-nested-free', 'free-nested.txt');
    assert.deepEqual(await moveItems(db, storage, ['merge-file-live', 'merge-file-free'], [mergeSource.id], mergeTarget.id, userId, 'overwrite'), { success: true });
    assert.equal((await get(db, 'SELECT folder_id, is_deleted FROM files WHERE message_id = ?', ['merge-file-live'])).folder_id, mergeTarget.id);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-file-old'])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['merge-file-free'])).folder_id, mergeTarget.id);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [mergeSource.id])).n, 0);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [sourceChild.id])).n, 0);
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['merge-nested-live'])).folder_id, targetChild.id);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-nested-old'])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['merge-nested-free'])).folder_id, targetChild.id);

    await assert.rejects(moveItems(db, storage, [], [], 'not-a-number', userId), /无效的目标文件夹/);
    await assert.rejects(moveItems(db, storage, ['not-found'], [], rootId, userId), /文件不存在或无权访问/);
    await assert.rejects(moveItems(db, storage, [], [999999], rootId, userId), /文件夹不存在或无权访问/);
    const moveIntoSelf = await createFolder(db, 'nested target', renameFolder.id, userId);
    await assert.rejects(moveItems(db, storage, [], [renameFolder.id], moveIntoSelf.id, userId), /自身或子目录/);

    const parentLocked = await createFolder(db, 'Parent locked', rootId, userId);
    const childToMove = await createFolder(db, 'Move child', parentLocked.id, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', parentLocked.id]);
    await assert.rejects(moveItems(db, storage, [], [childToMove.id], rootId, userId), /已加密/);
    const protectedFile = 'locked-move-file';
    await add(db, userId, parentLocked.id, protectedFile, 'protected.txt');
    await assert.rejects(moveItems(db, storage, [protectedFile], [], rootId, userId), /已加密目录/);

    const protectedTree = await createFolder(db, 'Tree with lock', rootId, userId);
    const protectedDescendant = await createFolder(db, 'Locked descendant', protectedTree.id, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', protectedDescendant.id]);
    await assert.rejects(moveItems(db, storage, [], [protectedTree.id], rootId, userId), /受密码保护的目录/);
});

test('moveItems propagates failed writes when no trashed collision can be repaired', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const source = await createFolder(db, 'Failure source', rootId, userId);
    const target = await createFolder(db, 'Failure target', rootId, userId);
    await add(db, userId, source.id, 'move-write-error', 'write-error.txt');
    await add(db, userId, source.id, 'move-unique-error', 'unique-error.txt');
    const folder = await createFolder(db, 'Folder write error', source.id, userId);

    const failRun = (predicate, message) => ({
        get: (...args) => db.get(...args),
        all: (...args) => db.all(...args),
        run(sql, params) {
            if (predicate(sql)) throw new Error(message);
            return db.run(sql, params);
        }
    });
    const failedFileWrite = failRun(sql => sql.startsWith('UPDATE files SET folder_id = ?'), 'write unavailable');
    await assert.rejects(moveItems(failedFileWrite, storage, ['move-write-error'], [], target.id, userId), /write unavailable/);
    const unresolvedUnique = failRun(sql => sql.startsWith('UPDATE files SET folder_id = ?'), 'UNIQUE simulated');
    await assert.rejects(moveItems(unresolvedUnique, storage, ['move-unique-error'], [], target.id, userId), /UNIQUE simulated/);
    const failedFolderWrite = failRun(sql => sql.startsWith('UPDATE folders SET parent_id = ?'), 'folder write unavailable');
    await assert.rejects(moveItems(failedFolderWrite, storage, [], [folder.id], target.id, userId), /folder write unavailable/);
});

test('moveItems reports a file that disappears after storage-source preflight', async () => {
    const config = { storages: [{ id: 'storage-a', type: 's3', name: 'Storage A', config: {} }] };
    const target = { id: 1, user_id: 9, name: '/', parent_id: null, is_deleted: 0, deleted_at: null };
    const db = {
        async get(sql) {
            if (sql.includes('SELECT f.*, status.is_path_foreign_mount')) return target;
            if (sql.includes('SELECT id, parent_id, storage_id, mount_source_id FROM folders')) {
                return { id: 1, parent_id: null, storage_id: 'storage-a', mount_source_id: null };
            }
            return null;
        },
        async all(sql) {
            if (sql.includes('SELECT CAST(message_id AS TEXT) AS message_id')) {
                return [{ message_id: 'racy-file', fileName: 'racy.txt', folder_id: 1 }];
            }
            return [];
        },
        async run() { return { meta: { changes: 1 } }; }
    };
    await assert.rejects(moveItems(db, storage, ['racy-file'], [], 1, 9, 'rename', { config }), /文件不存在或无权访问/);
});

test('moveItems resolves legacy UNIQUE collisions from trashed entries and blocks cross-source moves', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const source = await createFolder(db, 'Source', rootId, userId);
    const target = await createFolder(db, 'Target', rootId, userId);

    await add(db, userId, source.id, 'file-to-move', 'unique.txt');
    await add(db, userId, target.id, 'trash-file-name', 'unique.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'trash-file-name']);
    const dbWithUnique = failFirstRun(db, sql => sql.startsWith('UPDATE files SET folder_id = ?, fileName = ?'));
    await moveItems(dbWithUnique, storage, ['file-to-move'], [], target.id, userId, 'rename');
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['file-to-move'])).folder_id, target.id);
    assert.match((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', ['trash-file-name'])).fileName, /_deleted_/);

    const movedFolder = await createFolder(db, 'Legacy folder', source.id, userId);
    const trashedConflict = await createFolder(db, 'Legacy folder', target.id, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), trashedConflict.id]);
    await moveItems(db, storage, [], [movedFolder.id], target.id, userId, 'rename');
    assert.equal((await get(db, 'SELECT parent_id FROM folders WHERE id = ?', [movedFolder.id])).parent_id, target.id);
    assert.match((await get(db, 'SELECT name FROM folders WHERE id = ?', [trashedConflict.id])).name, /_deleted_/);

    const crossSource = await createFolder(db, 'Source A', rootId, userId);
    const otherTarget = await createFolder(db, 'Source B', rootId, userId);
    await db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['source-a', crossSource.id]);
    await db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['source-b', otherTarget.id]);
    await add(db, userId, crossSource.id, 'cross-source-file', 'cross.txt', 'source-a');
    const config = { storages: [
        { id: 'source-a', type: 'webdav', name: 'Source A', config: { endpoint: 'https://a.test/dav' } },
        { id: 'source-b', type: 'webdav', name: 'Source B', config: { endpoint: 'https://b.test/dav' } }
    ] };
    await assert.rejects(moveItems(db, storage, ['cross-source-file'], [], otherTarget.id, userId, 'rename', { config }), /不能跨存储源移动.*文件/);
    await assert.rejects(moveItems(db, storage, [], [crossSource.id], otherTarget.id, userId, 'rename', { config }), /不能跨存储源移动.*文件夹/);
    assert.deepEqual(await moveItems(db, storage, ['cross-source-file'], [], crossSource.id, userId, 'rename', { config }), { success: true });

    const rootA = await createFolder(db, 'A container', rootId, userId);
    const childA = await createFolder(db, 'A child', rootA.id, userId);
    await db.run('UPDATE folders SET storage_id = ? WHERE id IN (?, ?)', ['source-a', rootA.id, childA.id]);
    const foreignChild = await createFolder(db, 'Foreign mount', rootA.id, userId);
    await db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['source-b', '/remote', foreignChild.id]);
    await assert.rejects(moveItems(db, storage, [], [rootA.id], crossSource.id, userId, 'rename', { config }), /子树里|包含属于/);
});

test('mergeFolders retries file and folder moves after clearing legacy trashed UNIQUE occupants', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const source = await createFolder(db, 'Merge source', rootId, userId);
    const destination = await createFolder(db, 'Destination', rootId, userId);
    const target = await createFolder(db, 'Merge source', destination.id, userId);

    await add(db, userId, source.id, 'merge-unique-file', 'legacy.txt');
    await add(db, userId, target.id, 'merge-unique-trashed-file', 'legacy.txt');
    const trashedFolder = await createFolder(db, 'Legacy child', target.id, userId);
    const movedFolder = await createFolder(db, 'Legacy child', source.id, userId);
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'merge-unique-trashed-file']);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), trashedFolder.id]);

    const dbWithLegacyFileConstraint = failFirstRun(db, sql => sql.startsWith('UPDATE files SET folder_id = ?'));
    await moveItems(dbWithLegacyFileConstraint, storage, [], [source.id], destination.id, userId, 'overwrite');
    assert.equal((await get(db, 'SELECT folder_id FROM files WHERE message_id = ?', ['merge-unique-file'])).folder_id, target.id);
    assert.match((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', ['merge-unique-trashed-file'])).fileName, /_deleted_/);
    assert.equal((await get(db, 'SELECT parent_id FROM folders WHERE id = ?', [movedFolder.id])).parent_id, target.id);
    assert.match((await get(db, 'SELECT name FROM folders WHERE id = ?', [trashedFolder.id])).name, /_deleted_/);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [source.id])).n, 0);
});

test('restore conflicts support rename/skip/overwrite, root fallback, and stale unique rows', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;

    await add(db, userId, rootId, 'restore-file-rename', 'rename.txt');
    await add(db, userId, rootId, 'restore-file-live-rename', 'rename.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-file-rename']);
    assert.deepEqual(await checkRestoreConflicts(db, ['restore-file-rename'], [], userId), ['rename.txt']);
    const deletedConflictParent = await createFolder(db, 'Deleted conflict parent', rootId, userId);
    const orphanFolderConflict = await createFolder(db, 'Root folder clash', deletedConflictParent.id, userId);
    await createFolder(db, 'Root folder clash', rootId, userId);
    const orphanFileConflict = await createFolder(db, 'Deleted file parent', rootId, userId);
    await add(db, userId, orphanFileConflict.id, 'orphan-file-conflict', 'root-file-clash.txt');
    await add(db, userId, rootId, 'root-file-conflict', 'root-file-clash.txt');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?)', [Date.now(), deletedConflictParent.id, orphanFileConflict.id]);
    await assert.deepEqual(
        await checkRestoreConflicts(db, ['orphan-file-conflict', 'not-found'], [orphanFolderConflict.id, 999999], userId),
        ['Root folder clash', 'root-file-clash.txt']
    );
    await createFolder(db, 'Parentless folder clash', rootId, userId);
    const tempParent = await createFolder(db, 'Temporary parent', rootId, userId);
    const parentless = await createFolder(db, 'Parentless folder clash', tempParent.id, userId);
    await db.run('UPDATE folders SET parent_id = NULL WHERE id = ?', [parentless.id]);
    const nullFolderFile = await createFolder(db, 'Temporary file holder', rootId, userId);
    await add(db, userId, nullFolderFile.id, 'null-folder-file', 'root-null-clash.txt');
    await add(db, userId, rootId, 'root-null-file', 'root-null-clash.txt');
    await db.run('UPDATE files SET folder_id = NULL WHERE message_id = ?', ['null-folder-file']);
    assert.deepEqual(
        await checkRestoreConflicts(db, ['null-folder-file'], [parentless.id], userId),
        ['Parentless folder clash', 'root-null-clash.txt']
    );
    await restoreItems(db, storage, ['restore-file-rename'], [], userId, 'rename');
    assert.deepEqual(await get(db, 'SELECT fileName, is_deleted FROM files WHERE message_id = ?', ['restore-file-rename']), { fileName: 'rename (1).txt', is_deleted: 0 });

    await add(db, userId, rootId, 'restore-file-overwrite', 'overwrite.txt');
    await add(db, userId, rootId, 'restore-file-live-overwrite', 'overwrite.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-file-overwrite']);
    await restoreItems(db, storage, ['restore-file-overwrite'], [], userId, 'overwrite');
    assert.equal((await get(db, 'SELECT is_deleted, fileName FROM files WHERE message_id = ?', ['restore-file-overwrite'])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['restore-file-live-overwrite'])).is_deleted, 1);

    await add(db, userId, rootId, 'restore-file-skip', 'skip.txt');
    await add(db, userId, rootId, 'restore-file-live-skip', 'skip.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-file-skip']);
    await restoreItems(db, storage, ['restore-file-skip'], [], userId, 'skip');
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['restore-file-skip'])).is_deleted, 1);

    const deadParent = await createFolder(db, 'Deleted parent', rootId, userId);
    const restoreIntoRoot = await createFolder(db, 'Restore to root', deadParent.id, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), deadParent.id]);
    await add(db, userId, deadParent.id, 'restore-orphan-file', 'orphan.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-orphan-file']);
    await restoreItems(db, storage, ['restore-orphan-file'], [restoreIntoRoot.id], userId, 'rename');
    assert.equal((await get(db, 'SELECT parent_id, is_deleted FROM folders WHERE id = ?', [restoreIntoRoot.id])).parent_id, rootId);
    assert.equal((await get(db, 'SELECT folder_id, is_deleted FROM files WHERE message_id = ?', ['restore-orphan-file'])).folder_id, rootId);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['restore-orphan-file'])).is_deleted, 0);

    const staleParent = await createFolder(db, 'Stale parent', rootId, userId);
    const toRestore = await createFolder(db, 'Unique on restore', staleParent.id, userId);
    const trashedDuplicate = await createFolder(db, 'Unique on restore', rootId, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?)', [Date.now(), staleParent.id, trashedDuplicate.id]);
    await restoreItems(db, storage, [], [toRestore.id], userId, 'rename');
    assert.equal((await get(db, 'SELECT parent_id, is_deleted FROM folders WHERE id = ?', [toRestore.id])).parent_id, rootId);
    assert.match((await get(db, 'SELECT name FROM folders WHERE id = ?', [trashedDuplicate.id])).name, /_deleted_/);

    const uniqueFileParent = await createFolder(db, 'Unique file parent', rootId, userId);
    await add(db, userId, uniqueFileParent.id, 'restore-unique-source', 'legacy-restore.txt');
    await add(db, userId, rootId, 'restore-unique-trashed', 'legacy-restore.txt');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), uniqueFileParent.id]);
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id IN (?, ?)', [Date.now(), 'restore-unique-source', 'restore-unique-trashed']);
    const restoreDbWithLegacyFileConstraint = failFirstRun(db, sql => sql.startsWith('UPDATE files SET folder_id = ?, is_deleted = 0'));
    await restoreItems(restoreDbWithLegacyFileConstraint, storage, ['restore-unique-source'], [], userId, 'rename');
    assert.equal((await get(db, 'SELECT folder_id, is_deleted FROM files WHERE message_id = ?', ['restore-unique-source'])).folder_id, rootId);
    assert.match((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', ['restore-unique-trashed'])).fileName, /_deleted_/);

    const skippedFolder = await createFolder(db, 'Skip folder conflict', staleParent.id, userId);
    await createFolder(db, 'Skip folder conflict', rootId, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), skippedFolder.id]);
    await restoreItems(db, storage, [], [skippedFolder.id], userId, 'skip');
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [skippedFolder.id])).is_deleted, 1);

    const renamedFolder = await createFolder(db, 'Rename folder conflict', staleParent.id, userId);
    await createFolder(db, 'Rename folder conflict', rootId, userId);
    const restoreChild = await createFolder(db, 'Restore child', renamedFolder.id, userId);
    const restoreGrandchild = await createFolder(db, 'Restore grandchild', restoreChild.id, userId);
    await add(db, userId, restoreGrandchild.id, 'restore-deep-file', 'deep.txt');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?, ?)', [Date.now(), renamedFolder.id, restoreChild.id, restoreGrandchild.id]);
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-deep-file']);
    await restoreItems(db, storage, [], [renamedFolder.id], userId, 'rename');
    assert.equal((await get(db, 'SELECT name, parent_id, is_deleted FROM folders WHERE id = ?', [renamedFolder.id])).name, 'Rename folder conflict (1)');
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [restoreChild.id])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM folders WHERE id = ?', [restoreGrandchild.id])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['restore-deep-file'])).is_deleted, 0);

    const originalFolder = await createFolder(db, 'Folder conflict', staleParent.id, userId);
    const currentFolder = await createFolder(db, 'Folder conflict', rootId, userId);
    await add(db, userId, originalFolder.id, 'merge-restore-source', 'in.txt');
    await add(db, userId, currentFolder.id, 'merge-restore-target', 'in.txt');
    await add(db, userId, originalFolder.id, 'merge-restore-free', 'free.txt');
    const restoreNestedSource = await createFolder(db, 'Nested restore', originalFolder.id, userId);
    const restoreNestedTarget = await createFolder(db, 'Nested restore', currentFolder.id, userId);
    await add(db, userId, restoreNestedSource.id, 'merge-restore-nested-source', 'nested.txt');
    await add(db, userId, restoreNestedTarget.id, 'merge-restore-nested-target', 'nested.txt');
    const restoreFreeNested = await createFolder(db, 'Free nested restore', originalFolder.id, userId);
    await add(db, userId, restoreFreeNested.id, 'merge-restore-nested-free', 'free-nested.txt');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), originalFolder.id]);
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id IN (?, ?)', [Date.now(), 'merge-restore-source', 'merge-restore-free']);
    await restoreItems(db, storage, [], [originalFolder.id], userId, 'overwrite');
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [originalFolder.id])).n, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-source'])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-target'])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-free'])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-nested-source'])).is_deleted, 0);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-nested-target'])).is_deleted, 1);
    assert.equal((await get(db, 'SELECT COUNT(*) AS n FROM folders WHERE id = ?', [restoreNestedSource.id])).n, 0);
    assert.equal((await get(db, 'SELECT parent_id FROM folders WHERE id = ?', [restoreFreeNested.id])).parent_id, currentFolder.id);
    assert.equal((await get(db, 'SELECT is_deleted FROM files WHERE message_id = ?', ['merge-restore-nested-free'])).is_deleted, 0);
});

test('restore helpers tolerate null collections, stale IDs, and parentless trash rows', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;

    assert.deepEqual(await checkRestoreConflicts(db, null, null, userId), []);
    assert.deepEqual(await restoreItems(db, storage, null, null, userId), { success: true });
    assert.deepEqual(await restoreItems(db, storage, ['missing-file'], [999999], userId), { success: true });

    const parentless = await createFolder(db, 'Parentless restore', rootId, userId);
    await db.run('UPDATE folders SET parent_id = NULL, is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), parentless.id]);
    await restoreItems(db, storage, [], [parentless.id], userId);
    assert.deepEqual(await get(db, 'SELECT parent_id, is_deleted FROM folders WHERE id = ?', [parentless.id]), {
        parent_id: rootId, is_deleted: 0
    });

    const fileHolder = await createFolder(db, 'Null folder restore', rootId, userId);
    await add(db, userId, fileHolder.id, 'null-parent-restore', 'root-file.txt');
    await db.run('UPDATE files SET folder_id = NULL, is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'null-parent-restore']);
    await restoreItems(db, storage, ['null-parent-restore'], [], userId);
    assert.deepEqual(await get(db, 'SELECT folder_id, is_deleted FROM files WHERE message_id = ?', ['null-parent-restore']), {
        folder_id: rootId, is_deleted: 0
    });

    const missingRootForFolder = {
        async get(sql) {
            return sql.includes('SELECT id, name, parent_id FROM folders')
                ? { id: 5, name: 'Orphan', parent_id: null }
                : null;
        },
        async all() { return []; },
        async run() { return { meta: { changes: 1 } }; }
    };
    await assert.rejects(restoreItems(missingRootForFolder, storage, [], [5], 99), /根目录不存在/);
    const missingRootForFile = {
        async get(sql) {
            return sql.includes('SELECT message_id, fileName, folder_id FROM files')
                ? { message_id: 'orphan-file', fileName: 'orphan.txt', folder_id: null }
                : null;
        },
        async all() { return []; },
        async run() { return { meta: { changes: 1 } }; }
    };
    await assert.rejects(restoreItems(missingRootForFile, storage, ['orphan-file'], [], 99), /根目录不存在/);
});

test('batchRename returns per-item validation/conflict results and renames valid files and folders', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const folder = await createFolder(db, 'Batch', rootId, userId);
    const sourceFile = 'batch-source';
    const collisionFile = 'batch-collision';
    await add(db, userId, folder.id, sourceFile, 'source.txt');
    await add(db, userId, folder.id, collisionFile, 'collision.txt');
    const sourceFolder = await createFolder(db, 'Source folder', folder.id, userId);
    const collisionFolder = await createFolder(db, 'Collision folder', folder.id, userId);
    const locked = await createFolder(db, 'Locked batch', folder.id, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', locked.id]);
    await add(db, userId, locked.id, 'batch-locked-file', 'locked.txt');

    const items = await batchRename(db, storage, [
        { id: sourceFile, type: 'other', name: 'x' },
        { id: sourceFile, type: 'file', name: '   ' },
        { id: 'not-an-id', type: 'folder', name: 'Valid' },
        { id: 'missing', type: 'file', name: 'Missing' },
        { id: 'batch-locked-file', type: 'file', name: 'Locked rename' },
        { id: sourceFile, type: 'file', name: 'collision.txt' },
        { id: sourceFolder.id, type: 'folder', name: 'Collision folder' },
        { id: sourceFile, type: 'file', name: 'next?.txt' },
        { id: sourceFolder.id, type: 'folder', name: 'Renamed folder' }
    ], userId);
    assert.deepEqual(items.map(result => result.success), [false, false, false, false, false, false, false, true, true]);
    assert.deepEqual(items.map(result => result.message || result.name), [
        '类型错误', '名称不能为空', '无效的文件夹 ID', '项目不存在或已在回收站',
        '位于已加密目录，无法重命名', '同名项目已存在', '同名项目已存在', 'next_.txt', 'Renamed folder'
    ]);
    assert.equal((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', [sourceFile])).fileName, 'next_.txt');
    assert.equal((await get(db, 'SELECT name FROM folders WHERE id = ?', [sourceFolder.id])).name, 'Renamed folder');
    assert.ok(collisionFolder.id > 0);
});

test('file and folder rename recover from trashed uniqueness collisions without masking hard conflicts', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const fileId = 'rename-file-conflict';
    await add(db, userId, rootId, fileId, 'old.txt');
    await add(db, userId, rootId, 'rename-file-trash', 'new.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'rename-file-trash']);
    const fileDb = failFirstRun(db, sql => sql.startsWith('UPDATE files SET fileName = ?'));
    assert.deepEqual(await renameFile(fileDb, storage, fileId, 'new.txt', userId), { success: true });
    assert.equal((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', [fileId])).fileName, 'new.txt');
    assert.match((await get(db, 'SELECT fileName FROM files WHERE message_id = ?', ['rename-file-trash'])).fileName, /_deleted_/);
    const hardFileConflict = {
        get: sql => sql.includes('SELECT folder_id') ? { folder_id: rootId } : null,
        all: (...args) => db.all(...args),
        run: sql => { if (sql.startsWith('UPDATE files SET fileName')) throw new Error('UNIQUE hard conflict'); return db.run(sql); }
    };
    await assert.rejects(renameFile(hardFileConflict, storage, fileId, 'new.txt', userId), /UNIQUE hard conflict/);
    const fileWriteFailure = {
        get: (...args) => db.get(...args),
        all: (...args) => db.all(...args),
        run: sql => { if (sql.startsWith('UPDATE files SET fileName')) throw new Error('storage unavailable'); return db.run(sql); }
    };
    await assert.rejects(renameFile(fileWriteFailure, storage, fileId, 'other.txt', userId), /storage unavailable/);

    const folder = await createFolder(db, 'old folder', rootId, userId);
    const trashed = await createFolder(db, 'new folder', rootId, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), trashed.id]);
    assert.deepEqual(await renameFolder(db, storage, folder.id, 'new folder', userId), { success: true });
    assert.equal((await get(db, 'SELECT name FROM folders WHERE id = ?', [folder.id])).name, 'new folder');
    assert.match((await get(db, 'SELECT name FROM folders WHERE id = ?', [trashed.id])).name, /_deleted_/);

    const noTrash = await createFolder(db, 'plain folder', rootId, userId);
    const failing = {
        get: (...args) => db.get(...args),
        all: (...args) => db.all(...args),
        run: (sql) => { if (sql.startsWith('UPDATE folders SET name')) throw new Error('UNIQUE constraint failed'); return db.run(sql); }
    };
    await assert.rejects(renameFolder(failing, storage, noTrash.id, 'other folder', userId), /同级目录下已存在同名文件夹/);
    const folderWriteFailure = {
        get: (...args) => db.get(...args),
        all: (...args) => db.all(...args),
        run: sql => { if (sql.startsWith('UPDATE folders SET name')) throw new Error('database unavailable'); return db.run(sql); }
    };
    await assert.rejects(renameFolder(folderWriteFailure, storage, noTrash.id, 'another folder', userId), /database unavailable/);
});
