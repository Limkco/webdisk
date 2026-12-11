import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile } from '../src/data.js';
import { createTestApp } from './helpers/test-app.mjs';

const raw = (app, body) => app.request('/api/item/meta', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

test('item metadata route validates JSON, item type, IDs, ownership, and fields before updating', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const malformed = await raw(app, '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '类型错误');

    const invalidType = await app.json('/api/item/meta', { itemType: 'other', itemId: 'file' });
    assert.equal(invalidType.status, 400);
    assert.equal((await invalidType.json()).message, '类型错误');
    const invalidFolderId = await app.json('/api/item/meta', { itemType: 'folder', itemId: 'bad', starred: true });
    assert.equal(invalidFolderId.status, 400);
    assert.equal((await invalidFolderId.json()).message, '无效的文件夹 ID');
    const missingFolder = await app.json('/api/item/meta', { itemType: 'folder', itemId: 999999, starred: true });
    assert.equal(missingFolder.status, 404);
    assert.equal((await missingFolder.json()).message, '文件夹不存在或无权访问');
    const folderTagsOnly = await app.json('/api/item/meta', { itemType: 'folder', itemId: rootId, tags: ['ignored'] });
    assert.equal(folderTagsOnly.status, 400);
    assert.equal((await folderTagsOnly.json()).message, '没有需要更新的字段');
    const missingFile = await app.json('/api/item/meta', { itemType: 'file', itemId: 'missing', starred: true });
    assert.equal(missingFile.status, 404);
    assert.equal((await missingFile.json()).message, '文件不存在或无权访问');

    await addFile(app.db, {
        message_id: 'metadata-route-file', fileName: 'metadata.txt', mimetype: 'text/plain',
        file_id: 'metadata-object', size: 1, date: Date.now()
    }, rootId, app.accounts.tester.id, 'webdav');

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    console.error = () => {};
    app.env.DB.prepare = sql => {
        if (/UPDATE files SET starred = \?/i.test(String(sql))) throw new Error('metadata update failed');
        return originalPrepare(sql);
    };
    try {
        const failure = await app.json('/api/item/meta', {
            itemType: 'file', itemId: 'metadata-route-file', starred: true
        });
        assert.equal(failure.status, 400);
        assert.equal((await failure.json()).message, '数据库操作失败: metadata update failed');
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
});
