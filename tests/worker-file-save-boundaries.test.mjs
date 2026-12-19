import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { addFile } from '../src/data.js';
import Database from '../src/database.js';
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

test('WebDAV PUT response loss removes the uncertain replacement and leaves the old pointer active', async t => {
    const { app, remote } = await webdavApp(t);
    const file = await fileRow(app, 'lost-put-reply.txt', app.accounts.tester.rootId, 'known good');
    remote.dropNextResponse('PUT', '*');

    const saved = await app.save(file.message_id, 'server stored this but lost the reply');
    assert.equal(saved.status, 502, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('known good'));
    assert.equal(remote.objects.get(`/${file.file_id}`).toString(), 'known good');
    assert.equal(remote.objects.size, 1);
    const operation = await app.db.get('SELECT state, active_key FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.equal(operation.state, 'rolled_back');
    assert.equal(operation.active_key, null);
});

test('WebDAV editor ETag prevents stale saves and success returns the new validator', async t => {
    const { app, remote } = await webdavApp(t);
    const file = await fileRow(app, 'etag-edit.txt', app.accounts.tester.rootId, 'before');
    const initial = await app.request(`/download/proxy/${file.message_id}`);
    assert.equal(initial.status, 200, await initial.clone().text());
    const staleEtag = initial.headers.get('etag');
    assert.ok(staleEtag);

    const saved = await app.json('/api/file/save', {
        id: file.message_id, content: 'after', expectedEtag: staleEtag
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const nextEtag = saved.headers.get('etag');
    assert.ok(nextEtag);
    assert.notEqual(nextEtag, staleEtag);

    const pointer = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(pointer.size, 5);
    assert.notEqual(pointer.file_id, file.file_id);
    assert.equal(remote.objects.get(`/${pointer.file_id}`).toString(), 'after');
    const version = await app.db.get('SELECT file_id, size FROM file_versions WHERE message_id = ?', [file.message_id]);
    assert.deepEqual(version, { file_id: file.file_id, size: 6 });

    const staleRetry = await app.json('/api/file/save', {
        id: file.message_id, content: 'stale overwrite', expectedEtag: staleEtag
    });
    assert.equal(staleRetry.status, 409, await staleRetry.clone().text());
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', [file.message_id])).file_id, pointer.file_id);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 1);
    const operation = await app.db.get('SELECT state, active_key, needs_restore FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.equal(operation.state, 'committed');
    assert.equal(operation.active_key, null);
    assert.equal(operation.needs_restore, 0);
});

test('D1 commit response loss is resolved by reading the journal without undoing the committed object', async t => {
    const { app, remote } = await webdavApp(t);
    const file = await fileRow(app, 'uncertain-d1.txt', app.accounts.tester.rootId, 'old');
    const originalRunBatch = Database.prototype.runBatch;
    let simulatedLoss = false;
    Database.prototype.runBatch = async function (statements) {
        const result = await originalRunBatch.call(this, statements);
        if (!simulatedLoss && statements.some(statement => statement.sql.includes('UPDATE files'))) {
            simulatedLoss = true;
            throw new Error('simulated lost D1 batch response');
        }
        return result;
    };
    let saved;
    try {
        saved = await app.save(file.message_id, 'new committed text');
    } finally {
        Database.prototype.runBatch = originalRunBatch;
    }

    assert.equal(simulatedLoss, true);
    assert.equal(saved.status, 200, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.size, Buffer.byteLength('new committed text'));
    assert.equal(remote.objects.get(`/${current.file_id}`).toString(), 'new committed text');
    assert.equal((await app.db.get('SELECT state FROM file_save_operations WHERE message_id = ?', [file.message_id])).state,
        'committed');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 1);
});

test('D1 commit failure rolls back an ordinary WebDAV replacement and keeps the old pointer', async t => {
    const { app, remote } = await webdavApp(t);
    const file = await fileRow(app, 'd1-rollback.txt', app.accounts.tester.rootId, 'original');
    const originalRunBatch = Database.prototype.runBatch;
    let failedCommit = false;
    Database.prototype.runBatch = async function (statements) {
        if (!failedCommit && statements.some(statement => statement.sql.includes('UPDATE files'))) {
            failedCommit = true;
            throw new Error('simulated D1 batch failure before commit');
        }
        return await originalRunBatch.call(this, statements);
    };
    let saved;
    try {
        saved = await app.save(file.message_id, 'uncommitted replacement');
    } finally {
        Database.prototype.runBatch = originalRunBatch;
    }

    assert.equal(failedCommit, true);
    assert.equal(saved.status, 502, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('original'));
    assert.equal(remote.objects.get(`/${file.file_id}`).toString(), 'original');
    assert.equal(remote.objects.size, 1, 'the uncommitted random replacement object is removed');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 0);
    const operation = await app.db.get('SELECT state, active_key FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.equal(operation.state, 'rolled_back');
    assert.equal(operation.active_key, null);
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
    const editedBody = await edited.json();
    assert.equal(editedBody.success, true);
    assert.equal(editedBody.size, 8);
    assert.match(editedBody.operationId, /^[0-9a-f-]{36}$/i);
    assert.equal(editedBody.state, 'committed');
    assert.equal((await app.db.get('SELECT size FROM files WHERE message_id = ?', [file.message_id])).size, 8);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 1);

    const cleared = await app.save(file.message_id, '');
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json();
    assert.equal(clearedBody.success, true);
    assert.equal(clearedBody.size, 0);
    assert.match(clearedBody.operationId, /^[0-9a-f-]{36}$/i);
    assert.equal(clearedBody.state, 'committed');
    assert.equal((await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id])).file_id, '');

    const failingFile = await fileRow(app, 'failure.txt');
    const originalUpload = WebDAVStorage.prototype.upload;
    const originalError = console.error;
    WebDAVStorage.prototype.upload = async () => { throw new Error('simulated save failure'); };
    console.error = () => {};
    try {
        const failure = await app.save(failingFile.message_id, 'replacement');
        assert.equal(failure.status, 502);
        assert.match((await failure.json()).message, /原文件仍保持不变/);
    } finally {
        WebDAVStorage.prototype.upload = originalUpload;
        console.error = originalError;
    }
});
