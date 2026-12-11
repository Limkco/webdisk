import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp } from './helpers/test-app.mjs';

const postRaw = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

async function newFolder(app, name, parentId) {
    const response = await app.json('/api/folder/create', {
        name, parentId: parentId == null ? null : app.encryptId(parentId)
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).folder.id;
}

test('folder authentication handles malformed, unencrypted, direct and inherited password checks with rate limits', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const lockedId = await newFolder(app, 'Locked', rootId);
    const childId = await newFolder(app, 'Child', lockedId);
    const plainId = await newFolder(app, 'Plain', rootId);

    const malformed = await postRaw(app, '/api/folder/auth', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const invalid = await app.json('/api/folder/auth', { folderId: 'not-encrypted', password: 'secret' });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).message, '无效 ID');

    const missing = await app.json('/api/folder/auth', { folderId: app.encryptId(999999), password: 'secret' });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).message, '文件夹不存在');

    const unencrypted = await app.json('/api/folder/auth', { folderId: app.encryptId(plainId), password: 'secret' });
    assert.equal(unencrypted.status, 400);
    assert.equal((await unencrypted.json()).message, '该文件夹未加密');

    const locked = await app.json('/api/folder/lock', { folderId: app.encryptId(lockedId), password: 'secret' });
    assert.equal(locked.status, 200);
    assert.deepEqual(await locked.json(), { success: true });

    const wrongDirect = await app.json('/api/folder/auth', { folderId: app.encryptId(lockedId), password: 'wrong' });
    assert.equal(wrongDirect.status, 403);
    assert.equal((await wrongDirect.json()).message, '密码错误');

    const inherited = await app.json('/api/folder/auth', { folderId: app.encryptId(childId), password: 'secret' });
    assert.equal(inherited.status, 200);
    assert.deepEqual(await inherited.json(), { success: true });
    assert.match(inherited.headers.get('set-cookie') || '', new RegExp(`folder_auth_${lockedId}=`));

    for (let i = 0; i < 7; i++) {
        const wrong = await app.json('/api/folder/auth', { folderId: app.encryptId(childId), password: 'wrong' });
        assert.equal(wrong.status, 403);
    }
    const limited = await app.json('/api/folder/auth', { folderId: app.encryptId(childId), password: 'secret' });
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).message, /尝试次数过多/);
});

test('folder lock rejects invalid changes and supports authenticated rekey and unlock operations', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const folderId = await newFolder(app, 'Locking', app.accounts.tester.rootId);

    const malformed = await postRaw(app, '/api/folder/lock', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const invalid = await app.json('/api/folder/lock', { folderId: 'not-encrypted', password: 'secret' });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).message, '无效的文件夹 ID');

    const missing = await app.json('/api/folder/lock', { folderId: app.encryptId(999999), password: 'secret' });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).message, '文件夹不存在');

    const createLock = await app.json('/api/folder/lock', { folderId: app.encryptId(folderId), password: ' old secret ' });
    assert.equal(createLock.status, 200);

    const missingOld = await app.json('/api/folder/lock', { folderId: app.encryptId(folderId), password: 'new-secret' });
    assert.equal(missingOld.status, 403);
    assert.equal((await missingOld.json()).message, '解除加密或修改密码需要提供原密码');

    const wrongOld = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), oldPassword: 'wrong', password: 'new-secret'
    });
    assert.equal(wrongOld.status, 403);
    assert.equal((await wrongOld.json()).message, '原密码错误');

    const tooLong = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), oldPassword: 'old secret', password: 'x'.repeat(129)
    });
    assert.equal(tooLong.status, 400);
    assert.equal((await tooLong.json()).message, '密码过长');

    const rekey = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), oldPassword: 'old secret', password: ' new secret '
    });
    assert.equal(rekey.status, 200);
    assert.deepEqual(await rekey.json(), { success: true });
    const wrongAfterRekey = await app.json('/api/folder/auth', {
        folderId: app.encryptId(folderId), password: 'new secret '
    });
    assert.equal(wrongAfterRekey.status, 403, 'the new password is trimmed before hashing');
    const newPassword = await app.json('/api/folder/auth', {
        folderId: app.encryptId(folderId), password: 'new secret'
    });
    assert.equal(newPassword.status, 200);

    const unlock = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), oldPassword: 'new secret', password: ''
    });
    assert.equal(unlock.status, 200);
    assert.deepEqual(await unlock.json(), { success: true });
    const unencrypted = await app.json('/api/folder/auth', {
        folderId: app.encryptId(folderId), password: 'new secret'
    });
    assert.equal(unencrypted.status, 400);
});

test('folder lock permission denial remains independent of storage-management permission', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'reader', password: 'password123', isAdmin: false, session: 'reader-session',
        permissions: { ...DEFAULT_USER_PERMISSIONS, write: false, storageManage: false }
    }] });
    t.after(() => app.d1.close());
    const response = await app.json('/api/folder/lock', {
        folderId: app.encryptId(app.accounts.reader.rootId), password: 'secret'
    }, { headers: { Cookie: 'remember_me=reader-session' } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).message, '当前账号没有写入权限');
});
