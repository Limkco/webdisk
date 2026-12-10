import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';

// 第二梯队 ④：收藏 / 标签 / 最近访问 / 批量重命名

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    await app.upload([
        { name: 'a.txt', content: 'a' },
        { name: 'b.txt', content: 'b' },
        { name: 'c.txt', content: 'c' }
    ]);
    const folderRes = await app.json('/api/folder/create', { name: 'docs', parentId: app.encryptedRootId });
    assert.equal(folderRes.status, 200);
    const docsId = app.d1.query(`SELECT id FROM folders WHERE name = 'docs'`)[0].id;
    const idOf = (name) => app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?`, [name])[0].message_id;
    return { app, docsId, idOf };
}

test('收藏：文件与文件夹可收藏/取消，列表只包含未删除且未加密的项目', async (t) => {
    const { app, docsId, idOf } = await setup(t);

    const starFile = await app.json('/api/item/meta', { itemType: 'file', itemId: idOf('a.txt'), starred: true });
    assert.equal(starFile.status, 200);
    const starFolder = await app.json('/api/item/meta', { itemType: 'folder', itemId: docsId, starred: true });
    assert.equal(starFolder.status, 200);

    let starred = await (await app.request('/api/items/starred')).json();
    assert.deepEqual(starred.files.map(f => f.fileName), ['a.txt']);
    assert.equal(starred.folders.length, 1);
    assert.equal(starred.folders[0].name, 'docs');
    assert.ok(starred.folders[0].encrypted_id, '文件夹应带加密 ID 以便跳转');
    assert.equal(starred.files[0].starred, 1);

    // 文件夹内容接口也带 starred 字段，前端无需额外请求
    const contents = await (await app.request(`/api/folder/${app.folderId}`)).json();
    assert.equal(contents.contents.folders[0].starred, 1);
    assert.equal(contents.contents.files.find(f => f.fileName === 'a.txt').starred, 1);
    assert.equal(contents.contents.files.find(f => f.fileName === 'b.txt').starred, 0);

    // 取消收藏
    await app.json('/api/item/meta', { itemType: 'file', itemId: idOf('a.txt'), starred: false });
    starred = await (await app.request('/api/items/starred')).json();
    assert.deepEqual(starred.files, []);

    // 不存在的项目
    const missing = await app.json('/api/item/meta', { itemType: 'file', itemId: 'nope', starred: true });
    assert.equal(missing.status, 404);
});

test('标签：规范化、去重、按标签筛选、标签统计', async (t) => {
    const { app, idOf } = await setup(t);

    const res = await app.json('/api/item/meta', {
        itemType: 'file',
        itemId: idOf('a.txt'),
        tags: [' 工作 ', '重要', '工作', '', 'x'.repeat(40)]
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.tags, ['工作', '重要', 'x'.repeat(24)], '去重、去空白、限制长度');

    await app.json('/api/item/meta', { itemType: 'file', itemId: idOf('b.txt'), tags: '工作,个人' });

    const tags = await (await app.request('/api/tags')).json();
    assert.equal(tags.tags[0].name, '工作', '使用次数最多的标签排在最前');
    assert.equal(tags.tags[0].count, 2);
    assert.deepEqual(
        new Map(tags.tags.map(t => [t.name, t.count])),
        new Map([['工作', 2], ['重要', 1], ['个人', 1], ['x'.repeat(24), 1]])
    );

    const byTag = await (await app.request('/api/items/tag?tag=%E5%B7%A5%E4%BD%9C')).json();
    assert.deepEqual(byTag.files.map(f => f.fileName), ['a.txt', 'b.txt']);

    // 清空标签
    await app.json('/api/item/meta', { itemType: 'file', itemId: idOf('a.txt'), tags: [] });
    const after = await (await app.request('/api/tags')).json();
    assert.equal(after.tags.find(t => t.name === '重要'), undefined);
});

test('加密目录中的项目不能被收藏或打标签，也不会出现在收藏/标签视图中', async (t) => {
    const { app, docsId, idOf } = await setup(t);
    await app.db.run('UPDATE users SET is_admin = 0, permissions = ? WHERE id = ?', [
        JSON.stringify({ ...DEFAULT_USER_PERMISSIONS, storageManage: true, passwordBypass: false }), app.accounts.tester.id
    ]);

    await app.upload([{ name: 'secret.txt', content: 's' }], 'rename', { folderId: docsId });
    const secretId = idOf('secret.txt');
    const lock = await app.json('/api/folder/lock', { folderId: app.encryptId(docsId), password: 'pw' });
    assert.equal(lock.status, 200);

    const star = await app.json('/api/item/meta', { itemType: 'file', itemId: secretId, starred: true });
    assert.equal(star.status, 403);

    // 直接改库模拟“解锁前已收藏”的数据，视图仍应过滤掉
    app.d1.exec(`UPDATE files SET starred = 1, tags = '机密' WHERE message_id = '${secretId}'`);
    const starred = await (await app.request('/api/items/starred')).json();
    assert.deepEqual(starred.files, []);
    const byTag = await (await app.request('/api/items/tag?tag=%E6%9C%BA%E5%AF%86')).json();
    assert.deepEqual(byTag.files, []);
});

test('批量重命名：逐项返回结果，单项失败不影响其他项', async (t) => {
    const { app, docsId, idOf } = await setup(t);

    const res = await app.json('/api/rename/batch', {
        items: [
            { type: 'file', id: idOf('a.txt'), name: 'a2.txt' },
            { type: 'file', id: idOf('b.txt'), name: 'b2.txt' },
            { type: 'file', id: idOf('c.txt'), name: '   ' },
            { type: 'file', id: 'missing', name: 'x.txt' },
            { type: 'folder', id: docsId, name: 'documents' },
            { type: 'file', id: idOf('a.txt'), name: 'b2.txt' }
        ]
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.deepEqual(body.results.map(r => r.success), [true, true, false, false, true, false]);
    assert.match(body.results[2].message, /名称/);
    assert.match(body.results[3].message, /不存在/);
    assert.match(body.results[5].message, /同名/);

    const names = app.d1.query(`SELECT fileName FROM files ORDER BY fileName`).map(r => r.fileName);
    assert.deepEqual(names, ['a2.txt', 'b2.txt', 'c.txt'], '重名项被拒绝，不会出现两个 b2.txt');
    assert.equal(app.d1.query(`SELECT name FROM folders WHERE id = ?`, [docsId])[0].name, 'documents');

    // 非法名称中的路径分隔符会被替换，而不是原样写入
    const sanitized = await app.json('/api/rename/batch', { items: [{ type: 'file', id: idOf('c.txt'), name: '../evil.txt' }] });
    const sanitizedBody = await sanitized.json();
    assert.equal(sanitizedBody.results[0].success, true);
    assert.equal(sanitizedBody.results[0].name, '.._evil.txt');

    const empty = await app.json('/api/rename/batch', { items: [] });
    assert.equal(empty.status, 400);
});

test('最近访问：预览/下载后进入“最近”列表，按时间倒序', async (t) => {
    const { app, idOf } = await setup(t);

    await app.request(`/api/file/preview/${idOf('a.txt')}`);
    await app.settle();
    await app.request(`/api/file/preview/${idOf('c.txt')}`);
    await app.settle();

    const recent = await (await app.request('/api/items/recent')).json();
    assert.deepEqual(recent.files.map(f => f.fileName), ['c.txt', 'a.txt']);
    assert.ok(recent.files[0].last_opened_at >= recent.files[1].last_opened_at);
});
