import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccountPassword } from '../src/passwords.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function postRaw(app, path, body) {
    return app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

test('file-exists checks cover invalid JSON, invalid/missing/locked folders, and active-name lookups', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } },
        users: [{
            username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
        }]
    });
    t.after(() => app.d1.close());

    const malformed = await postRaw(app, '/api/file/check', '{');
    assert.equal(malformed.status, 200);
    const malformedBody = await malformed.json();
    assert.equal(malformedBody.exists, false);
    assert.ok(malformedBody.error);

    const invalid = await app.json('/api/file/check', { folderId: 'not-encrypted', fileName: 'anything.txt' });
    assert.equal(invalid.status, 200);
    assert.deepEqual(await invalid.json(), { exists: false });

    const missing = await app.json('/api/file/check', {
        folderId: app.encryptId(999999), fileName: 'anything.txt'
    });
    assert.deepEqual(await missing.json(), { exists: false, message: '文件夹不存在' });

    const rootId = app.accounts.tester.rootId;
    const unlocked = await app.json('/api/file/check', {
        folderId: app.encryptId(rootId), fileName: 'missing.txt'
    });
    assert.deepEqual(await unlocked.json(), { exists: false });

    const uploaded = await app.upload([{ name: 'present.txt', content: 'present' }]);
    assert.equal(uploaded.status, 200);
    const present = await app.json('/api/file/check', {
        folderId: app.encryptId(rootId), fileName: 'present.txt'
    });
    assert.deepEqual(await present.json(), { exists: true });

    const folderResponse = await app.json('/api/folder/create', {
        name: 'Locked', parentId: app.encryptId(rootId)
    });
    const folderBody = await folderResponse.json();
    assert.equal(folderBody.success, true);
    const folderId = folderBody.folder.id;
    const lock = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), password: 'folder-secret'
    });
    assert.equal(lock.status, 200);
    assert.equal((await lock.json()).success, true);

    const locked = await app.json('/api/file/check', {
        folderId: app.encryptId(folderId), fileName: 'anything.txt'
    });
    assert.equal(locked.status, 403);
    assert.deepEqual(await locked.json(), {
        success: false, error: 'LOCKED', message: '文件夹已加密'
    });
});

test('regular users can use blank, short, and unlimited-length passwords while password changes preserve only the current session', async t => {
    const app = await createTestApp({ users: [
        { username: 'tester', password: 'password123', isAdmin: false, session: 'test-token' }
    ] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    await app.db.run(
        `INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, 'other-session', Date.now() + 3600_000, Date.now(), 'node-test', '127.0.0.2']
    );

    const malformed = await postRaw(app, '/api/user/change-password', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const missing = await app.json('/api/user/change-password', { newPassword: 'new-password' });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).message, '参数不完整');

    const shortPassword = await app.json('/api/user/change-password', {
        oldPassword: 'password123', newPassword: 'short'
    });
    assert.equal(shortPassword.status, 200, '普通用户可以设置少于 6 位的密码');

    const wrongOld = await app.json('/api/user/change-password', {
        oldPassword: 'wrong-password', newPassword: 'new-password'
    });
    assert.equal(wrongOld.status, 403);
    assert.equal((await wrongOld.json()).message, '旧密码错误');

    const changedToBlank = await app.json('/api/user/change-password', {
        oldPassword: 'short', newPassword: ''
    });
    assert.equal(changedToBlank.status, 200, '普通用户可以将密码改为空');
    const blankAccount = await app.db.get('SELECT password FROM users WHERE id = ?', [userId]);
    assert.equal(await verifyAccountPassword('', blankAccount.password), true);

    const longPassword = 'x'.repeat(300);
    const changed = await app.json('/api/user/change-password', {
        oldPassword: '', newPassword: longPassword
    });
    assert.equal(changed.status, 200, '普通用户密码不设最大长度');
    assert.deepEqual(await changed.json(), { success: true });

    const tokens = await app.db.all('SELECT token FROM auth_tokens WHERE user_id = ? ORDER BY token', [userId]);
    assert.deepEqual(tokens.map(row => row.token), ['test-token']);
    const account = await app.db.get('SELECT password FROM users WHERE id = ?', [userId]);
    assert.equal(await verifyAccountPassword(longPassword, account.password), true);
    assert.equal(await verifyAccountPassword(`${longPassword}different`, account.password), false,
        '长密码后缀也必须参与校验，而不是被 bcrypt 截断');
});

test('trash conflict preview ignores live/invalid selections and reports deleted collisions', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } },
        users: [{
            username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
        }]
    });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const now = Date.now();

    const trashedFileId = 'trash-preview-file';
    const liveFileId = 'trash-preview-live-file';
    for (const [messageId, fileName, isDeleted] of [
        [trashedFileId, 'restore-collision.txt', 1],
        [liveFileId, 'live-selection.txt', 0]
    ]) {
        await app.db.run(
            `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id,
                                storage_type, is_deleted, deleted_at)
             VALUES (?, ?, 'text/plain', ?, ?, 1, ?, ?, 'webdav', ?, ?)`,
            [messageId, fileName, `${messageId}.key`, now, rootId, userId, isDeleted, isDeleted ? now : null]
        );
    }
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, is_deleted)
         VALUES ('restore-collision-live', 'restore-collision.txt', 'text/plain', 'live.key', ?, 1, ?, ?, 'webdav', 0)`,
        [now, rootId, userId]
    );

    const trashedFolderInsert = await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, is_deleted, deleted_at) VALUES ('restore-folder', ?, ?, 1, ?)`,
        [rootId, userId, now]
    );
    const trashedFolderId = trashedFolderInsert.meta.last_row_id;
    const response = await app.json('/api/trash/check', {
        files: [trashedFileId, liveFileId, 'missing-file'],
        folders: [trashedFolderId, rootId, 'not-a-number', 999999]
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).conflicts, ['restore-collision.txt']);

    const malformed = await postRaw(app, '/api/trash/check', '{');
    assert.equal(malformed.status, 200);
    assert.deepEqual((await malformed.json()).conflicts, []);
});

test('regenerating 2FA recovery codes requires the password and replaces the stored hashes', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;

    const wrongPassword = await app.json('/api/2fa/backup-codes', { password: 'wrong' });
    assert.equal(wrongPassword.status, 403);
    assert.equal((await wrongPassword.json()).message, '密码错误');

    await app.db.run('UPDATE users SET totp_enabled = 0 WHERE id = ?', [userId]);
    const disabled = await app.json('/api/2fa/backup-codes', { password: 'password123' });
    assert.equal(disabled.status, 400);
    assert.equal((await disabled.json()).message, '两步验证未开启');

    await app.db.run('UPDATE users SET totp_enabled = 1, totp_secret = ? WHERE id = ?', ['JBSWY3DPEHPK3PXP', userId]);
    const regenerated = await app.json('/api/2fa/backup-codes', { password: 'password123' });
    assert.equal(regenerated.status, 200);
    const body = await regenerated.json();
    assert.equal(body.success, true);
    assert.equal(body.backupCodes.length, 8);
    assert.equal(new Set(body.backupCodes).size, 8);

    const row = await app.db.get('SELECT totp_backup_codes FROM users WHERE id = ?', [userId]);
    const hashes = JSON.parse(row.totp_backup_codes);
    assert.equal(hashes.length, 8);
    assert.ok(body.backupCodes.every(code => !hashes.includes(code)));
    const status = await app.request('/api/2fa/status');
    assert.deepEqual(await status.json(), { enabled: true, backupCodesLeft: 8 });
});

test('trash restore safely ignores malformed requests and selections that are not deleted', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, is_deleted)
         VALUES ('still-live', 'still-live.txt', 'text/plain', 'live.key', ?, 1, ?, ?, 'webdav', 0)`,
        [Date.now(), rootId, userId]
    );

    const malformed = await postRaw(app, '/api/trash/restore', '{');
    assert.equal(malformed.status, 200);
    assert.deepEqual(await malformed.json(), { success: true });

    const active = await app.json('/api/trash/restore', {
        files: ['still-live', 'missing'], folders: [rootId, 999999, 'invalid'], conflictMode: 'overwrite'
    });
    assert.equal(active.status, 200);
    assert.deepEqual(await active.json(), { success: true });
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['still-live'])).is_deleted, 0);
});
