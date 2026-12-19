import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import {
    joinMountedPath, mountPathHasChild, isReservedWebDAVPath, parentMountedPath,
    rewriteMountedPrefix, rewriteMountedFileKey, resolveMountedFolderPath
} from '../src/webdav-mount-paths.js';
import { createTestApp } from './helpers/test-app.mjs';

const testConfig = {
    defaultStorageId: 'dav-main',
    storages: [{ id: 'dav-main', type: 'webdav', name: 'Test DAV', enabled: true, config: {} }]
};

async function appFor(t) {
    const app = await createTestApp({ config: testConfig });
    t.after(() => app.d1.close());
    return app;
}

async function folder(db, name, parentId, userId, storageId = null) {
    const result = await createFolder(db, name, parentId, userId, storageId);
    return { id: result.id, name, parent_id: parentId, user_id: userId };
}

async function addRow(db, messageId, fileName, fileId, folderId, userId, storageId = 'dav-main', storageType = 'webdav') {
    await addFile(db, {
        message_id: messageId, fileName, file_id: fileId, mimetype: 'text/plain',
        size: 1, date: Date.now()
    }, folderId, userId, storageType, storageId);
}

test('mounted path utility functions normalize names, reject traversal, and respect segment boundaries', () => {
    assert.equal(joinMountedPath('', 'alpha'), '/alpha');
    assert.equal(joinMountedPath('/library/', '/nested/'), '/library/nested');
    assert.equal(joinMountedPath('/', ''), '/');
    assert.throws(() => joinMountedPath('/library/../outside', 'x'), /挂载路径不合法/);
    assert.throws(() => joinMountedPath('/library', '../outside'), /目标路径不合法/);

    assert.equal(mountPathHasChild('/library', '/library/child'), true);
    assert.equal(mountPathHasChild('/library', '/library/child/grandchild'), false);
    assert.equal(mountPathHasChild('/library', '/library-other'), false);
    assert.equal(mountPathHasChild('/library', '/library'), false);
    assert.equal(mountPathHasChild('/../unsafe', '/library/x'), false);
    assert.equal(mountPathHasChild('/', '/child'), true);
    assert.equal(mountPathHasChild('/', '/child/grandchild'), false);
    assert.equal(mountPathHasChild(null, null), false);

    assert.equal(isReservedWebDAVPath('.webdisk-trash'), true);
    assert.equal(isReservedWebDAVPath('/.webdisk-versions/old/file'), true);
    assert.equal(isReservedWebDAVPath('/.webdisk-save-probes/run-1'), true);
    assert.equal(isReservedWebDAVPath('/library/.webdisk-trash'), false);
    assert.equal(isReservedWebDAVPath(null), false);

    assert.equal(parentMountedPath(null), '/');
    assert.equal(parentMountedPath('/'), '/');
    assert.equal(parentMountedPath('/file'), '/');
    assert.equal(parentMountedPath('/a/b'), '/a');
    assert.equal(parentMountedPath('/../unsafe'), null);
});

test('mounted prefix rewrite updates shared and legacy rows but leaves invalid and unrelated keys unchanged', async t => {
    const app = await appFor(t);
    const ownerId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mountRoot = await folder(app.db, 'Mounted', rootId, ownerId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?',
        ['dav-main', '/old', mountRoot.id]);
    const exact = await folder(app.db, 'exact', mountRoot.id, ownerId, 'dav-main');
    const child = await folder(app.db, 'child', exact.id, ownerId, 'dav-main');
    const sibling = await folder(app.db, 'old-sibling', mountRoot.id, ownerId, 'dav-main');
    const malformed = await folder(app.db, 'malformed-path', mountRoot.id, ownerId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old/exact', exact.id]);
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old/exact/child', child.id]);
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old-sibling', sibling.id]);
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old/../bad', malformed.id]);

    const legacyUserResult = await app.db.run(
        'INSERT INTO users (username, password, is_admin) VALUES (?, ?, 0)', ['mount-mirror', 'hash']
    );
    const mirrorUserId = legacyUserResult.meta.last_row_id;
    const mirrorRootResult = await app.db.run(
        "INSERT INTO folders (name, parent_id, user_id, is_deleted, storage_id, mount_path) VALUES ('/', NULL, ?, 0, NULL, NULL)",
        [mirrorUserId]
    );
    const mirrorRootId = mirrorRootResult.meta.last_row_id;
    const mirror = await folder(app.db, 'Mirror', mirrorRootId, mirrorUserId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old/shared', mirror.id]);
    const wrongSourceFolder = await folder(app.db, 'Wrong source', mirrorRootId, mirrorUserId, 'other-source');

    await addRow(app.db, 'rewrite-explicit', 'exact.txt', 'old/exact/exact.txt', exact.id, ownerId);
    await addRow(app.db, 'rewrite-descendant', 'descendant.txt', 'old/exact/child/descendant.txt', child.id, ownerId);
    await addRow(app.db, 'rewrite-wrong-source', 'wrong.txt', 'old/exact/wrong.txt', exact.id, ownerId, 'other-source');
    await addRow(app.db, 'rewrite-invalid-key', 'invalid.txt', '../outside.txt', exact.id, ownerId);
    await addRow(app.db, 'rewrite-prefix-neighbor', 'neighbor.txt', 'oldish/file.txt', exact.id, ownerId);
    await addRow(app.db, 'rewrite-empty-key', 'empty-key.txt', '', exact.id, ownerId);
    await addRow(app.db, 'rewrite-legacy-same', 'legacy.txt', 'old/shared/legacy.txt', mirror.id, mirrorUserId, null);
    await addRow(app.db, 'rewrite-legacy-other', 'legacy-other.txt', 'old/other/legacy.txt', wrongSourceFolder.id, mirrorUserId, null);

    await rewriteMountedPrefix(app.db, 'dav-main', '/old/exact', '/new/exact', testConfig);

    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [exact.id])).mount_path, '/new/exact');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [child.id])).mount_path, '/new/exact/child');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [sibling.id])).mount_path, '/old-sibling');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [malformed.id])).mount_path, '/old/../bad');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [mirror.id])).mount_path, '/old/shared');

    const keys = Object.fromEntries((await app.db.all(
        'SELECT message_id, file_id, storage_id FROM files WHERE message_id LIKE \'rewrite-%\''
    )).map(row => [row.message_id, row]));
    assert.equal(keys['rewrite-explicit'].file_id, 'new/exact/exact.txt');
    assert.equal(keys['rewrite-explicit'].storage_id, 'dav-main');
    assert.equal(keys['rewrite-descendant'].file_id, 'new/exact/child/descendant.txt');
    assert.equal(keys['rewrite-wrong-source'].file_id, 'old/exact/wrong.txt');
    assert.equal(keys['rewrite-invalid-key'].file_id, '../outside.txt');
    assert.equal(keys['rewrite-prefix-neighbor'].file_id, 'oldish/file.txt');
    assert.equal(keys['rewrite-empty-key'].file_id, '');
    assert.equal(keys['rewrite-legacy-same'].file_id, 'old/shared/legacy.txt');
    assert.equal(keys['rewrite-legacy-other'].file_id, 'old/other/legacy.txt');

    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/old/shared', mirror.id]);
    await rewriteMountedPrefix(app.db, 'dav-main', '/old/shared', '/new/shared', testConfig);
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [mirror.id])).mount_path, '/new/shared');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['rewrite-legacy-same'])).file_id,
        'new/shared/legacy.txt');

    const missingLookupDb = {
        async all(sql) {
            if (String(sql).includes('FROM folders')) return [];
            return [
                { message_id: 'empty-key', file_id: '', user_id: ownerId, folder_id: 999999, storage_id: 'dav-main', storage_type: 'webdav' },
                { message_id: 'legacy-no-source', file_id: 'old/path.txt', user_id: ownerId, folder_id: 999999, storage_id: null, storage_type: 'webdav' }
            ];
        },
        async get() { return null; },
        async run() {}
    };
    await rewriteMountedPrefix(missingLookupDb, 'dav-main', '/old', '/new', {});
});

test('mounted prefix rewrite validates paths, no-ops equal paths, and avoids rewriting the source root', async () => {
    const calls = [];
    const db = {
        async all(sql, params) {
            calls.push(['all', sql, params]);
            if (sql.includes('FROM folders')) return [{ id: 1, user_id: 1, mount_path: '/' }];
            return [];
        },
        async run(sql, params) { calls.push(['run', sql, params]); }
    };
    await assert.rejects(rewriteMountedPrefix(db, 'dav-main', '/../bad', '/new', testConfig), /移动路径不合法/);
    await assert.rejects(rewriteMountedPrefix(db, 'dav-main', '/old', '/../bad', testConfig), /移动路径不合法/);
    await rewriteMountedPrefix(db, 'dav-main', '/same', '/same', testConfig);
    assert.equal(calls.length, 0);
    await rewriteMountedPrefix(db, 'dav-main', '/', '/new-root', testConfig);
    assert.equal(calls.filter(call => call[0] === 'all').length, 1);
    assert.deepEqual(calls.filter(call => call[0] === 'run').map(call => call[2]), [['/new-root', 1, 1]]);

    const emptyDb = { async all() { return []; }, async run() {} };
    await rewriteMountedPrefix(emptyDb, 'dav-main', null, '/new', testConfig);
    await rewriteMountedPrefix(emptyDb, 'dav-main', '/old', null, testConfig);
});

test('mounted file-key rewrite handles explicit and inherited storage identities safely', async t => {
    const app = await appFor(t);
    const ownerId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const goodFolder = await folder(app.db, 'good', rootId, ownerId, 'dav-main');
    const otherFolder = await folder(app.db, 'other', rootId, ownerId, 'other-source');
    await addRow(app.db, 'key-explicit', 'explicit.txt', 'old/shared.txt', goodFolder.id, ownerId);
    await addRow(app.db, 'key-legacy-good', 'legacy.txt', 'old/shared.txt', goodFolder.id, ownerId, null);
    await addRow(app.db, 'key-legacy-other', 'other.txt', 'old/shared.txt', otherFolder.id, ownerId, null);

    await rewriteMountedFileKey(app.db, 'dav-main', '/../invalid', 'new/shared.txt', testConfig);
    await rewriteMountedFileKey(app.db, 'dav-main', 'old/shared.txt', '/../invalid', testConfig);
    await rewriteMountedFileKey(app.db, 'dav-main', 'old/shared.txt', 'old/shared.txt', testConfig);
    await rewriteMountedFileKey(app.db, 'dav-main', 'old/shared.txt', 'new/shared.txt', testConfig);

    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['key-explicit'])).file_id,
        'new/shared.txt');
    assert.equal((await app.db.get('SELECT storage_id FROM files WHERE message_id = ?', ['key-legacy-good'])).storage_id,
        'dav-main');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['key-legacy-other'])).file_id,
        'old/shared.txt');

    const missingLookupDb = {
        async all() {
            return [{ message_id: 'legacy-without-folder', user_id: ownerId, folder_id: 999999, storage_id: null, storage_type: 'webdav' }];
        },
        async get() { return null; },
        async run() {}
    };
    await rewriteMountedFileKey(missingLookupDb, 'dav-main', 'old/key.txt', 'new/key.txt', {});
    await rewriteMountedFileKey(missingLookupDb, 'dav-main', null, 'new/key.txt', {});
    await rewriteMountedFileKey(missingLookupDb, 'dav-main', 'old/key.txt', null, {});
});

test('mounted-folder path resolution handles roots, saved paths, absent rows, cycles, and unsafe data', async t => {
    const app = await appFor(t);
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mountRoot = await folder(app.db, 'Resolver mount', rootId, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?',
        ['dav-main', '/library', mountRoot.id]);
    const child = await folder(app.db, 'child', mountRoot.id, userId);
    const rootLocation = await resolveMountedFolderPath(app.db, mountRoot.id, userId);
    assert.deepEqual(rootLocation, { sourceId: 'dav-main', path: '/library', mountRootId: mountRoot.id, isMountRoot: true });
    assert.deepEqual(await resolveMountedFolderPath(app.db, child.id, userId), {
        sourceId: 'dav-main', path: '/library/child', mountRootId: mountRoot.id, isMountRoot: false
    });

    const saved = await folder(app.db, 'saved', mountRoot.id, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/saved', saved.id]);
    assert.deepEqual(await resolveMountedFolderPath(app.db, saved.id, userId), {
        sourceId: 'dav-main', path: '/library/saved', mountRootId: mountRoot.id, isMountRoot: false
    });
    const savedChild = await folder(app.db, 'saved-child', saved.id, userId);
    assert.deepEqual(await resolveMountedFolderPath(app.db, savedChild.id, userId), {
        sourceId: 'dav-main', path: '/library/saved/saved-child', mountRootId: mountRoot.id, isMountRoot: false
    });
    const emptyMount = await folder(app.db, 'empty-mount-path', rootId, userId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = NULL WHERE id = ?', ['dav-main', emptyMount.id]);
    assert.deepEqual(await resolveMountedFolderPath(app.db, emptyMount.id, userId), {
        sourceId: 'dav-main', path: '/', mountRootId: emptyMount.id, isMountRoot: true
    });
    const wrongSaved = await folder(app.db, 'wrong-saved', rootId, userId, 'other-source');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/other/saved', wrongSaved.id]);
    assert.equal((await resolveMountedFolderPath(app.db, wrongSaved.id, userId)).mountRootId, null);

    const missing = await resolveMountedFolderPath(app.db, 999999, userId);
    assert.equal(missing, null);
    assert.equal(await resolveMountedFolderPath(app.db, null, userId), null);
    assert.equal(await resolveMountedFolderPath(app.db, child.id + 1000000, userId, { includeDeleted: true }), null);

    const cycleA = await folder(app.db, 'cycle-a', rootId, userId);
    const cycleB = await folder(app.db, 'cycle-b', rootId, userId);
    await app.db.run('UPDATE folders SET parent_id = ? WHERE id = ?', [cycleB.id, cycleA.id]);
    await app.db.run('UPDATE folders SET parent_id = ? WHERE id = ?', [cycleA.id, cycleB.id]);
    assert.equal(await resolveMountedFolderPath(app.db, cycleA.id, userId), null);

    const ancestorCycle = await folder(app.db, 'ancestor-cycle', rootId, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/absolute', ancestorCycle.id]);
    await app.db.run('UPDATE folders SET parent_id = ? WHERE id = ?', [cycleB.id, ancestorCycle.id]);
    assert.equal((await resolveMountedFolderPath(app.db, ancestorCycle.id, userId)).mountRootId, null);

    const missingAncestor = await folder(app.db, 'missing-ancestor', rootId, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ?, parent_id = ? WHERE id = ?', ['/library/missing-parent', 999999, missingAncestor.id]);
    assert.equal((await resolveMountedFolderPath(app.db, missingAncestor.id, userId)).mountRootId, null);

    const deletedRoot = await folder(app.db, 'deleted-root', rootId, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ?, is_deleted = 1 WHERE id = ?',
        ['dav-main', '/deleted', deletedRoot.id]);
    assert.equal(await resolveMountedFolderPath(app.db, deletedRoot.id, userId), null);
    assert.deepEqual(await resolveMountedFolderPath(app.db, deletedRoot.id, userId, { includeDeleted: true }), {
        sourceId: 'dav-main', path: '/deleted', mountRootId: deletedRoot.id, isMountRoot: true
    });

    const unsafeMount = await folder(app.db, 'unsafe-mount', rootId, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?',
        ['dav-main', '/../unsafe', unsafeMount.id]);
    await assert.rejects(resolveMountedFolderPath(app.db, unsafeMount.id, userId), /不安全的路径段/);
    const unsafeSaved = await folder(app.db, 'unsafe-saved', mountRoot.id, userId, 'dav-main');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/../unsafe', unsafeSaved.id]);
    await assert.rejects(resolveMountedFolderPath(app.db, unsafeSaved.id, userId), /目录路径包含不安全/);
    const unsafeSuffix = await folder(app.db, 'unsafe-suffix', mountRoot.id, userId);
    await app.db.run('UPDATE folders SET name = ? WHERE id = ?', ['../unsafe', unsafeSuffix.id]);
    await assert.rejects(resolveMountedFolderPath(app.db, unsafeSuffix.id, userId), /目标路径不合法/);
});
