import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 回归：此前只有“预览”按钮会写入 last_opened_at，
// 双击下载、直链下载、在线编辑器打开都不会出现在“最近”里。

async function setup(t, storageMode = 'webdav', extra = {}) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    // 记录类开关默认关闭，这里显式打开才能断言用量写入
    const config = storageMode === 'webdav'
        ? { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint }, metricsEnabled: true, ...extra }
        : { storageMode, metricsEnabled: true, ...extra };
    const app = await createTestApp({ config });
    t.after(() => app.d1.close());
    await app.upload([
        { name: 'a.txt', content: 'aaa' },
        { name: 'b.txt', content: 'bbb' },
        { name: 'c.txt', content: 'ccc' }
    ]);
    const idOf = (name) => app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?', [name]
    )[0].message_id;
    const recentNames = async () => (await (await app.request('/api/items/recent')).json()).files.map(f => f.fileName);
    const openedAt = (name) => app.d1.query('SELECT last_opened_at FROM files WHERE fileName = ?', [name])[0].last_opened_at;
    return { app, webdav, idOf, recentNames, openedAt };
}

test('下载（代理路由）也会记录最近访问 —— 双击文件走的就是这个入口', async (t) => {
    const { app, idOf, recentNames, openedAt } = await setup(t);

    const res = await app.request(`/download/proxy/${idOf('a.txt')}`);
    assert.equal(res.status, 200);
    await app.settle();

    assert.ok(openedAt('a.txt'), '下载后应写入 last_opened_at');
    assert.deepEqual(await recentNames(), ['a.txt']);
});

test('在线编辑器加载（同样走 /download/proxy）也会记录最近访问', async (t) => {
    const { app, idOf, recentNames } = await setup(t);

    // editor.js 用 responseType:'text' 拉 /download/proxy
    await app.request(`/download/proxy/${idOf('c.txt')}`);
    await app.settle();
    assert.deepEqual(await recentNames(), ['c.txt']);
});

test('直链（S3 预签名）生成即记录最近访问，并保留下载用量', async (t) => {
    const { app, recentNames, openedAt } = await setup(t, 's3', {
        s3: { endpoint: 'https://s3.example.com', bucketName: 'bucket', accessKeyId: 'ak', secretAccessKey: 'sk', region: 'auto' }
    });

    // 测试环境不能真的上传到 S3：直接登记一条 S3 存储的记录（file_id 已存在即可）
    const messageId = 's3-file-1';
    app.d1.exec(`INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, is_deleted)
                 VALUES ('${messageId}', 'direct.txt', 'text/plain', '1/1/direct.txt', ${Date.now()}, 42, 1, 1, 's3', 0)`);

    const res = await app.request(`/api/file/presign/${messageId}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.supported, true);
    assert.match(body.url, /X-Amz-Signature/);
    await app.settle();

    assert.ok(openedAt('direct.txt'), '生成直链后应记录最近访问（浏览器随后直连 S3，不再经过 Worker）');

    // 直链用量按 60 秒去重，但“最近访问”必须每次都刷新：用户点了下载就该排到最前
    const before = openedAt('direct.txt');
    await new Promise(r => setTimeout(r, 5));
    await app.request(`/api/file/presign/${messageId}`);
    await app.settle();
    assert.ok(openedAt('direct.txt') > before, '重复点击下载也应刷新最近访问时间');
    assert.equal(app.d1.query("SELECT COALESCE(SUM(count), 0) AS n FROM metrics_daily WHERE metric = 'download'")[0].n,
        1, '用量仍按 60 秒去重');
    assert.deepEqual(await recentNames(), ['direct.txt']);
    const usage = app.d1.query("SELECT COALESCE(SUM(count), 0) AS n FROM metrics_daily WHERE metric = 'download'")[0].n;
    assert.equal(usage, 1, '直链仍应计入下载用量');
});

test('Range 分段读取不算一次新的访问，但 bytes=0- 算', async (t) => {
    const { app, idOf, openedAt } = await setup(t);

    const partial = await app.request(`/api/file/preview/${idOf('a.txt')}`, { headers: { Range: 'bytes=0-1' } });
    assert.equal(partial.status, 206);
    await app.settle();
    assert.equal(openedAt('a.txt'), null, '拖动进度条的分段请求不应产生记录');

    const tail = await app.request(`/download/proxy/${idOf('b.txt')}`, { headers: { Range: 'bytes=1-' } });
    assert.equal(tail.status, 206);
    await app.settle();
    assert.equal(openedAt('b.txt'), null);

    const whole = await app.request(`/api/file/preview/${idOf('a.txt')}`, { headers: { Range: 'bytes=0-' } });
    assert.equal(whole.status, 206);
    await app.settle();
    assert.ok(openedAt('a.txt'), 'bytes=0- 等同于完整读取');
});

test('最近访问按时间倒序；再点一次就排到最前（不会被去重吞掉）', async (t) => {
    const { app, idOf, recentNames, openedAt } = await setup(t);

    await app.request(`/api/file/preview/${idOf('a.txt')}`);
    await app.settle();
    await app.request(`/api/file/preview/${idOf('b.txt')}`);
    await app.settle();
    assert.deepEqual(await recentNames(), ['b.txt', 'a.txt']);

    const before = openedAt('b.txt');
    await new Promise(r => setTimeout(r, 5));
    await app.request(`/download/proxy/${idOf('a.txt')}`);
    await app.settle();
    assert.deepEqual(await recentNames(), ['a.txt', 'b.txt'], '再次下载应排到最前');
    assert.equal(openedAt('b.txt'), before, '未访问的文件时间戳不变');
});

test('markFileOpened：只更新自己的记录', async (t) => {
    const { app, idOf, openedAt } = await setup(t);
    const data = await import('../src/data.js');
    const id = idOf('a.txt');

    const own = await data.markFileOpened(app.db, id, 1);
    assert.equal(own.updated, true);
    const stamp = openedAt('a.txt');
    assert.ok(stamp);

    const other = await data.markFileOpened(app.db, id, 999);
    assert.equal(other.updated, false, '不能更新别人的文件');
    assert.equal(openedAt('a.txt'), stamp);
});

test('存储读取失败（500）不算一次访问', async (t) => {
    const { app, idOf, openedAt } = await setup(t);

    // 让 WebDAV 后端拒绝该对象的 GET（模拟对象丢失）
    const id = idOf('a.txt');
    const row = app.d1.query('SELECT file_id FROM files WHERE message_id = ?', [id])[0];
    app.d1.exec(`UPDATE files SET file_id = 'missing/object' WHERE message_id = '${id}'`);
    const res = await app.request(`/download/proxy/${id}`);
    assert.equal(res.status, 500);
    await app.settle();
    assert.equal(openedAt('a.txt'), null, '失败的下载不应出现在“最近”里');
    assert.ok(row.file_id, '前置数据正常');
});
