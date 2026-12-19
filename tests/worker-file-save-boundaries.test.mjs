import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { addFile } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const postRaw = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

async function webdavApp(t, passwordBypass = true) {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    return { app, remote };
}

async function fileRow(app, name, folderId = app.accounts.tester.rootId, content = 'initial') {
    const response = await app.upload([{ name, content }], 'rename', { folderId });
    assert.equal(response.status, 200);
    const rows = await app.db.all(
        'SELECT CAST(message_id AS TEXT) AS message_id, fileName, file_id, folder_id, size FROM files WHERE fileName = ? AND folder_id = ? ORDER BY date DESC',
        [name, folderId]
    );
    assert.ok(rows.length);
    return rows[0];
}

test('file save validates request shape, size, ownership, folder, lock state, and storage availability', async t => {
    const { app } = await webdavApp(t, false);
    const malformed = await postRaw(app, '/api/file/save', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const badParameters = await app.json('/api/file/save', { id: 1, content: 'text' });
    assert.equal(badParameters.status, 400);
    assert.equal((await badParameters.json()).message, '参数错误');

    const tooLarge = await app.json('/api/file/save', { id: 'missing', content: 'x'.repeat(5 * 1024 * 1024 + 1) });
    assert.equal(tooLarge.status, 413);
    assert.equal((await tooLarge.json()).message, '在线编辑内容不能超过 5 MB');

    const missing = await app.json('/api/file/save', { id: 'missing', content: 'text' });
    assert.equal(missing.status, 404);

    const orphanId = 'orphan-save-row';
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type)
         VALUES (?, 'orphan.txt', 'text/plain', 'orphan-key', ?, 1, NULL, ?, 'webdav')`,
        [orphanId, Date.now(), app.accounts.tester.id]
    );
    const orphan = await app.json('/api/file/save', { id: orphanId, content: 'text' });
    assert.equal(orphan.status, 404, 'orphan records are hidden by the folder-status join before the defensive null-folder check');
    assert.equal((await orphan.json()).message, '文件不存在或无权访问');

    const folderResponse = await app.json('/api/folder/create', {
        name: 'Locked edit', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    assert.equal(folderResponse.status, 200);
    const lockedFolder = (await folderResponse.json()).folder;
    const lockedFile = await fileRow(app, 'locked-edit.txt', lockedFolder.id);
    assert.equal((await app.json('/api/folder/lock', {
        folderId: app.encryptId(lockedFolder.id), password: 'folder-secret'
    })).status, 200);
    const locked = await app.json('/api/file/save', { id: lockedFile.message_id, content: 'changed' });
    assert.equal(locked.status, 403);
    assert.match((await locked.json()).message, /已加密/);
});

test('file save writes replacements to the file’s explicit non-default storage source', async t => {
    const sourceA = await startFakeWebDAV();
    const sourceB = await startFakeWebDAV();
    t.after(() => sourceA.server.close());
    t.after(() => sourceB.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'source-b', storages: [
            { id: 'source-a', type: 'webdav', name: 'Source A', enabled: true, config: { endpoint: sourceA.endpoint } },
            { id: 'source-b', type: 'webdav', name: 'Source B', enabled: true, config: { endpoint: sourceB.endpoint } }
        ] },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['source-a', rootId]);

    const uploaded = await app.upload([{ name: 'source-owned.txt', content: 'before' }]);
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    const file = await app.db.get(
        'SELECT CAST(message_id AS TEXT) AS message_id, file_id, storage_id FROM files WHERE user_id = ? AND fileName = ?',
        [userId, 'source-owned.txt']
    );
    assert.equal(file.storage_id, 'source-a');
    assert.ok(sourceA.objects.has(`/${file.file_id}`));

    const saved = await app.save(file.message_id, 'after');
    assert.equal(saved.status, 200, await saved.clone().text());
    const updated = await app.db.get('SELECT file_id, storage_id FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(updated.storage_id, 'source-a');
    assert.notEqual(updated.file_id, file.file_id);
    assert.ok(sourceA.objects.has(`/${updated.file_id}`), 'replacement object is written to the owning source');
    assert.ok(!sourceB.objects.has(`/${updated.file_id}`), 'default source is not used as a silent substitute');
    assert.equal((await app.db.get('SELECT storage_id FROM file_versions WHERE message_id = ?', [file.message_id])).storage_id, 'source-a');
});

test('WebDAV file save verifies stored bytes and keeps the previous object when the server truncates a PUT', async t => {
    const { app, remote } = await webdavApp(t);
    const file = await fileRow(app, 'truncated-edit.txt', app.accounts.tester.rootId, 'original complete text');
    const originalKey = file.file_id;

    // Simulate a WebDAV server that returns 201 but persists only a prefix of the request body.
    remote.truncateNextPut(6);
    const saved = await app.save(file.message_id, 'replacement content that must not be truncated');
    assert.equal(saved.status, 502, await saved.clone().text());
    assert.match((await saved.json()).message, /校验未通过/);

    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, originalKey, 'the database pointer must remain on the known-good object');
    assert.equal(current.size, Buffer.byteLength('original complete text'));
    assert.equal(remote.objects.get(`/${originalKey}`).toString(), 'original complete text');
    assert.equal(remote.objects.size, 1, 'the unverified replacement should be removed');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 0,
        'failed saves must not archive or replace the known-good current version');
});

test('file save handles missing storage, empty contents, archival, and adapter failures safely', async t => {
    const appNoStorage = await createTestApp({ config: {} });
    t.after(() => appNoStorage.d1.close());
    const noStorageFileId = 'no-storage-save-file';
    await addFile(appNoStorage.db, {
        message_id: noStorageFileId, fileName: 'no-storage.txt', mimetype: 'text/plain',
        file_id: '', size: 0, date: Date.now()
    }, appNoStorage.accounts.tester.rootId, appNoStorage.accounts.tester.id, null, null);
    const noStorage = await appNoStorage.json('/api/file/save', { id: noStorageFileId, content: 'text' });
    assert.equal(noStorage.status, 500);
    assert.equal((await noStorage.json()).message, '尚未配置存储源，请先在管理后台添加存储源。');

    const { app } = await webdavApp(t);
    const file = await fileRow(app, 'editable.txt', app.accounts.tester.rootId, 'old text');
    const edited = await app.save(file.message_id, 'new text');
    assert.equal(edited.status, 200);
    assert.deepEqual(await edited.json(), { success: true, size: 8 });
    assert.equal((await app.db.get('SELECT size FROM files WHERE message_id = ?', [file.message_id])).size, 8);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 1);

    const cleared = await app.save(file.message_id, '');
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { success: true, size: 0 });
    assert.equal((await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id])).file_id, '');

    const failingFile = await fileRow(app, 'failure.txt');
    const originalUpload = WebDAVStorage.prototype.upload;
    const originalError = console.error;
    WebDAVStorage.prototype.upload = async () => { throw new Error('simulated save failure'); };
    console.error = () => {};
    try {
        const failure = await app.save(failingFile.message_id, 'replacement');
        assert.equal(failure.status, 500);
        assert.equal((await failure.json()).message, '保存失败');
    } finally {
        WebDAVStorage.prototype.upload = originalUpload;
        console.error = originalError;
    }
});
