import test from 'node:test';
import assert from 'node:assert/strict';
import { addVersion } from '../src/versions.js';
import {
    addFile, cleanupTrash, createFolder, emptyTrash, ensureGlobalMountAliasesForUser,
    getTrashContents, unifiedDelete
} from '../src/data.js';
import { createTestApp } from './helpers/test-app.mjs';

const oldTrashTime = Date.now() - 45 * 24 * 60 * 60 * 1000;
const media = (message_id, fileName, file_id, size = 4) => ({
    message_id, fileName, mimetype: 'application/octet-stream', file_id,
    thumb_file_id: null, tg_message_id: null, date: Date.now(), size
});
const add = (db, userId, folderId, id, name, key, storageId = null) => addFile(
    db, media(id, name, key), folderId, userId, 'webdav', storageId
);
function recordingStorage({ fail = false } = {}) {
    const calls = [];
    return {
        calls,
        async remove(files, folders, userId) {
            calls.push({
                userId,
                files: files.map(item => item.file_id).filter(Boolean),
                folders: folders.map(item => item.mount_path).filter(Boolean)
            });
            if (fail) throw new Error('simulated object-delete outage');
        }
    };
}
async function mount(db, parentId, userId, name, sourceId) {
    const folder = await createFolder(db, name, parentId, userId, sourceId);
    await db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        [sourceId, `/remote/${name.toLowerCase()}`, sourceId, folder.id]
    );
    return folder;
}

test('unifiedDelete validates authorization and locks, then deletes explicit, file, and folder selections', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const storage = recordingStorage();

    await assert.rejects(unifiedDelete(db, storage, null, null, userId, ['missing'], []), /文件不存在或无权永久删除/);
    await assert.rejects(unifiedDelete(db, storage, null, null, userId, null, [999999]), /目录不存在或无权永久删除/);

    const mountContainer = await createFolder(db, 'Contains mount', rootId, userId);
    await mount(db, mountContainer.id, userId, 'Nested mount', 'source-nested');
    await assert.rejects(unifiedDelete(db, storage, null, null, userId, null, [mountContainer.id]), /包含挂载点/);

    const locked = await createFolder(db, 'Locked', rootId, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', locked.id]);
    await add(db, userId, locked.id, 'locked-permanent-file', 'locked.txt', 'objects/locked');
    await assert.rejects(unifiedDelete(db, storage, null, null, userId, ['locked-permanent-file'], []), /位于已加密目录/);
    await assert.rejects(unifiedDelete(db, storage, null, null, userId, null, [locked.id]), /已加密保护/);
    const unlockedParent = await createFolder(db, 'Unlocked parent', rootId, userId);
    const lockedDescendant = await createFolder(db, 'Locked descendant', unlockedParent.id, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', lockedDescendant.id]);
    await assert.rejects(unifiedDelete(db, storage, null, null, userId, null, [unlockedParent.id]), /已加密保护/);
    await unifiedDelete(db, storage, null, null, userId, ['locked-permanent-file'], [], null, { allowLocked: true });
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['locked-permanent-file'])).n, 0);

    const selected = await createFolder(db, 'Selected tree', rootId, userId);
    const child = await createFolder(db, 'Child', selected.id, userId);
    await add(db, userId, child.id, 'tree-object', 'tree.txt', 'objects/tree');
    await add(db, userId, rootId, 'explicit-object', 'explicit.txt', 'objects/explicit');
    await addVersion(db, { messageId: 'explicit-object', userId, fileId: 'private/explicit-version', storageType: 'webdav' });
    await unifiedDelete(db, storage, null, null, userId, ['explicit-object'], [selected.id]);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['tree-object', 'explicit-object'])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?)', [selected.id, child.id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', ['explicit-object'])).n, 0);

    const directFile = await add(db, userId, rootId, 'direct-file', 'direct.txt', 'objects/direct');
    await unifiedDelete(db, storage, 'direct-file', 'file', userId);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['direct-file'])).n, 0);
    const directFolder = await createFolder(db, 'Direct folder', rootId, userId);
    await add(db, userId, directFolder.id, 'direct-folder-file', 'inside.txt', 'objects/folder');
    await unifiedDelete(db, storage, directFolder.id, 'folder', userId);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [directFolder.id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['direct-folder-file'])).n, 0);
    assert.ok(storage.calls.some(call => call.files.includes('objects/explicit')));
    assert.ok(storage.calls.some(call => call.files.includes('private/explicit-version')));
    assert.ok(storage.calls.some(call => call.files.includes('objects/folder')));
});

test('unifiedDelete rejects hidden mount aliases unless the visibility override is explicitly supplied', async t => {
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'owner', password: 'password123', isAdmin: true },
            { username: 'reader', password: 'password123' }
        ]
    });
    t.after(() => app.d1.close());
    const owner = app.accounts.owner;
    const reader = app.accounts.reader;
    const mountRoot = await mount(app.db, owner.rootId, owner.id, 'Remote', 'source-a');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, reader.id), 1);
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mountRoot.id, reader.id]);
    await app.db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [mountRoot.id, reader.id, owner.id, Date.now()]
    );
    await assert.rejects(unifiedDelete(app.db, recordingStorage(), null, null, reader.id, null, [alias.alias_folder_id]), /目录不存在或无权永久删除/);
    await assert.rejects(unifiedDelete(app.db, recordingStorage(), null, null, reader.id, null, [alias.alias_folder_id], null, { allowHiddenMounts: true }), /包含挂载点/,
        'visibility override passes the hidden check but does not allow deleting an attached mount');
});

test('trash listing applies lock and hidden-mount filters independently', async t => {
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'owner', password: 'password123', isAdmin: true },
            { username: 'reader', password: 'password123' }
        ]
    });
    t.after(() => app.d1.close());
    const owner = app.accounts.owner;
    const reader = app.accounts.reader;
    const locked = await createFolder(app.db, 'Locked parent', reader.rootId, reader.id);
    const child = await createFolder(app.db, 'Child', locked.id, reader.id);
    await app.db.run('UPDATE folders SET password = ?, is_deleted = 1, deleted_at = ? WHERE id = ?', ['hash', oldTrashTime, locked.id]);
    await add(app.db, reader.id, child.id, 'locked-trash-listing', 'locked.txt', 'objects/locked');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'locked-trash-listing']);

    const mountRoot = await mount(app.db, owner.rootId, owner.id, 'Hidden', 'source-hidden');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, reader.id), 1);
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mountRoot.id, reader.id]);
    await add(app.db, reader.id, alias.alias_folder_id, 'hidden-trash-listing', 'hidden.txt', 'remote/hidden.txt');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'hidden-trash-listing']);
    await app.db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [mountRoot.id, reader.id, owner.id, Date.now()]
    );

    const defaults = await getTrashContents(app.db, reader.id);
    assert.deepEqual(defaults, { folders: [], files: [] });
    const showLocked = await getTrashContents(app.db, reader.id, { allowLocked: true });
    assert.ok(showLocked.folders.some(folder => folder.id === locked.id));
    assert.ok(showLocked.files.some(file => file.message_id === 'locked-trash-listing'));
    assert.ok(!showLocked.files.some(file => file.message_id === 'hidden-trash-listing'));
    const showHidden = await getTrashContents(app.db, reader.id, { allowHiddenMounts: true });
    assert.ok(showHidden.files.some(file => file.message_id === 'hidden-trash-listing'));
    assert.ok(!showHidden.files.some(file => file.message_id === 'locked-trash-listing'));
    const showEverything = await getTrashContents(app.db, reader.id, { allowHiddenMounts: true, allowLocked: true });
    assert.equal(showEverything.files.length, 2);
    assert.equal(showEverything.folders.length, 1);
});

test('emptyTrash protects locked paths, supports explicit override, and removes trashed mount metadata only', async t => {
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'owner', password: 'password123', isAdmin: true },
            { username: 'reader', password: 'password123' }
        ]
    });
    t.after(() => app.d1.close());
    const owner = app.accounts.owner;
    const reader = app.accounts.reader;
    const db = app.db;
    const storage = recordingStorage();

    assert.deepEqual(await emptyTrash(db, storage, owner.id), { success: true });
    assert.deepEqual(await emptyTrash(db, storage, owner.id, null, { allowHiddenMounts: true }), { success: true });
    const locked = await createFolder(db, 'Locked trash', owner.rootId, owner.id);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', locked.id]);
    await add(db, owner.id, locked.id, 'locked-trash-file', 'locked.txt', 'objects/locked-trash');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'locked-trash-file']);
    await assert.rejects(emptyTrash(db, storage, owner.id), /已加密路径内的文件/);
    await emptyTrash(db, storage, owner.id, null, { allowLocked: true });
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['locked-trash-file'])).n, 0);

    const lockedFolder = await createFolder(db, 'Locked folder trash', owner.rootId, owner.id);
    await db.run('UPDATE folders SET password = ?, is_deleted = 1, deleted_at = ? WHERE id = ?', ['hash', oldTrashTime, lockedFolder.id]);
    await assert.rejects(emptyTrash(db, storage, owner.id), /受密码保护的目录/);
    await emptyTrash(db, storage, owner.id, null, { allowLocked: true });
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [lockedFolder.id])).n, 0);

    const mountRoot = await mount(db, owner.rootId, owner.id, 'Trash mount', 'source-trash');
    assert.equal(await ensureGlobalMountAliasesForUser(db, reader.id), 1);
    const alias = await db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mountRoot.id, reader.id]);
    await add(db, owner.id, mountRoot.id, 'trash-mount-owner-file', 'remote.txt', 'remote/owner.txt', 'source-trash');
    await add(db, reader.id, alias.alias_folder_id, 'trash-mount-reader-file', 'remote.txt', 'remote/reader.txt');
    await addVersion(db, { messageId: 'trash-mount-owner-file', userId: owner.id, fileId: 'private/owner-version', storageType: 'webdav', storageId: 'source-trash' });
    await addVersion(db, { messageId: 'trash-mount-reader-file', userId: reader.id, fileId: 'private/reader-version', storageType: 'webdav', storageId: 'source-trash' });
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [oldTrashTime, mountRoot.id]);
    await emptyTrash(db, storage, owner.id);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?)', [mountRoot.id, alias.alias_folder_id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['trash-mount-owner-file', 'trash-mount-reader-file'])).n, 0);
    const removed = storage.calls.flatMap(call => call.files);
    assert.ok(removed.includes('private/owner-version'));
    assert.ok(removed.includes('private/reader-version'));
    assert.ok(!removed.includes('remote/owner.txt'));
    assert.ok(!removed.includes('remote/reader.txt'));
});

test('cleanupTrash applies retention, skips locked/nested-mount trees, cleans mount versions, and leaves data retryable on backend errors', async t => {
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'alice', password: 'password123', isAdmin: true },
            { username: 'bob', password: 'password123' },
            { username: 'carol', password: 'password123' },
            { username: 'idle', password: 'password123' }
        ]
    });
    t.after(() => app.d1.close());
    const alice = app.accounts.alice;
    const bob = app.accounts.bob;
    const carol = app.accounts.carol;
    const db = app.db;
    const storage = recordingStorage();

    await add(db, alice.id, alice.rootId, 'expired-file', 'expired.txt', 'objects/expired');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'expired-file']);
    await add(db, alice.id, alice.rootId, 'fresh-file', 'fresh.txt', 'objects/fresh');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'fresh-file']);
    const oldFolder = await createFolder(db, 'Expired folder', alice.rootId, alice.id);
    await add(db, alice.id, oldFolder.id, 'expired-folder-file', 'inside.txt', 'objects/inside');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [oldTrashTime, oldFolder.id]);

    const lockedTree = await createFolder(db, 'Locked old folder', bob.rootId, bob.id);
    const lockedChild = await createFolder(db, 'Locked child', lockedTree.id, bob.id);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', lockedChild.id]);
    await add(db, bob.id, lockedTree.id, 'bob-expired-file', 'old.txt', 'objects/bob-old');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'bob-expired-file']);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [oldTrashTime, lockedTree.id]);

    const container = await createFolder(db, 'Mount container', carol.rootId, carol.id);
    await add(db, carol.id, container.id, 'carol-expired-file', 'old.txt', 'objects/carol-old');
    const nestedMount = await mount(db, container.id, carol.id, 'Nested', 'source-nested');
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [oldTrashTime, container.id]);

    const mountRoot = await mount(db, alice.rootId, alice.id, 'Expired remote', 'source-expired');
    assert.equal(await ensureGlobalMountAliasesForUser(db, alice.id), 1,
        'the owner creates an alias for Carol’s nested source mount');
    await ensureGlobalMountAliasesForUser(db, bob.id);
    const aliceAlias = await db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mountRoot.id, bob.id]);
    await add(db, alice.id, mountRoot.id, 'alice-remote', 'remote.txt', 'remote/alice.txt', 'source-expired');
    await add(db, bob.id, aliceAlias.alias_folder_id, 'bob-remote', 'remote.txt', 'remote/bob.txt');
    await addVersion(db, { messageId: 'alice-remote', userId: alice.id, fileId: 'private/alice-version', storageType: 'webdav', storageId: 'source-expired' });
    await addVersion(db, { messageId: 'bob-remote', userId: bob.id, fileId: 'private/bob-version', storageType: 'webdav', storageId: 'source-expired' });
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [oldTrashTime, mountRoot.id]);

    await cleanupTrash(db, storage, 30);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['expired-file'])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [oldFolder.id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['expired-folder-file'])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['fresh-file'])).n, 1);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['bob-expired-file'])).n, 1,
        'a locked descendant prevents automatic cleanup for that user');
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [lockedTree.id])).n, 1);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['carol-expired-file'])).n, 1,
        'a parent containing a nested mount is retained for explicit unmount first');
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [container.id])).n, 1);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [nestedMount.id])).n, 1);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [mountRoot.id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [aliceAlias.alias_folder_id])).n, 0);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['alice-remote', 'bob-remote'])).n, 0);
    const removed = storage.calls.flatMap(call => call.files);
    assert.ok(removed.includes('objects/expired'));
    assert.ok(removed.includes('objects/inside'));
    assert.ok(removed.includes('private/alice-version'));
    assert.ok(removed.includes('private/bob-version'));
    assert.ok(!removed.includes('remote/alice.txt'));
    assert.ok(!removed.includes('remote/bob.txt'));

    const retryApp = await createTestApp({ config: {} });
    t.after(() => retryApp.d1.close());
    const retryUser = retryApp.accounts.tester;
    await add(retryApp.db, retryUser.id, retryUser.rootId, 'retry-file', 'retry.txt', 'objects/retry');
    await retryApp.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [oldTrashTime, 'retry-file']);
    await cleanupTrash(retryApp.db, recordingStorage({ fail: true }), 30);
    assert.equal((await retryApp.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['retry-file'])).n, 1,
        'backend failures are caught per user and keep trash rows available for retry');
});
