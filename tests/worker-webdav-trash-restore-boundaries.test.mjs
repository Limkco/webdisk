import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t) {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const mountResponse = await app.json('/api/folder/create', { name: 'Mount', parentId: app.encryptId(rootId) });
    assert.equal(mountResponse.status, 200);
    const mountId = (await mountResponse.json()).folder.id;
    const configured = await app.json('/api/admin/mount', { folderId: mountId, sourceId: 'remote', path: '/library' });
    assert.equal(configured.status, 200, await configured.clone().text());
    const destinationResponse = await app.json('/api/folder/create', { name: 'Destination', parentId: app.encryptId(mountId) });
    assert.equal(destinationResponse.status, 200);
    const destinationId = (await destinationResponse.json()).folder.id;
    return { app, remote, mountId, destinationId };
}

async function addTrashRow(app, folderId, messageId, fileName, fileId) {
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id,
                            storage_type, storage_id, is_deleted, deleted_at)
         VALUES (?, ?, 'text/plain', ?, ?, 3, ?, ?, 'webdav', 'remote', 1, ?)`,
        [messageId, fileName, fileId, Date.now(), folderId, app.accounts.tester.id, Date.now()]
    );
}

async function uploadIn(app, folderId, name, content) {
    const response = await app.upload([{ name, content }], 'rename', { folderId });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
    return app.db.get(
        'SELECT CAST(message_id AS TEXT) AS message_id, fileName, file_id, folder_id, is_deleted FROM files WHERE fileName = ? AND folder_id = ? ORDER BY date DESC LIMIT 1',
        [name, folderId]
    );
}

async function overwriteMove(app, source, destinationId) {
    const response = await app.json('/api/move', {
        files: [source.message_id], folders: [], targetFolderId: app.encryptId(destinationId), conflictMode: 'overwrite'
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).success, true);
}

test('overwritten mounted WebDAV files restore from the hidden trash key using a conflict-safe destination name', async t => {
    const { app, remote, mountId, destinationId } = await setup(t);
    const source = await uploadIn(app, mountId, 'restore.txt', 'new value');
    const target = await uploadIn(app, destinationId, 'restore.txt', 'old value');
    await overwriteMove(app, source, destinationId);

    const stashed = await app.db.get(
        'SELECT file_id, is_deleted FROM files WHERE message_id = ?', [target.message_id]
    );
    assert.equal(stashed.is_deleted, 1);
    assert.match(stashed.file_id, /^\.webdisk-trash\//);
    assert.ok(remote.objects.has(`/${stashed.file_id}`));

    const restoredResponse = await app.json('/api/trash/restore', {
        files: [target.message_id], folders: [], conflictMode: 'rename'
    });
    assert.equal(restoredResponse.status, 200, await restoredResponse.clone().text());
    assert.deepEqual(await restoredResponse.json(), { success: true });
    const restored = await app.db.get(
        'SELECT fileName, file_id, is_deleted, deleted_at FROM files WHERE message_id = ?', [target.message_id]
    );
    assert.match(restored.fileName, /^restore\.txt_overwritten_\d+$/);
    assert.equal(restored.file_id, `library/Destination/${restored.fileName}`);
    assert.equal(restored.is_deleted, 0);
    assert.equal(restored.deleted_at, null);
    assert.equal(remote.objects.get(`/${restored.file_id}`).toString(), 'old value');
    assert.equal(remote.objects.has(`/${stashed.file_id}`), false);
});

test('remote restore failures roll the file index back to trash and log failed remote rollback attempts', async t => {
    const { app, remote, destinationId } = await setup(t);
    const trashKey = '.webdisk-trash/failed-restore';
    remote.objects.set(`/${trashKey}`, Buffer.from('retry me'));
    await addTrashRow(app, destinationId, 'failed-restore-row', 'failed-restore.txt', trashKey);

    const originalMove = WebDAVStorage.prototype.moveObject;
    let moves = 0;
    WebDAVStorage.prototype.moveObject = async function () {
        moves++;
        throw new Error(moves === 1 ? 'remote MOVE failed' : 'remote rollback failed');
    };
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['failed-restore-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /恢复 WebDAV 文件失败：remote MOVE failed/);
    } finally {
        WebDAVStorage.prototype.moveObject = originalMove;
        console.error = originalError;
    }
    assert.equal(moves, 2, 'the handler attempts to move the object back after a failed restoration');
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['failed-restore-row'])).is_deleted, 1);
    assert.ok(remote.objects.has(`/${trashKey}`));
    assert.ok(errors.some(args => args[0] === 'WebDAV 回收站恢复回滚失败:'));
});

test('restore logs when the post-failure database state rollback also fails', async t => {
    const { app, remote, destinationId } = await setup(t);
    const trashKey = '.webdisk-trash/state-rollback';
    remote.objects.set(`/${trashKey}`, Buffer.from('retry me'));
    await addTrashRow(app, destinationId, 'state-rollback-row', 'state-rollback.txt', trashKey);
    assert.equal((await app.request('/api/user/me')).status, 200);
    await app.settle();

    const originalMove = WebDAVStorage.prototype.moveObject;
    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    const errors = [];
    WebDAVStorage.prototype.moveObject = async () => { throw new Error('remote MOVE failed'); };
    app.env.DB.prepare = sql => {
        if (/UPDATE files SET is_deleted = 1, deleted_at = \?/i.test(String(sql))) {
            throw new Error('state rollback unavailable');
        }
        return originalPrepare(sql);
    };
    console.error = (...args) => errors.push(args);
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['state-rollback-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /remote MOVE failed/);
    } finally {
        WebDAVStorage.prototype.moveObject = originalMove;
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === 'WebDAV 回收站恢复状态回滚失败:'));
});
