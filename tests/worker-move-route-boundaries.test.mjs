import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp } from './helpers/test-app.mjs';

const raw = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

async function addEmptyFile(app, messageId, fileName, folderId) {
    await addFile(app.db, {
        message_id: messageId, fileName, mimetype: 'text/plain', file_id: '', size: 0, date: Date.now()
    }, folderId, app.accounts.tester.id, null);
}

test('move route validates inputs, destination/source locks, overwrite permission, and local moves', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true, delete: false }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const targetId = (await createFolder(app.db, 'Move target', rootId, userId)).id;
    await addEmptyFile(app, 'move-route-file', 'move-me.txt', rootId);

    const malformed = await raw(app, '/api/move', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const invalidTarget = await app.json('/api/move', { files: [], folders: [], targetFolderId: 'bad' });
    assert.equal(invalidTarget.status, 400);
    assert.equal((await invalidTarget.json()).message, '无效的目标目录');

    const missingTarget = await app.json('/api/move', {
        files: [], folders: [], targetFolderId: app.encryptId(999999)
    });
    assert.equal(missingTarget.status, 404);
    assert.equal((await missingTarget.json()).message, '目标目录不存在');

    const overwriteDenied = await app.json('/api/move', {
        files: [], folders: [], targetFolderId: app.encryptId(targetId), conflictMode: 'overwrite'
    });
    assert.equal(overwriteDenied.status, 403);
    assert.equal((await overwriteDenied.json()).message, '当前账号没有删除权限');

    const lockedTarget = (await createFolder(app.db, 'Locked target', rootId, userId)).id;
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', lockedTarget]);
    const toLocked = await app.json('/api/move', {
        files: ['move-route-file'], folders: [], targetFolderId: app.encryptId(lockedTarget)
    });
    assert.equal(toLocked.status, 403);
    assert.equal((await toLocked.json()).message, '目标目录已加密，禁止移动到此处');

    const lockedSource = (await createFolder(app.db, 'Locked source', rootId, userId)).id;
    await addEmptyFile(app, 'locked-source-file', 'locked-source.txt', lockedSource);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', lockedSource]);
    const fromLocked = await app.json('/api/move', {
        files: ['locked-source-file'], folders: [], targetFolderId: app.encryptId(targetId)
    });
    assert.equal(fromLocked.status, 403);
    assert.match((await fromLocked.json()).message, /禁止移动/);

    const missingSourceFolder = await app.json('/api/move', {
        files: [], folders: [999999], targetFolderId: app.encryptId(targetId)
    });
    assert.equal(missingSourceFolder.status, 404);
    assert.equal((await missingSourceFolder.json()).message, '源文件夹不存在');

    const lockedFolder = await app.json('/api/move', {
        files: [], folders: [lockedSource], targetFolderId: app.encryptId(targetId)
    });
    assert.equal(lockedFolder.status, 403);
    assert.equal((await lockedFolder.json()).message, '源文件夹已加密，禁止移动');

    const parent = (await createFolder(app.db, 'Parent with locked child', rootId, userId)).id;
    const child = (await createFolder(app.db, 'Locked child', parent, userId)).id;
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', child]);
    const lockedDescendant = await app.json('/api/move', {
        files: [], folders: [parent], targetFolderId: app.encryptId(targetId)
    });
    assert.equal(lockedDescendant.status, 403);
    assert.equal((await lockedDescendant.json()).message, '源文件夹中包含受密码保护的内容，禁止移动');

    const moved = await app.json('/api/move', {
        files: ['move-route-file'], folders: [], targetFolderId: app.encryptId(targetId)
    });
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.deepEqual(await moved.json(), { success: true });
    assert.equal((await app.db.get('SELECT folder_id FROM files WHERE message_id = ?', ['move-route-file'])).folder_id, targetId);
});
