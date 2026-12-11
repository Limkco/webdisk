import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile } from '../src/data.js';
import { createTestApp } from './helpers/test-app.mjs';

const raw = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

test('share create/cancel routes validate ownership, type, password, expiry, and conditional revocation', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const file = { message_id: 'share-route-file' };
    await addFile(app.db, {
        message_id: file.message_id, fileName: 'share-route.txt', mimetype: 'text/plain',
        file_id: 'share-route-object', size: 7, date: Date.now()
    }, app.accounts.tester.rootId, app.accounts.tester.id, 'webdav');
    const folderResponse = await app.json('/api/folder/create', {
        name: 'Share target', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    const folderId = (await folderResponse.json()).folder.id;

    const malformed = await raw(app, '/api/share/create', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const badType = await app.json('/api/share/create', { itemType: 'unknown', itemId: file.message_id });
    assert.equal(badType.status, 400);
    assert.equal((await badType.json()).message, '类型错误');

    const longPassword = await app.json('/api/share/create', {
        itemType: 'file', itemId: file.message_id, password: 'x'.repeat(129)
    });
    assert.equal(longPassword.status, 400);
    assert.equal((await longPassword.json()).message, '分享密码过长');

    const missingFile = await app.json('/api/share/create', { itemType: 'file', itemId: 'missing', password: '' });
    assert.equal(missingFile.status, 404);
    assert.equal((await missingFile.json()).message, '文件不存在或无权访问');
    const missingFolder = await app.json('/api/share/create', { itemType: 'folder', itemId: 999999 });
    assert.equal(missingFolder.status, 404);
    assert.equal((await missingFolder.json()).message, '文件夹不存在或无权访问');

    const lockedFolderResponse = await app.json('/api/folder/create', {
        name: 'Locked share target', parentId: app.encryptId(folderId)
    });
    const lockedFolderId = (await lockedFolderResponse.json()).folder.id;
    await app.json('/api/folder/lock', { folderId: app.encryptId(lockedFolderId), password: 'secret' });
    const lockedFolder = await app.json('/api/share/create', { itemType: 'folder', itemId: lockedFolderId });
    assert.equal(lockedFolder.status, 403);
    assert.equal((await lockedFolder.json()).message, '无法为已加密目录或其内容创建分享链接');

    const badExpiry = await app.json('/api/share/create', {
        itemType: 'file', itemId: file.message_id, expiresIn: 'custom', customExpiresAt: 'not-a-date'
    });
    assert.equal(badExpiry.status, 400);
    assert.match((await badExpiry.json()).message, /自定义过期时间/);

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    app.env.DB.prepare = sql => {
        if (/SELECT 1 FROM files WHERE message_id/i.test(String(sql))) {
            return { bind() { return { async first() { return null; } }; } };
        }
        return originalPrepare(sql);
    };
    try {
        const racedDelete = await app.json('/api/share/create', { itemType: 'file', itemId: file.message_id });
        assert.equal(racedDelete.status, 400);
        assert.deepEqual(await racedDelete.json(), { success: false, message: '项目未找到或已删除' });
    } finally {
        app.env.DB.prepare = originalPrepare;
    }

    const valid = await app.json('/api/share/create', { itemType: 'file', itemId: file.message_id });
    assert.equal(valid.status, 200);
    const { token } = await valid.json();
    const malformedCancel = await raw(app, '/api/share/cancel', '{');
    assert.equal(malformedCancel.status, 400);
    assert.equal((await malformedCancel.json()).message, '类型错误');

    const invalidCancel = await app.json('/api/share/cancel', { itemType: 'unknown', itemId: file.message_id });
    assert.equal(invalidCancel.status, 400);
    assert.equal((await invalidCancel.json()).message, '类型错误');

    const absent = await app.json('/api/share/cancel', { token: 'not-a-real-token' });
    assert.deepEqual(await absent.json(), { success: false, removed: 0 });
    const revoked = await app.json('/api/share/cancel', { token });
    assert.deepEqual(await revoked.json(), { success: true, removed: 1 });
    const revokedAgain = await app.json('/api/share/cancel', { token });
    assert.deepEqual(await revokedAgain.json(), { success: false, removed: 0 });
});

test('share creation reports database insert failures without leaking details', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const file = { message_id: 'share-insert-failure-file' };
    await addFile(app.db, {
        message_id: file.message_id, fileName: 'insert-failure.txt', mimetype: 'text/plain',
        file_id: 'share-insert-object', size: 7, date: Date.now()
    }, app.accounts.tester.rootId, app.accounts.tester.id, 'webdav');
    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    app.env.DB.prepare = sql => {
        if (/INSERT INTO shares/i.test(String(sql))) throw new Error('share insert unavailable');
        return originalPrepare(sql);
    };
    console.error = () => {};
    try {
        const response = await app.json('/api/share/create', { itemType: 'file', itemId: file.message_id });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '数据库操作失败: share insert unavailable');
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
});
