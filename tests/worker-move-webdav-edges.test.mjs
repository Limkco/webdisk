import test from 'node:test';
import assert from 'node:assert/strict';
import Database from '../src/database.js';
import { addFile } from '../src/data.js';
import { getStorageById } from '../src/storage/index.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setupMounted(t) {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {
        storages: [{
            id: 'dav-main', type: 'webdav', name: 'Test DAV',
            config: { endpoint: dav.endpoint }, enabled: true
        }],
        defaultStorageId: 'dav-main'
    } });
    t.after(() => app.d1.close());

    const rootId = app.accounts.tester.rootId;
    const mountResponse = await app.json('/api/folder/create', {
        name: 'Mount', parentId: app.encryptId(rootId)
    });
    assert.equal(mountResponse.status, 200);
    const mountBody = await mountResponse.json();
    assert.equal(mountBody.success, true, JSON.stringify(mountBody));
    const mountId = mountBody.folder.id;

    const mountedResponse = await app.json('/api/admin/mount', {
        folderId: mountId, sourceId: 'dav-main', path: '/library'
    });
    assert.equal(mountedResponse.status, 200, await mountedResponse.clone().text());
    const mountedBody = await mountedResponse.json();
    assert.equal(mountedBody.success, true, JSON.stringify(mountedBody));

    const destinationResponse = await app.json('/api/folder/create', {
        name: 'Destination', parentId: app.encryptId(mountId)
    });
    assert.equal(destinationResponse.status, 200);
    const destinationBody = await destinationResponse.json();
    assert.equal(destinationBody.success, true, JSON.stringify(destinationBody));

    return { app, dav, mountId, destinationId: destinationBody.folder.id };
}

async function uploadIn(app, folderId, name, content) {
    const response = await app.upload([{ name, content }], 'rename', { folderId });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true, JSON.stringify(body));
    const row = await app.db.get(
        `SELECT CAST(message_id AS TEXT) AS message_id, fileName, file_id, folder_id, is_deleted
         FROM files WHERE fileName = ? AND folder_id = ? AND is_deleted = 0 ORDER BY date DESC LIMIT 1`,
        [name, folderId]
    );
    assert.ok(row, `expected uploaded ${name} in folder ${folderId}`);
    return row;
}

async function move(app, files, targetFolderId, conflictMode) {
    const response = await app.json('/api/move', {
        files: files.map(file => file.message_id),
        folders: [],
        targetFolderId: app.encryptId(targetFolderId),
        conflictMode
    });
    return { response, body: await response.json() };
}

async function moveItems(app, fileIds, folderIds, targetFolderId, conflictMode = 'rename') {
    const response = await app.json('/api/move', {
        files: fileIds, folders: folderIds, targetFolderId: app.encryptId(targetFolderId), conflictMode
    });
    return { response, body: await response.json() };
}

async function createFolderIn(app, name, parentId) {
    const response = await app.json('/api/folder/create', {
        name, parentId: app.encryptId(parentId)
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).folder;
}

test('mounted WebDAV move skips target collisions and rename mode finds the next available name', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const source = await uploadIn(app, mountId, 'same.txt', 'source content');
    await uploadIn(app, destinationId, 'same.txt', 'target content');
    await uploadIn(app, destinationId, 'same (1).txt', 'first suffix');

    const skipped = await move(app, [source], destinationId, 'skip');
    assert.equal(skipped.response.status, 200);
    assert.equal(skipped.body.success, true);
    let current = await app.db.get(
        `SELECT fileName, folder_id, file_id FROM files WHERE message_id = ?`, [source.message_id]
    );
    assert.equal(current.folder_id, mountId);
    assert.equal(current.fileName, 'same.txt');

    const renamed = await move(app, [source], destinationId, 'rename');
    assert.equal(renamed.response.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.success, true);
    current = await app.db.get(
        `SELECT fileName, folder_id, file_id FROM files WHERE message_id = ?`, [source.message_id]
    );
    assert.equal(current.folder_id, destinationId);
    assert.equal(current.fileName, 'same (2).txt');
    assert.equal(current.file_id, 'library/Destination/same (2).txt');
    assert.ok([...dav.objects.keys()].some(key => key.endsWith('/same%20(2).txt')));
});

test('mounted WebDAV overwrite stashes the previous remote object before moving the source', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const source = await uploadIn(app, mountId, 'replace.txt', 'new value');
    const target = await uploadIn(app, destinationId, 'replace.txt', 'old value');
    const oldTargetKey = `/${target.file_id}`;

    const result = await move(app, [source], destinationId, 'overwrite');
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.success, true);

    const movedSource = await app.db.get(
        `SELECT fileName, folder_id, file_id FROM files WHERE message_id = ?`, [source.message_id]
    );
    const stashedTarget = await app.db.get(
        `SELECT fileName, folder_id, file_id, is_deleted FROM files WHERE message_id = ?`, [target.message_id]
    );
    assert.equal(movedSource.folder_id, destinationId);
    assert.equal(movedSource.file_id, 'library/Destination/replace.txt');
    assert.equal(stashedTarget.is_deleted, 1);
    assert.match(stashedTarget.file_id, /^\.webdisk-trash\//);
    assert.ok(dav.objects.has(`/${movedSource.file_id}`));
    assert.ok([...dav.objects.keys()].some(key => key.includes('/.webdisk-trash/')));
    assert.equal(dav.objects.get(oldTargetKey).toString(), 'new value');
    assert.ok([...dav.objects.entries()].some(([key, value]) =>
        key.includes('/.webdisk-trash/') && value.toString() === 'old value'));
});

test('mounted WebDAV batch moves roll earlier remote moves back when a later move fails', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const first = await uploadIn(app, mountId, 'first.txt', 'first');
    const second = await uploadIn(app, mountId, 'second.txt', 'second');
    dav.failNext('MOVE', `/${second.file_id}`, 503, 'temporary failure');

    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    let result;
    try {
        result = await move(app, [first, second], destinationId, 'rename');
    } finally {
        console.error = originalError;
    }

    assert.equal(result.response.status, 400);
    assert.match(result.body.message, /503/);
    assert.ok(errors.some(args => args[0] === 'Move failed:'));
    for (const file of [first, second]) {
        const current = await app.db.get(
            `SELECT fileName, folder_id, file_id FROM files WHERE message_id = ?`, [file.message_id]
        );
        assert.equal(current.folder_id, mountId);
        assert.equal(current.file_id, file.file_id);
        assert.ok(dav.objects.has(`/${file.file_id}`));
        assert.equal(dav.objects.has(`/library/Destination/${file.fileName}`), false);
    }
});

test('mounted move revalidates destination folders, files, and source folders after route preflight', async t => {
    const { app, mountId, destinationId } = await setupMounted(t);
    const file = await uploadIn(app, mountId, 'preflight-race.txt', 'still here');
    const sourceFolderResponse = await app.json('/api/folder/create', {
        name: 'Preflight race folder', parentId: app.encryptId(mountId)
    });
    assert.equal(sourceFolderResponse.status, 200);
    const sourceFolderId = (await sourceFolderResponse.json()).folder.id;

    const originalGet = Database.prototype.get;
    let targetReads = 0;
    Database.prototype.get = async function (sql, params) {
        const row = await originalGet.call(this, sql, params);
        if (row && String(sql).includes('SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount')
            && params?.includes(destinationId)) {
            targetReads++;
            if (targetReads === 2) return null;
        }
        return row;
    };
    try {
        const response = await app.json('/api/move', {
            files: [], folders: [], targetFolderId: app.encryptId(destinationId), conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '目标文件夹不存在');
    } finally {
        Database.prototype.get = originalGet;
    }
    assert.equal(targetReads, 2);

    const originalAll = Database.prototype.all;
    let fileReads = 0;
    Database.prototype.all = async function (sql, params) {
        const rows = await originalAll.call(this, sql, params);
        if (String(sql).includes('FROM files fi JOIN folder_status fs') && params?.includes(file.message_id)) {
            fileReads++;
            if (fileReads === 2) return [];
        }
        return rows;
    };
    try {
        const response = await app.json('/api/move', {
            files: [file.message_id], folders: [], targetFolderId: app.encryptId(destinationId), conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '文件不存在或无权访问');
    } finally {
        Database.prototype.all = originalAll;
    }
    assert.equal(fileReads, 2);

    let folderReads = 0;
    Database.prototype.get = async function (sql, params) {
        const row = await originalGet.call(this, sql, params);
        if (row && String(sql).includes('SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount')
            && params?.includes(sourceFolderId)) {
            folderReads++;
            if (folderReads === 2) return null;
        }
        return row;
    };
    try {
        const response = await app.json('/api/move', {
            files: [], folders: [sourceFolderId], targetFolderId: app.encryptId(destinationId), conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '文件夹不存在或无权访问');
    } finally {
        Database.prototype.get = originalGet;
    }
    assert.equal(folderReads, 2);
});

test('mounted move resolves legacy storage IDs and safely no-ops a file already in its target', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const messageId = 'legacy-storage-id-move';
    const sourceKey = 'library/legacy-storage-id.txt';
    dav.objects.set(`/${sourceKey}`, Buffer.from('legacy source id'));
    await addFile(app.db, {
        message_id: messageId, fileName: 'legacy-storage-id.txt', mimetype: 'text/plain',
        file_id: sourceKey, date: Date.now(), size: 16
    }, mountId, app.accounts.tester.id, 'webdav', null);

    const moved = await move(app, [{ message_id: messageId }], destinationId, 'rename');
    assert.equal(moved.response.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(await app.db.get('SELECT folder_id, file_id, storage_id FROM files WHERE message_id = ?', [messageId]), {
        folder_id: destinationId, file_id: 'library/Destination/legacy-storage-id.txt', storage_id: 'dav-main'
    });
    assert.equal(dav.objects.get('/library/Destination/legacy-storage-id.txt').toString(), 'legacy source id');

    const alreadyThere = await uploadIn(app, destinationId, 'already-in-target.txt', 'no-op');
    const noOp = await move(app, [alreadyThere], destinationId, 'rename');
    assert.equal(noOp.response.status, 200, JSON.stringify(noOp.body));
    assert.equal((await app.db.get('SELECT folder_id FROM files WHERE message_id = ?', [alreadyThere.message_id])).folder_id,
        destinationId);
});

test('mounted file planning handles same-name batches and file-versus-folder collisions', async t => {
    const { app, mountId, destinationId } = await setupMounted(t);
    const folderAResponse = await app.json('/api/folder/create', { name: 'Batch A', parentId: app.encryptId(mountId) });
    const folderBResponse = await app.json('/api/folder/create', { name: 'Batch B', parentId: app.encryptId(mountId) });
    assert.equal(folderAResponse.status, 200);
    assert.equal(folderBResponse.status, 200);
    const folderA = (await folderAResponse.json()).folder.id;
    const folderB = (await folderBResponse.json()).folder.id;
    const skipA = await uploadIn(app, folderA, 'same-skip.txt', 'first skip');
    const skipB = await uploadIn(app, folderB, 'same-skip.txt', 'second skip');
    const skipped = await move(app, [skipA, skipB], destinationId, 'skip');
    assert.equal(skipped.response.status, 200, JSON.stringify(skipped.body));
    const skipRows = await app.db.all('SELECT folder_id FROM files WHERE message_id IN (?, ?)', [skipA.message_id, skipB.message_id]);
    assert.equal(skipRows.filter(row => row.folder_id === destinationId).length, 1);

    const overwriteA = await uploadIn(app, folderA, 'same-overwrite.txt', 'first overwrite');
    const overwriteB = await uploadIn(app, folderB, 'same-overwrite.txt', 'second overwrite');
    const duplicateOverwrite = await move(app, [overwriteA, overwriteB], destinationId, 'overwrite');
    assert.equal(duplicateOverwrite.response.status, 400);
    assert.match(duplicateOverwrite.body.message, /批量移动中存在重复名称/);

    const folderCollision = await app.json('/api/folder/create', {
        name: 'file-collision.txt', parentId: app.encryptId(destinationId)
    });
    assert.equal(folderCollision.status, 200);
    const collidingFile = await uploadIn(app, mountId, 'file-collision.txt', 'cannot replace a folder');
    const rejected = await move(app, [collidingFile], destinationId, 'rename');
    assert.equal(rejected.response.status, 400);
    assert.match(rejected.body.message, /已有同名文件夹/);
});

test('mounted move rolls back newly created objects and moved directories if metadata persistence fails', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const emptyMessageId = 'empty-object-rollback';
    await addFile(app.db, {
        message_id: emptyMessageId, fileName: 'new-empty.txt', mimetype: null,
        file_id: '', date: Date.now(), size: 0
    }, mountId, app.accounts.tester.id, 'webdav', 'dav-main');
    const sourceFolderResponse = await app.json('/api/folder/create', {
        name: 'Directory rollback', parentId: app.encryptId(mountId)
    });
    assert.equal(sourceFolderResponse.status, 200);
    const sourceFolder = (await sourceFolderResponse.json()).folder;
    dav.directories.add('/library/Directory rollback');

    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('UPDATE files SET folder_id = ?, fileName = ? WHERE message_id = ? AND user_id = ?')
            && String(params?.[2]) === emptyMessageId) throw new Error('move index unavailable');
        return originalRun.call(this, sql, params);
    };
    try {
        const response = await app.json('/api/move', {
            files: [emptyMessageId], folders: [sourceFolder.id],
            targetFolderId: app.encryptId(destinationId), conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /move index unavailable/);
    } finally {
        Database.prototype.run = originalRun;
    }

    assert.equal(dav.objects.has('/library/Destination/new-empty.txt'), false);
    assert.ok(dav.directories.has('/library/Directory rollback'));
    assert.equal(dav.directories.has('/library/Destination/Directory rollback'), false);
    assert.deepEqual(await app.db.get('SELECT folder_id, file_id FROM files WHERE message_id = ?', [emptyMessageId]), {
        folder_id: mountId, file_id: ''
    });
    assert.equal((await app.db.get('SELECT parent_id FROM folders WHERE id = ?', [sourceFolder.id])).parent_id, mountId);
});

test('mounted WebDAV file renames move existing objects, create empty objects, and reject conflicts', async t => {
    const { app, dav, mountId } = await setupMounted(t);
    const file = await uploadIn(app, mountId, 'rename-source.txt', 'renamed remotely');
    const renamed = await app.json('/api/rename', { type: 'file', id: file.message_id, name: 'renamed-file.txt' });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.deepEqual(await renamed.json(), { success: true, name: 'renamed-file.txt' });
    assert.equal(dav.objects.has(`/${file.file_id}`), false);
    assert.equal(dav.objects.get('/library/renamed-file.txt').toString(), 'renamed remotely');
    assert.deepEqual(await app.db.get('SELECT fileName, file_id FROM files WHERE message_id = ?', [file.message_id]), {
        fileName: 'renamed-file.txt', file_id: 'library/renamed-file.txt'
    });

    const emptyId = 'mounted-empty-file-rename';
    await addFile(app.db, {
        message_id: emptyId, fileName: 'empty-source.txt', mimetype: null,
        file_id: '', size: 0, date: Date.now()
    }, mountId, app.accounts.tester.id, 'webdav', 'dav-main');
    const emptyRename = await app.json('/api/rename', { type: 'file', id: emptyId, name: 'empty-target.txt' });
    assert.equal(emptyRename.status, 200, await emptyRename.clone().text());
    assert.equal(dav.objects.get('/library/empty-target.txt').length, 0);
    assert.deepEqual(await app.db.get('SELECT fileName, file_id FROM files WHERE message_id = ?', [emptyId]), {
        fileName: 'empty-target.txt', file_id: 'library/empty-target.txt'
    });

    const same = await app.json('/api/rename', { type: 'file', id: file.message_id, name: 'renamed-file.txt' });
    assert.equal(same.status, 200);
    assert.equal(dav.objects.get('/library/renamed-file.txt').toString(), 'renamed remotely');

    const taken = await uploadIn(app, mountId, 'taken-file.txt', 'already here');
    const conflictSource = await uploadIn(app, mountId, 'conflict-source.txt', 'source');
    const conflict = await app.json('/api/rename', {
        type: 'file', id: conflictSource.message_id, name: taken.fileName
    });
    assert.equal(conflict.status, 400);
    assert.match((await conflict.json()).message, /同名文件或文件夹/);

    const folder = await app.json('/api/folder/create', {
        name: 'file-name-collision', parentId: app.encryptId(mountId)
    });
    assert.equal(folder.status, 200);
    const folderCollisionFile = await uploadIn(app, mountId, 'file-source.txt', 'source');
    const folderConflict = await app.json('/api/rename', {
        type: 'file', id: folderCollisionFile.message_id, name: 'file-name-collision'
    });
    assert.equal(folderConflict.status, 400);
    assert.match((await folderConflict.json()).message, /同名文件或文件夹/);

});

test('mounted WebDAV folder renames rewrite path mirrors, no-op identical names, and roll remote failures back', async t => {
    const { app, dav, mountId } = await setupMounted(t);
    const sourceResponse = await app.json('/api/folder/create', {
        name: 'folder-rename-source', parentId: app.encryptId(mountId)
    });
    assert.equal(sourceResponse.status, 200);
    const source = (await sourceResponse.json()).folder;
    const childResponse = await app.json('/api/folder/create', {
        name: 'nested', parentId: app.encryptId(source.id)
    });
    assert.equal(childResponse.status, 200);
    const child = (await childResponse.json()).folder;
    dav.directories.add('/library/folder-rename-source');
    dav.directories.add('/library/folder-rename-source/nested');

    const renamed = await app.json('/api/rename', {
        type: 'folder', id: source.id, name: 'folder-renamed'
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    assert.equal((await app.db.get('SELECT name, mount_path FROM folders WHERE id = ?', [source.id])).mount_path,
        '/library/folder-renamed');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [child.id])).mount_path,
        '/library/folder-renamed/nested');
    assert.ok(dav.directories.has('/library/folder-renamed/nested'));

    const sameName = await app.json('/api/rename', {
        type: 'folder', id: source.id, name: 'folder-renamed'
    });
    assert.equal(sameName.status, 200, await sameName.clone().text());

    const occupiedFile = await uploadIn(app, mountId, 'occupied-folder-name', 'not a folder');
    const conflictFolderResponse = await app.json('/api/folder/create', {
        name: 'folder-conflict', parentId: app.encryptId(mountId)
    });
    assert.equal(conflictFolderResponse.status, 200);
    const conflictFolder = (await conflictFolderResponse.json()).folder;
    dav.directories.add('/library/folder-conflict');
    const fileConflict = await app.json('/api/rename', {
        type: 'folder', id: conflictFolder.id, name: occupiedFile.fileName
    });
    assert.equal(fileConflict.status, 400);
    assert.match((await fileConflict.json()).message, /同名文件或文件夹/);
    const secondFolderResponse = await app.json('/api/folder/create', {
        name: 'another-folder', parentId: app.encryptId(mountId)
    });
    assert.equal(secondFolderResponse.status, 200);
    const secondFolder = (await secondFolderResponse.json()).folder;
    dav.directories.add('/library/another-folder');
    const folderConflict = await app.json('/api/rename', {
        type: 'folder', id: secondFolder.id, name: 'folder-renamed'
    });
    assert.equal(folderConflict.status, 400);
    assert.match((await folderConflict.json()).message, /同名文件或文件夹/);
});

test('mounted WebDAV rename reports unsupported moves and reports failed remote rollback', async t => {
    const { app, dav, mountId } = await setupMounted(t);
    const file = await uploadIn(app, mountId, 'unsupported-file.txt', 'file');
    const config = {
        storages: [{ id: 'dav-main', type: 'webdav', name: 'Test DAV', enabled: true,
            config: { endpoint: dav.endpoint } }], defaultStorageId: 'dav-main'
    };
    const storage = getStorageById('dav-main', config, {});
    const moveObject = storage.moveObject;
    storage.moveObject = undefined;
    try {
        const response = await app.json('/api/rename', {
            type: 'file', id: file.message_id, name: 'unsupported-renamed.txt'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /不支持重命名/);
    } finally {
        storage.moveObject = moveObject;
    }

    const folderResponse = await app.json('/api/folder/create', {
        name: 'rollback-source', parentId: app.encryptId(mountId)
    });
    assert.equal(folderResponse.status, 200);
    const folder = (await folderResponse.json()).folder;
    dav.directories.add('/library/rollback-source');
    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('UPDATE folders SET name = ? WHERE id = ? AND user_id = ?')
            && String(params?.[1]) === String(folder.id)) throw new Error('rename metadata unavailable');
        return originalRun.call(this, sql, params);
    };
    dav.failNext('MOVE', '/library/rollback-renamed', 503, 'rollback denied');
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
        const response = await app.json('/api/rename', {
            type: 'folder', id: folder.id, name: 'rollback-renamed'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, 'rename metadata unavailable');
    } finally {
        Database.prototype.run = originalRun;
        console.error = originalError;
    }
    assert.ok(errors.some(args => String(args[0]).includes('WebDAV 目录重命名回滚失败:')));
    assert.ok(dav.directories.has('/library/rollback-renamed'));
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [folder.id])).name, 'rollback-source');
});

test('plain file moves retain the legacy path when no WebDAV mount participates', async t => {
    const { app } = await setupMounted(t);
    const rootId = app.accounts.tester.rootId;
    const source = await createFolderIn(app, 'plain-source', rootId);
    const target = await createFolderIn(app, 'plain-target', rootId);
    const messageId = 'plain-file-move-without-webdav';
    await addFile(app.db, {
        message_id: messageId, fileName: 'plain.txt', mimetype: 'text/plain',
        file_id: '', size: 0, date: Date.now()
    }, source.id, app.accounts.tester.id, null);

    const result = await moveItems(app, [messageId], [], target.id, 'rename');
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.equal((await app.db.get('SELECT folder_id FROM files WHERE message_id = ?', [messageId])).folder_id, target.id);
});

test('mounted move falls back to storage lookup and rejects mismatched file and storage sources', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const file = await uploadIn(app, mountId, 'fallback-context.txt', 'same WebDAV source');
    const rootId = app.accounts.tester.rootId;
    const unmountedTarget = await createFolderIn(app, 'unmounted-target', rootId);
    const noAliasContext = await moveItems(app, [file.message_id], [], unmountedTarget.id, 'rename');
    assert.equal(noAliasContext.response.status, 400);
    assert.match(noAliasContext.body.message, /同一挂载别名/);

    await app.db.run('UPDATE files SET storage_id = ? WHERE message_id = ?', ['missing-source', file.message_id]);
    const wrongSource = await moveItems(app, [file.message_id], [], destinationId, 'rename');
    assert.equal(wrongSource.response.status, 400);
    assert.match(wrongSource.body.message, /不能跨存储源移动/);

    const restore = await uploadIn(app, mountId, 'restore-source.txt', 'source');
    const existing = await uploadIn(app, destinationId, 'restore-source.txt', 'target');
    await app.db.run('UPDATE files SET storage_id = ? WHERE message_id = ?', ['missing-source', existing.message_id]);
    const crossSourceOverwrite = await moveItems(app, [restore.message_id], [], destinationId, 'overwrite');
    assert.equal(crossSourceOverwrite.response.status, 400);
    assert.match(crossSourceOverwrite.body.message, /不能跨存储源覆盖/);
});

test('mounted folder batches cover duplicate policies, same-parent moves, and invalid target sources', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const firstParent = await createFolderIn(app, 'folder-source-a', mountId);
    const secondParent = await createFolderIn(app, 'folder-source-b', mountId);
    const sameA = await createFolderIn(app, 'duplicate-folder', firstParent.id);
    const sameB = await createFolderIn(app, 'duplicate-folder', secondParent.id);
    dav.directories.add('/library/folder-source-a/duplicate-folder');
    dav.directories.add('/library/folder-source-b/duplicate-folder');

    const skipped = await moveItems(app, [], [sameA.id, sameB.id], destinationId, 'skip');
    assert.equal(skipped.response.status, 200, JSON.stringify(skipped.body));
    const skipRows = await app.db.all('SELECT id, parent_id FROM folders WHERE id IN (?, ?)', [sameA.id, sameB.id]);
    assert.equal(skipRows.filter(row => row.parent_id === destinationId).length, 1);

    const renameA = await createFolderIn(app, 'rename-folder', firstParent.id);
    const renameB = await createFolderIn(app, 'rename-folder', secondParent.id);
    dav.directories.add('/library/folder-source-a/rename-folder');
    dav.directories.add('/library/folder-source-b/rename-folder');
    const renamed = await moveItems(app, [], [renameA.id, renameB.id], destinationId, 'rename');
    assert.equal(renamed.response.status, 200, JSON.stringify(renamed.body));
    assert.deepEqual((await app.db.all('SELECT name FROM folders WHERE id IN (?, ?) ORDER BY name', [renameA.id, renameB.id]))
        .map(row => row.name), ['rename-folder', 'rename-folder (1)']);

    const overwriteA = await createFolderIn(app, 'overwrite-folder', firstParent.id);
    const overwriteB = await createFolderIn(app, 'overwrite-folder', secondParent.id);
    dav.directories.add('/library/folder-source-a/overwrite-folder');
    dav.directories.add('/library/folder-source-b/overwrite-folder');
    const duplicateOverwrite = await moveItems(app, [], [overwriteA.id, overwriteB.id], destinationId, 'overwrite');
    assert.equal(duplicateOverwrite.response.status, 400);
    assert.match(duplicateOverwrite.body.message, /批量移动中存在重复名称/);

    const folderSkipTarget = await createFolderIn(app, 'existing-folder-skip', destinationId);
    const folderSkipSource = await createFolderIn(app, 'existing-folder-skip', firstParent.id);
    dav.directories.add('/library/folder-source-a/existing-folder-skip');
    const existingSkip = await moveItems(app, [], [folderSkipSource.id], destinationId, 'skip');
    assert.equal(existingSkip.response.status, 200, JSON.stringify(existingSkip.body));
    assert.equal((await app.db.get('SELECT parent_id FROM folders WHERE id = ?', [folderSkipSource.id])).parent_id,
        firstParent.id);
    assert.ok(folderSkipTarget.id !== folderSkipSource.id);

    const folderOverwriteTarget = await createFolderIn(app, 'existing-folder-overwrite', destinationId);
    const folderOverwriteSource = await createFolderIn(app, 'existing-folder-overwrite', firstParent.id);
    dav.directories.add('/library/folder-source-a/existing-folder-overwrite');
    const existingOverwrite = await moveItems(app, [], [folderOverwriteSource.id], destinationId, 'overwrite');
    assert.equal(existingOverwrite.response.status, 400);
    assert.match(existingOverwrite.body.message, /暂不支持以覆盖方式合并目录/);
    assert.ok(folderOverwriteTarget.id !== folderOverwriteSource.id);

    const folderFileCollision = await createFolderIn(app, 'folder-file-collision', firstParent.id);
    dav.directories.add('/library/folder-source-a/folder-file-collision');
    await uploadIn(app, destinationId, 'folder-file-collision', 'target file');
    const fileCollision = await moveItems(app, [], [folderFileCollision.id], destinationId, 'rename');
    assert.equal(fileCollision.response.status, 400);
    assert.match(fileCollision.body.message, /已有同名文件/);

    const existingName = await createFolderIn(app, 'rename-on-conflict', destinationId);
    const renameConflict = await createFolderIn(app, 'rename-on-conflict', firstParent.id);
    dav.directories.add('/library/folder-source-a/rename-on-conflict');
    const renamedFolder = await moveItems(app, [], [renameConflict.id], destinationId, 'rename');
    assert.equal(renamedFolder.response.status, 200, JSON.stringify(renamedFolder.body));
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [renameConflict.id])).name,
        'rename-on-conflict (1)');
    assert.ok(existingName.id !== renameConflict.id);

    const sameParentFolder = await createFolderIn(app, 'already-in-parent', mountId);
    const sameParent = await moveItems(app, [], [sameParentFolder.id], mountId, 'rename');
    assert.equal(sameParent.response.status, 200, JSON.stringify(sameParent.body));
    assert.equal((await app.db.get('SELECT name, parent_id FROM folders WHERE id = ?', [sameParentFolder.id])).name,
        'already-in-parent');

    const nestedMount = await createFolderIn(app, 'nested-mount-marker', firstParent.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ?',
        ['dav-main', '/library/nested-marker', nestedMount.id]);
    const nestedMountMove = await moveItems(app, [], [nestedMount.id], destinationId, 'rename');
    assert.equal(nestedMountMove.response.status, 200, JSON.stringify(nestedMountMove.body));
    const foreignNestedMount = await createFolderIn(app, 'foreign-nested-mount-marker', firstParent.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ?',
        ['missing-nested-source', '/elsewhere', foreignNestedMount.id]);
    const foreignNestedMove = await moveItems(app, [], [foreignNestedMount.id], destinationId, 'rename');
    assert.equal(foreignNestedMove.response.status, 400);
    assert.match(foreignNestedMove.body.message, /不属于同一个存储源/);

    const descendantSource = await createFolderIn(app, 'descendant-source', mountId);
    const descendantTarget = await createFolderIn(app, 'descendant-target', descendantSource.id);
    const descendantMove = await moveItems(app, [], [descendantSource.id], descendantTarget.id, 'rename');
    assert.equal(descendantMove.response.status, 400);
    assert.match(descendantMove.body.message, /自身或子目录/);

    const mountedFile = await uploadIn(app, mountId, 's3-reject.txt', 'source');
    const s3Config = {
        storages: [
            { id: 'dav-main', type: 'webdav', name: 'Test DAV', enabled: true,
                config: { endpoint: dav.endpoint } },
            { id: 's3-target', type: 's3', name: 'S3 target', enabled: true,
                config: { endpoint: 'https://s3.invalid', bucket: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }
        ], defaultStorageId: 'dav-main'
    };
    // The request config is read from KV. Add the second source to the live configuration.
    const storedConfig = JSON.parse(await app.kv.get('config'));
    storedConfig.storages.push(s3Config.storages[1]);
    await app.kv.put('config', JSON.stringify(storedConfig));
    const s3Target = await createFolderIn(app, 's3-target-folder', app.accounts.tester.rootId);
    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['s3-target', s3Target.id]);
    const s3Result = await moveItems(app, [mountedFile.message_id], [], s3Target.id, 'rename');
    assert.equal(s3Result.response.status, 400);
    assert.match(s3Result.body.message, /只能移动到同一 WebDAV 存储源/);
});

test('mounted moves classify mixed unmounted files and folders against the target context', async t => {
    const { app, mountId } = await setupMounted(t);
    const rootId = app.accounts.tester.rootId;
    const target = await createFolderIn(app, 'plain-target-for-mounted-mix', rootId);
    const plainParent = await createFolderIn(app, 'plain-source-for-mounted-mix', rootId);
    const plainFileId = 'plain-file-in-mounted-move-batch';
    await addFile(app.db, {
        message_id: plainFileId, fileName: 'plain-batch-file.txt', mimetype: 'text/plain',
        file_id: 'plain-source/plain-batch-file.txt', size: 1, date: Date.now()
    }, plainParent.id, app.accounts.tester.id, 'webdav', 'dav-main');
    const mountedFolder = await createFolderIn(app, 'mounted-folder-in-plain-batch', mountId);

    const mixedFileFolder = await moveItems(app, [plainFileId], [mountedFolder.id], target.id, 'rename');
    assert.equal(mixedFileFolder.response.status, 400);
    assert.match(mixedFileFolder.body.message, /只能在同一全局挂载别名内移动/);

    const plainFolder = await createFolderIn(app, 'plain-folder-in-mounted-batch', rootId);
    const mountedFolder2 = await createFolderIn(app, 'second-mounted-folder-in-plain-batch', mountId);
    const mixedFolders = await moveItems(app, [], [plainFolder.id, mountedFolder2.id], target.id, 'rename');
    assert.equal(mixedFolders.response.status, 400);
    assert.match(mixedFolders.body.message, /只能在同一全局挂载别名内移动/);
});

test('mounted moves reject unsupported operations and roll back remote failures best-effort', async t => {
    const { app, dav, mountId, destinationId } = await setupMounted(t);
    const config = {
        storages: [{ id: 'dav-main', type: 'webdav', name: 'Test DAV', enabled: true,
            config: { endpoint: dav.endpoint } }], defaultStorageId: 'dav-main'
    };
    const storage = getStorageById('dav-main', config, {});
    const file = await uploadIn(app, mountId, 'unsupported-move.txt', 'payload');
    const moveObject = storage.moveObject;
    storage.moveObject = undefined;
    try {
        const result = await moveItems(app, [file.message_id], [], destinationId, 'rename');
        assert.equal(result.response.status, 400);
        assert.match(result.body.message, /不支持移动操作/);
    } finally {
        storage.moveObject = moveObject;
    }

    const folder = await createFolderIn(app, 'unsupported-directory-move', mountId);
    const moveDirectory = storage.moveDirectory;
    storage.moveDirectory = undefined;
    try {
        const result = await moveItems(app, [], [folder.id], destinationId, 'rename');
        assert.equal(result.response.status, 400);
        assert.match(result.body.message, /不支持移动操作/);
    } finally {
        storage.moveDirectory = moveDirectory;
    }

    const first = await uploadIn(app, mountId, 'rollback-first.txt', 'first');
    const second = await uploadIn(app, mountId, 'rollback-second.txt', 'second');
    dav.failNext('MOVE', `/${second.file_id}`, 503, 'later source failed');
    dav.failNext('MOVE', `/library/Destination/${first.fileName}`, 503, 'rollback failed');
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
        const result = await moveItems(app, [first.message_id, second.message_id], [], destinationId, 'rename');
        assert.equal(result.response.status, 400);
        assert.match(result.body.message, /503/);
    } finally {
        console.error = originalError;
    }
    assert.ok(errors.some(args => String(args[0]).includes('WebDAV 移动回滚失败:')));
});

test('mounted rename planning reports when every generated suffix is already occupied', async t => {
    const { app, mountId, destinationId } = await setupMounted(t);
    const source = await uploadIn(app, mountId, 'suffix-exhaustion.txt', 'source');
    await uploadIn(app, destinationId, 'suffix-exhaustion.txt', 'existing target');
    const originalGet = Database.prototype.get;
    Database.prototype.get = async function (sql, params) {
        if (String(sql).includes('SELECT 1 FROM files WHERE folder_id = ? AND user_id = ? AND fileName = ? AND deleted_at IS NULL LIMIT 1')
            && String(params?.[0]) === String(destinationId)) return { ok: 1 };
        return originalGet.call(this, sql, params);
    };
    try {
        const result = await moveItems(app, [source.message_id], [], destinationId, 'rename');
        assert.equal(result.response.status, 400);
        assert.equal(result.body.message, '无法生成不冲突的名称');
    } finally {
        Database.prototype.get = originalGet;
    }
});

test('mounted folder transfers to a different global alias are rejected', async t => {
    const { app, dav, mountId } = await setupMounted(t);
    dav.directories.add('/alternate-library');
    const alias = await createFolderIn(app, 'Other alias', app.accounts.tester.rootId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ?',
        ['dav-main', '/alternate-library', alias.id]);
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [alias.id, app.accounts.tester.id, app.accounts.tester.id, alias.id, Date.now()]
    );
    const destination = await createFolderIn(app, 'Alternate target', alias.id);
    const source = await uploadIn(app, mountId, 'cross-alias.txt', 'not movable across aliases');
    const result = await moveItems(app, [source.message_id], [], destination.id, 'rename');
    assert.equal(result.response.status, 400);
    assert.match(result.body.message, /同一挂载别名内移动/);

    const folder = await createFolderIn(app, 'cross-alias-folder', mountId);
    dav.directories.add('/library/cross-alias-folder');
    const folderResult = await moveItems(app, [], [folder.id], destination.id, 'rename');
    assert.equal(folderResult.response.status, 400);
    assert.match(folderResult.body.message, /只能在同一全局挂载别名内移动/);
});

test('mounted WebDAV root reservations are rejected for files and folders', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const config = {
        storages: [{ id: 'dav-main', type: 'webdav', name: 'Test DAV', enabled: true,
            config: { endpoint: dav.endpoint } }], defaultStorageId: 'dav-main'
    };
    const app = await createTestApp({ config });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const mountResponse = await app.json('/api/folder/create', {
        name: 'Root mount', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    assert.equal(mountResponse.status, 200);
    const mountId = (await mountResponse.json()).folder.id;
    const mounted = await app.json('/api/admin/mount', { folderId: mountId, sourceId: 'dav-main', path: '/' });
    assert.equal(mounted.status, 200, await mounted.clone().text());

    dav.objects.set('/ordinary.txt', Buffer.from('existing file'));
    const fileId = 'reserved-root-file';
    await addFile(app.db, {
        message_id: fileId, fileName: 'ordinary.txt', mimetype: 'text/plain',
        file_id: 'ordinary.txt', size: 13, date: Date.now()
    }, mountId, userId, 'webdav', 'dav-main');
    const fileRename = await app.json('/api/rename', {
        type: 'file', id: fileId, name: '.webdisk-trash'
    });
    assert.equal(fileRename.status, 400);
    assert.match((await fileRename.json()).message, /系统保留名称/);

    const folderResponse = await app.json('/api/folder/create', {
        name: 'ordinary-folder', parentId: app.encryptId(mountId)
    });
    assert.equal(folderResponse.status, 200);
    const folder = (await folderResponse.json()).folder;
    dav.directories.add('/ordinary-folder');
    const folderRename = await app.json('/api/rename', {
        type: 'folder', id: folder.id, name: '.webdisk-versions'
    });
    assert.equal(folderRename.status, 400);
    assert.match((await folderRename.json()).message, /系统保留名称/);

    const nestedSource = await createFolderIn(app, 'source-dir', mountId);
    const reservedSourceId = 'reserved-root-move-file';
    dav.directories.add('/source-dir');
    dav.objects.set('/source-dir/.webdisk-trash', Buffer.from('reserved name'));
    await addFile(app.db, {
        message_id: reservedSourceId, fileName: '.webdisk-trash', mimetype: 'text/plain',
        file_id: 'source-dir/.webdisk-trash', size: 13, date: Date.now()
    }, nestedSource.id, userId, 'webdav', 'dav-main');
    const reservedFileMove = await moveItems(app, [reservedSourceId], [], mountId, 'rename');
    assert.equal(reservedFileMove.response.status, 400);
    assert.match(reservedFileMove.body.message, /系统保留名称/);

    const reservedParent = await createFolderIn(app, 'reserved-parent', mountId);
    const reservedFolder = await createFolderIn(app, '.webdisk-versions', reservedParent.id);
    dav.directories.add('/reserved-parent');
    dav.directories.add('/reserved-parent/.webdisk-versions');
    const reservedFolderMove = await moveItems(app, [], [reservedFolder.id], mountId, 'rename');
    assert.equal(reservedFolderMove.response.status, 400);
    assert.match(reservedFolderMove.body.message, /系统保留名称/);
});
