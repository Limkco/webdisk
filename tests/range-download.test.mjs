import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 第一梯队 ①：下载支持 Range / 206 + ETag（断点续传、音视频拖动进度、PDF 分页加载）

const uploadOne = async (app, name, content, type = 'text/plain') => {
    const res = await app.upload([{ name, content, type }]);
    assert.equal(res.status, 200);
    const rows = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?`, [name]);
    return rows[0].message_id;
};

test('Range 请求返回 206 + Content-Range，完整下载带 Accept-Ranges / ETag', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    const id = await uploadOne(app, 'hello.txt', 'hello world');

    const full = await app.request(`/download/proxy/${id}`);
    assert.equal(full.status, 200);
    assert.equal(await full.text(), 'hello world');
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    const etag = full.headers.get('etag');
    assert.ok(etag, '应返回 ETag');
    assert.match(full.headers.get('content-disposition') || '', /hello\.txt/);

    const head = await app.request(`/download/proxy/${id}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '11');
    assert.equal(await head.text(), '');

    const first = await app.request(`/download/proxy/${id}`, { headers: { Range: 'bytes=0-4' } });
    assert.equal(first.status, 206);
    assert.equal(await first.text(), 'hello');
    assert.equal(first.headers.get('content-range'), 'bytes 0-4/11');
    assert.equal(first.headers.get('content-length'), '5');

    const tail = await app.request(`/download/proxy/${id}`, { headers: { Range: 'bytes=6-' } });
    assert.equal(tail.status, 206);
    assert.equal(await tail.text(), 'world');
    assert.equal(tail.headers.get('content-range'), 'bytes 6-10/11');

    const suffix = await app.request(`/download/proxy/${id}`, { headers: { Range: 'bytes=-5' } });
    assert.equal(suffix.status, 206);
    assert.equal(await suffix.text(), 'world');

    const invalid = await app.request(`/download/proxy/${id}`, { headers: { Range: 'bytes=100-200' } });
    assert.equal(invalid.status, 416);

    // ETag 命中时返回 304
    const cached = await app.request(`/download/proxy/${id}`, { headers: { 'If-None-Match': etag } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');

    // 确实把 Range 透传给了存储后端
    assert.ok(webdav.requests.some(r => r.method === 'GET' && r.headers.range === 'bytes=0-4'));
});

test('在线预览路由：inline 响应 + Range + 记录最近访问', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    const id = await uploadOne(app, 'movie.mp4', '0123456789', 'video/mp4');

    const preview = await app.request(`/api/file/preview/${id}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-disposition'), 'inline');
    assert.equal(preview.headers.get('content-type'), 'video/mp4');
    assert.equal(await preview.text(), '0123456789');

    const seek = await app.request(`/api/file/preview/${id}`, { headers: { Range: 'bytes=4-6' } });
    assert.equal(seek.status, 206);
    assert.equal(await seek.text(), '456');

    await app.settle();
    const recent = await (await app.request('/api/items/recent')).json();
    assert.equal(recent.files.length, 1);
    assert.equal(recent.files[0].message_id, id);

    // 同源嵌入：预览响应允许被自身页面 iframe 引用（PDF 预览），其余页面仍然禁止
    assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(preview.headers.get('content-security-policy') || '', /frame-ancestors 'self'/);
    const page = await app.request('/login');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
});

test('非 S3 后端不支持直链下载时返回 supported:false，前端可回退到代理下载', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    const id = await uploadOne(app, 'a.txt', 'abc');
    const res = await app.request(`/api/file/presign/${id}`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.supported, false);
});

test('缩略图：优先返回独立缩略图对象，没有时回退到原图', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    const res = await app.upload([{ name: 'pic.png', content: 'ORIGINAL', type: 'image/png', thumb: 'THUMB' }]);
    assert.equal(res.status, 200);
    const row = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id, thumb_file_id, file_id FROM files WHERE fileName = 'pic.png'`)[0];
    assert.ok(row.thumb_file_id, '客户端生成的缩略图应入库');

    const thumb = await app.request(`/api/thumbnail/${row.message_id}`);
    assert.equal(thumb.status, 200);
    assert.equal(await thumb.text(), 'THUMB');
    assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
    assert.equal(webdav.objects.size, 2);

    // 没有缩略图时回退到原图
    const plain = await uploadOne(app, 'plain.png', 'ORIGINAL2', 'image/png');
    const fallback = await app.request(`/api/thumbnail/${plain}`);
    assert.equal(fallback.status, 200);
    assert.equal(await fallback.text(), 'ORIGINAL2');
});
