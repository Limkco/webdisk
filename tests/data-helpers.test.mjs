
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createAuthToken, deleteAuthToken, deleteAuthTokenById, executeDeletion, getFolderDeletionData,
    findAuthToken, getShareFolderAllFiles, listAuthTokens, purgeStorageSourceRecords, purgeWebDAVMirrorRecords,
    reconcileStorage, removeOrphanObjects, removeStoredObjects,
    renameFile, renameFolder, scanStorageAndImport, setFolderPassword
} from '../src/data.js';

function fakeDb(handlers = {}) {
    const calls = { get: [], all: [], run: [] };
    return {
        calls,
        async get(sql, params = []) { calls.get.push([sql, params]); return handlers.get ? handlers.get(sql, params, calls) : null; },
        async all(sql, params = []) { calls.all.push([sql, params]); return handlers.all ? handlers.all(sql, params, calls) : []; },
        async run(sql, params = []) { calls.run.push([sql, params]); return handlers.run ? handlers.run(sql, params, calls) : { meta: { changes: 1, last_row_id: 1 } }; }
    };
}

test('storage deletion groups files, thumbnails, and mounted folders by resolved adapter', async () => {
    const calls = [];
    const backend = name => ({ async remove(files, folders, userId) { calls.push({ name, files, folders, userId }); } });
    const fallback = backend('fallback');
    const a = backend('a');
    const b = backend('b');
    const mounted = backend('mounted');
    await removeStoredObjects(null, null, null, 1);
    await removeStoredObjects(fallback, [], [], 1);
    await removeStoredObjects(fallback, [
        { file_id: 'f-a', thumb_file_id: 't-a', tg_message_id: 17, storage_id: 'a' },
        { file_id: 'f-b', thumb_file_id: null, storage_id: 'b' },
        { file_id: 'f-fallback', tg_message_id: undefined }
    ], [
        { id: 10, storage_id: 'a', mount_path: '/a' },
        { id: 11, mount_source_id: 'b', mount_path: '/b' },
        { id: 12, mount_path: '/legacy' },
        { id: 13 },
        { id: 14, storage_id: 'a' }
    ], 42, row => row.storage_id === 'a' ? a : row.storage_id === 'b' ? b : row.mount_path ? mounted : null);
    assert.deepEqual(calls.map(call => call.name), ['a', 'b', 'fallback', 'mounted']);
    assert.deepEqual(calls[0].files, [{ file_id: 'f-a', tg_message_id: 17 }, { file_id: 't-a', tg_message_id: null }]);
    assert.deepEqual(calls[0].folders, [
        { id: 10, mount_path: '/a', storage_id: 'a' },
        { id: 14, mount_path: null, storage_id: 'a' }
    ]);
    assert.deepEqual(calls[1].folders, [{ id: 11, mount_path: '/b', storage_id: 'b' }]);
    assert.deepEqual(calls[2].files, [{ file_id: 'f-fallback', tg_message_id: null }]);
    assert.deepEqual(calls[3].folders, [{ id: 12, mount_path: '/legacy', storage_id: null }]);
    assert.ok(calls.every(call => call.userId === 42));

    await assert.rejects(removeStoredObjects(fallback, [{ file_id: 'x' }], [], 1, () => { throw new Error('resolver offline'); }), error => {
        assert.match(error.message, /解析存储后端失败，未删除本地记录/);
        assert.equal(error.cause.message, 'resolver offline');
        return true;
    });
    await assert.rejects(removeStoredObjects(fallback, [{ file_id: 'x' }], [], 1, () => { throw new Error(''); }), error => {
        assert.match(error.message, /未知错误/);
        assert.equal(error.cause.message, '');
        return true;
    });
    await assert.rejects(removeStoredObjects({ remove: true }, [{ file_id: 'x' }], [], 1), /存储后端不支持删除/);
    await assert.rejects(removeStoredObjects(null, [], [{ id: 5, storage_id: 's' }], 1), /存储后端不支持删除/);
});

test('recursive deletion planning is cycle-safe and SQL deletion batches stay within D1 limits', async () => {
    const graph = new Map([[1, [2, 2]], [2, [3, 1]], [3, []]]);
    const db = fakeDb({
        all: (sql, [id]) => {
            if (sql.includes('FROM files WHERE folder_id')) return [{ message_id: `file-${id}`, file_id: `obj-${id}` }];
            if (sql.includes('FROM folders WHERE parent_id')) return (graph.get(Number(id)) || []).map(child => ({ id: child }));
            if (sql.includes('FROM folders WHERE id IN')) return [1, 2, 3].map(folderId => ({ id: folderId, parent_id: graph.get(folderId)?.[0] || null, name: `F${folderId}` }));
            return [];
        }
    });
    const deletion = await getFolderDeletionData(db, 1, 7);
    assert.deepEqual(deletion.files.map(file => file.message_id), ['file-1', 'file-2', 'file-3']);
    assert.deepEqual(deletion.folders.map(folder => folder.id), [1, 2, 3]);
    assert.equal((await getFolderDeletionData(fakeDb(), 0, 7)).files.length, 0);

    const empty = fakeDb();
    assert.deepEqual(await executeDeletion(empty, [], [], 7), { success: true });
    assert.equal(empty.calls.run.length, 0);
    const deleteDb = fakeDb();
    const fileIds = Array.from({ length: 91 }, (_, i) => `f-${i}`);
    assert.deepEqual(await executeDeletion(deleteDb, fileIds, [1, 1, 2], 7), { success: true });
    assert.equal(deleteDb.calls.run.length, 3);
    assert.equal(deleteDb.calls.run[0][1].length, 91, '90 IDs plus user_id');
    assert.equal(deleteDb.calls.run[1][1].length, 2, 'last file plus user_id');
    assert.deepEqual(deleteDb.calls.run[2][1], [1, 2, 7], 'folder IDs are deduplicated');
});

test('folder password, rename, and auth-token helpers cover successful, missing, and conflict paths', async () => {
    assert.deepEqual(await setFolderPassword(fakeDb(), 1, 'hash', 2), { success: true });
    assert.deepEqual(await setFolderPassword(fakeDb(), 1, '', 2), { success: true });
    await assert.rejects(setFolderPassword(fakeDb({ run: () => ({ meta: { changes: 0 } }) }), 1, 'x', 2), /文件夹未找到/);

    const renameDb = fakeDb({ get: sql => sql.includes('SELECT folder_id') ? { folder_id: 1 } : { parent_id: 2 } });
    assert.deepEqual(await renameFile(renameDb, null, 'file-1', 'new/name.txt', 2), { success: true });
    assert.equal(renameDb.calls.run[0][1][0], 'new_name.txt');
    assert.deepEqual(await renameFolder(renameDb, null, 3, 'new folder', 2), { success: true });
    await assert.rejects(renameFile(renameDb, null, 'file-1', '', 2), /文件名无效/);
    await assert.rejects(renameFolder(renameDb, null, 3, '', 2), /文件夹名称无效/);
    await assert.rejects(renameFile(fakeDb(), null, 'missing', 'ok', 2), /File not found/);
    await assert.rejects(renameFolder(fakeDb(), null, 3, 'ok', 2), /Folder not found/);

    let updates = 0;
    const fileConflict = fakeDb({
        get: sql => sql.includes('SELECT folder_id') ? { folder_id: 8 } : { pk: 'old-file' },
        run: sql => {
            if (sql.startsWith('UPDATE files SET fileName') && updates++ === 0) throw new Error('UNIQUE conflict');
            return { meta: { changes: 1 } };
        }
    });
    assert.deepEqual(await renameFile(fileConflict, null, 'f', 'target.txt', 2), { success: true });
    assert.equal(fileConflict.calls.run.length, 3, 'a trashed collision is renamed aside before retry');

    let folderUpdates = 0;
    const folderConflict = fakeDb({
        get: sql => sql.includes('SELECT parent_id') ? { parent_id: 8 } : { pk: 'old-folder' },
        run: sql => {
            if (sql.startsWith('UPDATE folders SET name')) {
                folderUpdates++;
                if (folderUpdates === 1) throw new Error('UNIQUE conflict');
                if (folderUpdates === 3) return { meta: { changes: 0 } };
            }
            return { meta: { changes: 1 } };
        }
    });
    await assert.rejects(renameFolder(folderConflict, null, 3, 'target', 2), /目标不存在/);
    const activeName = fakeDb({
        get: sql => sql.includes('SELECT parent_id') ? { parent_id: 8 } : null,
        run: () => { throw new Error('UNIQUE conflict'); }
    });
    await assert.rejects(renameFolder(activeName, null, 3, 'same', 2), /同级目录下已存在同名文件夹/);

    const tokenDb = fakeDb({ all: () => [{ id: 2 }], run: () => ({ meta: { changes: 1 } }), get: () => ({ id: 1 }) });
    await createAuthToken(tokenDb, 3, 'secret-token', 99, { userAgent: 'u'.repeat(300), ip: '127.0.0.1' });
    assert.equal(tokenDb.calls.run[0][1][4].length, 255);
    assert.equal(tokenDb.calls.run[0][1][5], '127.0.0.1');
    await createAuthToken(tokenDb, 3, 'token-2', 100, {});
    assert.deepEqual(tokenDb.calls.run[1][1].slice(4), [null, null]);
    assert.equal((await findAuthToken(tokenDb, 'secret-token')).id, 1);
    assert.deepEqual(await listAuthTokens(tokenDb, 3), [{ id: 2 }]);
    await deleteAuthToken(tokenDb, 'secret-token');
    assert.equal(await deleteAuthTokenById(tokenDb, '17', 3), true);
    assert.deepEqual(tokenDb.calls.run.at(-1)[1], [17, 3]);
    assert.equal(await deleteAuthTokenById(fakeDb({ run: () => ({ meta: { changes: 0 } }) }), 'not-id', 3), false);
});

test('storage import, reconciliation, orphan cleanup, and shared-folder path generation cover alternate outcomes', async () => {
    const db = fakeDb({
        get: (sql, params) => {
            if (sql.includes('SELECT id FROM folders')) return { id: 5 };
            if (sql.includes('SELECT 1 FROM files WHERE file_id')) return params[0] === '7/existing.txt' ? { 1: 1 } : null;
            if (sql.includes('SELECT 1 as exists_flag')) return params[0] === 'new.txt' ? { exists_flag: 1 } : null;
            return null;
        },
        run: () => ({ meta: { last_row_id: 1 } })
    });
    const logs = [];
    const importStorage = { async list(prefix) {
        assert.equal(prefix, '7/');
        return [
            { fileId: '7/existing.txt', size: 5 }, { fileId: '7/.hidden', size: 2 },
            { fileId: '7/', size: 0 }, { fileId: '', size: 0 }, { fileId: '7/new.txt', size: 0 },
            { fileId: '7/large.bin', size: 1024 }, { fileId: '7/mega.bin', size: 1048576 }
        ];
    } };
    await scanStorageAndImport(db, importStorage, 7, 's3', async message => logs.push(message));
    assert.equal(db.calls.run.length, 3, 'dotfiles, directories, and already imported objects are skipped');
    assert.ok(logs.some(line => line.includes('new (1).txt (0 B)')));
    assert.ok(logs.some(line => line.includes('large.bin (1 KB)')));
    assert.ok(logs.some(line => line.includes('mega.bin (1 MB)')));
    assert.ok(logs.some(line => line.includes('新增: 3, 跳过: 4')));

    const noRootLogs = [];
    await assert.rejects(scanStorageAndImport(fakeDb({ get: () => null }), { list: async () => [] }, 7, 's3', async m => noRootLogs.push(m)), /根目录不存在/);
    assert.ok(noRootLogs.some(line => line.startsWith('扫描失败:')));
    await assert.rejects(scanStorageAndImport(fakeDb(), { list: async () => { throw new Error('remote offline'); } }, 7, 's3', async m => noRootLogs.push(m)), /remote offline/);

    const sourceFiles = [
        { message_id: 'm1', fileName: 'one', file_id: '7/obj-1', thumb_file_id: '7/thumb-1', size: 1 },
        { message_id: 'm2', fileName: 'two', file_id: '7/obj-2', thumb_file_id: null, size: 2 },
        { message_id: 'm3', fileName: 'three', file_id: '7/obj-3', thumb_file_id: null, size: 3 }
    ];
    const reconcileDb = fakeDb({ all: sql => {
        if (sql.startsWith('SELECT CAST(message_id')) return sourceFiles;
        if (sql.includes('FROM file_versions')) return [{ file_id: '7/version-obj', thumb_file_id: '7/version-thumb' }];
        if (sql.includes('SELECT file_id, thumb_file_id FROM files')) return [{ file_id: '7/trash-obj', thumb_file_id: '7/trash-thumb' }];
        return [];
    } });
    const remoteItems = ['7/obj-1', '7/thumb-1', '7/version-obj', '7/version-thumb', '7/trash-obj', '7/trash-thumb', '7/orphan', ''].map(fileId => ({ fileId, size: 4 }));
    remoteItems.push({ fileId: '7/zero-orphan', size: 0, updatedAt: 0 });
    remoteItems.push({ fileId: '8/foreign-orphan', size: 4 }, { fileId: '7/../8/unsafe-orphan', size: 4 },
        { fileId: '7/.hidden', size: 1 }, { fileId: '7/private/.hidden/nested.bin', size: 2 }, { fileId: '7/directory/', size: 0 });
    const reconciled = await reconcileStorage(reconcileDb, {
        async head(key) {
            if (key === '7/obj-2') return null;
            if (key === '7/obj-3') throw new Error('network timeout');
            return { size: 1 };
        },
        async list(prefix) { assert.equal(prefix, '7/'); return remoteItems; }
    }, 7, 's3', { limit: 2, concurrency: 1 });
    assert.equal(reconciled.checked, 3);
    assert.equal(reconciled.truncated, true);
    assert.deepEqual(reconciled.missing, [
        { messageId: 'm2', fileName: 'two', fileId: '7/obj-2', size: 2, error: null },
        { messageId: 'm3', fileName: 'three', fileId: '7/obj-3', size: 3, error: 'network timeout' }
    ]);
    assert.deepEqual(reconciled.orphans, [
        { fileId: '7/orphan', size: 4, updatedAt: null },
        { fileId: '7/zero-orphan', size: 0, updatedAt: null }
    ], 'foreign-user, traversal, hidden, and directory-marker keys are not exposed as deletable orphans');
    assert.equal(reconciled.orphanScan, 'ok');

    const listFailure = await reconcileStorage(fakeDb({ all: () => [] }), {
        async head() { return null; }, async list() { throw new Error('list denied'); }
    }, 7, 'webdav', { limit: 0 });
    assert.equal(listFailure.orphanScan, 'list denied');
    assert.equal(listFailure.truncated, false);
    const emptyMessageFailure = await reconcileStorage(fakeDb({ all: () => [] }), {
        async head() { return null; }, async list() { throw new Error(''); }
    }, 7, 'webdav', { limit: 0 });
    assert.equal(emptyMessageFailure.orphanScan, 'list failed');
    const removed = [];
    assert.equal(await removeOrphanObjects({ async remove(rows, folders, userId) { removed.push({ rows, folders, userId }); } }, null, 7), 0);
    assert.equal(await removeOrphanObjects({ async remove(rows, folders, userId) { removed.push({ rows, folders, userId }); } }, [
        { fileId: '7/orphan' }, { fileId: '8/foreign' }, { fileId: '7/../8/escape' },
        { fileId: '7/.hidden' }, { fileId: '7/private/.hidden/nested' }, { fileId: '7/folder/' }
    ], 7), 1);
    assert.deepEqual(removed[0], { rows: [{ file_id: '7/orphan', tg_message_id: null }], folders: [], userId: 7 });

    const graph = new Map([
        ['1', { files: [
            { message_id: 'a', fileName: 'same.txt' }, { message_id: 'b', fileName: 'same.txt' },
            { message_id: 'c', fileName: 'name' }, { message_id: 'd', fileName: 'name_2' },
            { message_id: 'e', fileName: 'name' }, { message_id: 'f', fileName: null },
            { message_id: 'g', fileName: '../unsafe.txt' }
        ], folders: [{ id: 2, name: 'Sub', password: null }, { id: 3, name: 'Locked', password: 'hash' }, { id: 4, name: 'Hidden', password: null }, { id: 5, name: null, password: null }] }],
        ['2', { files: [{ message_id: 'e', fileName: 'same.txt' }], folders: [{ id: 1, name: 'Cycle', password: null }] }],
        ['4', { files: [{ message_id: 'hidden', fileName: 'nope' }], folders: [] }]
    ]);
    const shareDb = fakeDb({
        get: (_sql, [id]) => Number(id) === 4 ? { mount_folder_id: 4, owner_user_id: 2, user_id: 7, alias_folder_id: 4, is_hidden: 1 } : null,
        all: (sql, [id]) => {
            const row = graph.get(String(id)) || { files: [], folders: [] };
            return sql.includes('SELECT CAST(message_id') ? row.files : row.folders;
        }
    });
    const sharedFiles = await getShareFolderAllFiles(shareDb, 1, 7);
    assert.deepEqual(sharedFiles.map(file => file.zipPath), [
        'same.txt', 'same_2.txt', 'name', 'name_2', 'name_3', 'unnamed', '.._unsafe.txt', 'Sub/same.txt'
    ]);
    assert.deepEqual(await getShareFolderAllFiles(shareDb, 0, 7), []);
});

test('source purge handles missing IDs, legacy version ownership, and retained ancestor chains', async () => {
    assert.deepEqual(await purgeStorageSourceRecords(fakeDb(), null), {
        files: 0, folders: 0, retainedFolders: 0, versions: 0
    });

    const removed = [];
    const resolvedRows = [];
    const version = {
        id: 7, message_id: 'old-file', user_id: 3, file_id: 'versions/old-file',
        thumb_file_id: null, storage_type: 'webdav', storage_id: null
    };
    const sourceFile = {
        message_id: 'source-file', user_id: 3, file_id: 'objects/source', storage_type: 'webdav', storage_id: 'source-a'
    };
    const unparentedSourceFile = {
        message_id: 'unparented-source-file', user_id: 8, file_id: 'objects/unparented', storage_type: 'webdav', storage_id: 'source-a'
    };
    const currentVersion = {
        id: 8, message_id: 'source-file', file_id: 'versions/source-file',
        thumb_file_id: null, storage_type: 'webdav', storage_id: 'source-a'
    };
    const folders = [
        { id: 10, user_id: 3, parent_id: null, storage_id: 'source-a', has_foreign_child: 0, has_foreign_file: 0 },
        { id: 11, user_id: 3, parent_id: 10, storage_id: 'source-a', has_foreign_child: 1, has_foreign_file: 0 },
        { id: 20, user_id: 4, parent_id: null, storage_id: 'source-a', has_foreign_child: 0, has_foreign_file: 0 }
    ];
    const db = fakeDb({
        all: (sql, params) => {
            if (sql.includes('AS row_id')) return [sourceFile, unparentedSourceFile];
            if (sql.includes('SELECT id, message_id, user_id, file_id, tg_message_id')) return [version];
            if (sql.includes('FROM file_versions') && sql.includes('message_id IN') && params[0] === 'source-file') return [currentVersion];
            if (sql.includes('WITH RECURSIVE source_folders')) return folders;
            return [];
        }
    });
    const storage = { async remove(files, directories, userId) { removed.push({ files, directories, userId }); } };
    const result = await purgeStorageSourceRecords(db, { id: 'source-a', type: 'webdav' }, {
        storage,
        resolveStorage(row) { resolvedRows.push(row); return storage; }
    });
    assert.deepEqual(result, { files: 2, folders: 1, retainedFolders: 2, versions: 2 });
    assert.equal(removed.length, 1);
    assert.deepEqual(removed[0].files.map(row => row.file_id).sort(), ['versions/old-file', 'versions/source-file']);
    assert.equal(removed[0].userId, 3);
    assert.ok(resolvedRows.some(row => row.file_id === 'versions/old-file' && row.storage_id === 'source-a'),
        'unassigned legacy versions inherit the source ID');
    assert.deepEqual(db.calls.run.filter(([sql]) => sql.includes('UPDATE folders SET storage_id')).map(([, params]) => params), [
        [3, 10, 11]
    ]);

    const legacyDb = fakeDb();
    assert.deepEqual(await purgeStorageSourceRecords(legacyDb, { id: 'source-b', type: 's3' }, {
        includeLegacy: true, includeDefaultFallback: true
    }), { files: 0, folders: 0, retainedFolders: 0, versions: 0 });
    assert.deepEqual(legacyDb.calls.all[0][1], ['source-b', 1, 's3', 1]);
    assert.deepEqual(legacyDb.calls.all[1][1], ['source-b', 1, 's3', 1]);
    assert.deepEqual(legacyDb.calls.all[2][1], ['source-b', 'source-b', 'source-b', 1, 's3', 1]);
});

test('mirror purge filters unsafe keys and ignores malformed mount paths and foreign storage rows', async () => {
    const db = fakeDb({
        all: sql => {
            if (sql.includes('FROM files WHERE file_id IN')) {
                return [{ message_id: 'foreign-row', user_id: 9, folder_id: 77, storage_id: 'other-source', storage_type: 's3' }];
            }
            if (sql.includes('SELECT id, user_id, mount_path FROM folders')) {
                return [{ id: 88, user_id: 9, mount_path: null }];
            }
            return [];
        }
    });
    assert.deepEqual(await purgeWebDAVMirrorRecords(db, 'source-a', [null, 'remote/a'], ['/remote']), {
        files: 0, folders: 0
    });
});
