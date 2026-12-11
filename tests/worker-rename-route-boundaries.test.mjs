import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp } from './helpers/test-app.mjs';

const raw = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

test('rename routes cover malformed inputs, ownership checks, locked items, and per-item batch errors', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const fileId = 'rename-route-file';
    await addFile(app.db, {
        message_id: fileId, fileName: 'rename.txt', mimetype: 'text/plain',
        file_id: '', size: 0, date: Date.now()
    }, rootId, userId, null);
    const folder = await createFolder(app.db, 'rename-folder', rootId, userId);

    const malformed = await raw(app, '/api/rename', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const badType = await app.json('/api/rename', { type: 'other', id: fileId, name: 'new.txt' });
    assert.equal(badType.status, 400);
    assert.equal((await badType.json()).message, '类型错误');
    const emptyName = await app.json('/api/rename', { type: 'file', id: fileId, name: '   ' });
    assert.equal(emptyName.status, 400);
    assert.equal((await emptyName.json()).message, '名称不能为空');
    const invalidFolderId = await app.json('/api/rename', { type: 'folder', id: 'bad', name: 'new-folder' });
    assert.equal(invalidFolderId.status, 400);
    assert.equal((await invalidFolderId.json()).message, '无效的文件夹 ID');
    const missingFolder = await app.json('/api/rename', { type: 'folder', id: 999999, name: 'new-folder' });
    assert.equal(missingFolder.status, 400);
    assert.equal((await missingFolder.json()).message, '文件夹不存在或无权操作');
    const missingFile = await app.json('/api/rename', { type: 'file', id: 'missing', name: 'new.txt' });
    assert.equal(missingFile.status, 400);
    assert.equal((await missingFile.json()).message, '文件不存在或无权操作');

    const successful = await app.json('/api/rename', { type: 'file', id: fileId, name: 'renamed.txt' });
    assert.equal(successful.status, 200);
    assert.deepEqual(await successful.json(), { success: true, name: 'renamed.txt' });

    const locked = await createFolder(app.db, 'locked-rename', rootId, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash-placeholder', locked.id]);
    const lockedRename = await app.json('/api/rename', { type: 'folder', id: locked.id, name: 'renamed-locked' });
    assert.equal(lockedRename.status, 403);
    assert.match((await lockedRename.json()).message, /加密目录/);

    const badBatch = await raw(app, '/api/rename/batch', '{');
    assert.equal(badBatch.status, 400);
    const tooMany = await app.json('/api/rename/batch', {
        items: Array.from({ length: 501 }, (_, index) => ({ type: 'file', id: `missing-${index}`, name: `name-${index}` }))
    });
    assert.equal(tooMany.status, 400);
    assert.match((await tooMany.json()).message, /1-500/);

    const batch = await app.json('/api/rename/batch', { items: [
        { type: 'file', id: fileId, name: 'batch-renamed.txt' },
        { type: 'folder', id: folder.id, name: 'renamed-folder' },
        { type: 'folder', id: 'bad', name: 'invalid-folder' },
        { type: 'file', id: 'missing', name: 'missing.txt' },
        { type: 'folder', id: locked.id, name: 'still-locked' }
    ] });
    assert.equal(batch.status, 200);
    const results = (await batch.json()).results;
    assert.deepEqual(results.map(result => result.success), [true, true, false, false, false]);
    assert.match(results[2].message, /无效的文件夹 ID/);
    assert.match(results[3].message, /不存在/);
    assert.match(results[4].message, /加密/);
});
