import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t) {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } } });
    t.after(() => app.d1.close());
    const uploaded = await app.upload([
        { name: 'shared.txt', content: 'shared body' },
        { name: 'protected.txt', content: 'protected body' }
    ]);
    assert.equal(uploaded.status, 200);
    const file = await app.db.get('SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?', ['shared.txt']);
    const protectedFile = await app.db.get('SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?', ['protected.txt']);
    const folderResponse = await app.json('/api/folder/create', {
        name: 'shared-folder', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    assert.equal(folderResponse.status, 200);
    return {
        app,
        fileId: file.message_id,
        protectedFileId: protectedFile.message_id,
        folderId: (await folderResponse.json()).folder.id
    };
}

async function createShare(app, body) {
    const response = await app.json('/api/share/create', body);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
}

async function auth(app, token, body = '{}') {
    return app.anonymous(`/api/public/share/${token}/auth`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body
    });
}

test('share routes reject mismatched object IDs, wrong share types, and owners without read permission', async t => {
    const { app, fileId, protectedFileId, folderId } = await setup(t);
    const fileShare = await createShare(app, { itemType: 'file', itemId: fileId });
    const folderShare = await createShare(app, { itemType: 'folder', itemId: folderId });

    const mismatch = await app.anonymous(`/share/download/${fileShare.token}/wrong-message-id`);
    assert.equal(mismatch.status, 404);
    assert.equal(await mismatch.text(), 'File Not Found');

    const folderAsFile = await app.anonymous(`/share/download/${folderShare.token}`);
    assert.equal(folderAsFile.status, 404);
    assert.equal(await folderAsFile.text(), 'File Not Found');
    const fileAsZip = await app.anonymous(`/share/download-folder/${fileShare.token}`);
    assert.equal(fileAsZip.status, 404);
    assert.equal(await fileAsZip.text(), 'Shared folder not found');

    const noPassword = await auth(app, fileShare.token);
    assert.equal(noPassword.status, 400);
    assert.equal((await noPassword.json()).message, '该分享无需密码');

    const protectedShare = await createShare(app, { itemType: 'file', itemId: protectedFileId, password: 'secret' });
    await app.db.run('UPDATE users SET is_admin = 0, permissions = ? WHERE id = ?', [
        JSON.stringify({ ...DEFAULT_USER_PERMISSIONS, storageManage: true, storageRead: false }),
        app.accounts.tester.id
    ]);
    const deniedOwner = await auth(app, protectedShare.token, JSON.stringify({ password: 'secret' }));
    assert.equal(deniedOwner.status, 404);
    assert.equal((await deniedOwner.json()).message, '分享不存在或已过期');
});
