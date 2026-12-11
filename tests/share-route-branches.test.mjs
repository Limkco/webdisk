import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t, config = { storageMode: 'webdav', webdav: { endpoint: '' } }) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: config.storageMode === 'webdav'
        ? { ...config, webdav: { endpoint: webdav.endpoint } }
        : config
    });
    t.after(() => app.d1.close());
    await app.upload([{ name: 'root.txt', content: 'root' }]);
    const sub = await app.json('/api/folder/create', { name: 'shared-folder', parentId: app.encryptedRootId });
    assert.equal(sub.status, 200);
    const folderId = app.d1.query(`SELECT id FROM folders WHERE name = 'shared-folder'`)[0].id;
    await app.upload([{ name: 'inside.txt', content: 'inside' }], 'rename', { folderId });
    const fileId = name => app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?', [name]
    )[0].message_id;
    return { app, webdav, folderId, fileId };
}

async function createShare(app, body) {
    const response = await app.json('/api/share/create', body);
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    return response.json();
}

const authRequest = (app, token, body) => app.anonymous(`/api/public/share/${token}/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
});

test('share password endpoint rejects malformed JSON and rate-limits repeated attempts', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const token = 'invalid-json-rate-limit-case';
    const malformed = await authRequest(app, token, '{');
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { success: false, message: '请求格式错误' });

    for (let attempt = 0; attempt < 7; attempt++) {
        const missing = await authRequest(app, token, '{}');
        assert.equal(missing.status, 404);
    }
    const limited = await authRequest(app, token, '{}');
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).message, /尝试次数过多/);
});

test('shares created before a parent folder is locked become inaccessible to preview and ZIP download', async t => {
    const { app, folderId, fileId } = await setup(t);
    const share = await createShare(app, { itemType: 'folder', itemId: folderId });
    const childShare = await createShare(app, { itemType: 'file', itemId: fileId('inside.txt') });

    const locked = await app.json('/api/folder/lock', { folderId: app.encryptId(folderId), password: 'secret' });
    assert.equal(locked.status, 200);
    assert.equal((await app.anonymous(`/api/public/share/${share.token}`)).status, 404);
    assert.equal((await app.anonymous(`/api/public/share/${childShare.token}`)).status, 404,
        'a file share is also invalidated when its containing folder is locked');
    const zip = await app.anonymous(`/share/download-folder/${share.token}`);
    assert.equal(zip.status, 403);
    assert.match(await zip.text(), /加密目录/);
    assert.equal((await app.anonymous(`/share/download/${childShare.token}`)).status, 403);
});

test('shared-folder browsing rejects malformed, deleted, and encrypted descendants', async t => {
    const { app, folderId } = await setup(t);
    const rootShare = await createShare(app, { itemType: 'folder', itemId: folderId });
    const childResponse = await app.json('/api/folder/create', {
        name: 'nested-secret', parentId: app.encryptId(folderId)
    });
    assert.equal(childResponse.status, 200);
    const childId = (await childResponse.json()).folder.id;
    const deletedResponse = await app.json('/api/folder/create', {
        name: 'nested-deleted', parentId: app.encryptId(folderId)
    });
    assert.equal(deletedResponse.status, 200);
    const deletedId = (await deletedResponse.json()).folder.id;
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), deletedId]);
    await app.json('/api/folder/lock', { folderId: app.encryptId(childId), password: 'secret' });

    const malformed = await app.anonymous(`/api/public/share/${rootShare.token}?folder=not-a-number`);
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '无效的目录');

    const deleted = await app.anonymous(`/api/public/share/${rootShare.token}?folder=${deletedId}`);
    assert.equal(deleted.status, 404);
    assert.equal((await deleted.json()).message, '目录不存在');

    const locked = await app.anonymous(`/api/public/share/${rootShare.token}?folder=${childId}`);
    assert.equal(locked.status, 403);
    assert.equal((await locked.json()).message, '该目录已加密');
});

test('folder ZIP download quota is consumed once, and oversized archives fail before streaming', async t => {
    const { app, folderId, fileId } = await setup(t);
    const share = await createShare(app, { itemType: 'folder', itemId: folderId, maxDownloads: 1 });
    await app.db.run('UPDATE files SET size = ? WHERE message_id = ?', [0x1_0000_0000, fileId('inside.txt')]);

    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
        const oversized = await app.anonymous(`/share/download-folder/${share.token}`);
        assert.equal(oversized.status, 500);
        assert.equal(await oversized.text(), '打包下载失败');
        const exhausted = await app.anonymous(`/share/download-folder/${share.token}`);
        assert.equal(exhausted.status, 403);
        assert.match(await exhausted.text(), /上限/);
    } finally {
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === 'Zip Error:'));
});

test('folder ZIP download reports an unconfigured storage backend', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const created = await app.json('/api/folder/create', { name: 'no-storage', parentId: app.encryptedRootId });
    assert.equal(created.status, 200);
    const folderId = app.d1.query(`SELECT id FROM folders WHERE name = 'no-storage'`)[0].id;
    const share = await createShare(app, { itemType: 'folder', itemId: folderId });

    const response = await app.anonymous(`/share/download-folder/${share.token}`);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Storage not configured');
});

test('text share falls back to the share page if streaming the file throws', async t => {
    const { app, webdav, fileId } = await setup(t);
    const messageId = fileId('root.txt');
    const share = await createShare(app, { itemType: 'file', itemId: messageId });
    const file = app.d1.query('SELECT file_id FROM files WHERE message_id = ?', [messageId])[0];
    webdav.objects.delete(`/${file.file_id}`);

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        const response = await app.anonymous(`/share/view/file/${share.token}`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') || '', /text\/html/);
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.some(args => args[0] === '纯文本分享直出失败，回退到分享页:'));
});
