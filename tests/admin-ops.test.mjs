import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';

// 第一梯队 ⑤⑥ + 第二梯队 ①⑥：
// 存储后端连接测试、按文件路由存储、R2 后端、预签名直传/直链、存储对账、审计日志、用量统计

// ---------------------------------------------------------------------------
// 内存 R2 绑定替身
// ---------------------------------------------------------------------------
function createR2Stub() {
    const objects = new Map();
    return {
        objects,
        async put(key, value, options = {}) {
            const buffer = Buffer.from(await new Response(value).arrayBuffer());
            objects.set(key, { body: buffer, contentType: options.httpMetadata?.contentType, uploaded: new Date() });
            return { key, size: buffer.length };
        },
        async get(key, options = {}) {
            const object = objects.get(key);
            if (!object) return null;
            let body = object.body;
            let range = null;
            const header = options.range && typeof options.range.get === 'function' ? options.range.get('range') : null;
            const match = header && /^bytes=(\d*)-(\d*)$/.exec(header);
            if (match) {
                const start = match[1] === '' ? Math.max(0, object.body.length - Number(match[2])) : Number(match[1]);
                const end = match[1] !== '' && match[2] !== '' ? Math.min(Number(match[2]), object.body.length - 1) : object.body.length - 1;
                body = object.body.subarray(start, end + 1);
                range = { offset: start, length: body.length };
            }
            return {
                key,
                size: object.body.length,
                body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
                httpEtag: `"${key}-${object.body.length}"`,
                uploaded: object.uploaded,
                httpMetadata: { contentType: object.contentType },
                range
            };
        },
        async head(key) {
            const object = objects.get(key);
            return object
                ? { key, size: object.body.length, uploaded: object.uploaded, httpMetadata: { contentType: object.contentType } }
                : null;
        },
        async delete(keys) {
            for (const key of [].concat(keys)) objects.delete(key);
        },
        async list({ prefix = '', limit = 1000 } = {}) {
            const list = [...objects.entries()]
                .filter(([key]) => key.startsWith(prefix))
                .slice(0, limit)
                .map(([key, object]) => ({ key, size: object.body.length, uploaded: object.uploaded }));
            return { objects: list, truncated: false };
        }
    };
}

test('存储后端连接测试：WebDAV 可用 / 不可用', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: '', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());

    const ok = await app.json('/api/admin/storage-test', { mode: 'webdav' });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.success, true);
    assert.match(okBody.message, /WebDAV/);
    assert.equal(typeof okBody.latencyMs, 'number');

    const bad = await app.json('/api/admin/storage-test', { mode: 'webdav', webdav: { endpoint: 'http://127.0.0.1:1/' } });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).success, false);

    const unknown = await app.json('/api/admin/storage-test', { mode: 'ftp' });
    assert.equal(unknown.status, 400);

    // 非管理员不可调用
    const app2 = await createTestApp({
        config: { storageMode: '', webdav: { endpoint: webdav.endpoint } },
        users: [{ username: 'plain', password: 'password123', session: 'plain-token', permissions: DEFAULT_USER_PERMISSIONS }]
    });
    t.after(() => app2.d1.close());
    const forbidden = await app2.json('/api/admin/storage-test', { mode: 'webdav' }, { headers: { Cookie: 'remember_me=plain-token' } });
    assert.equal(forbidden.status, 403);
});

test('切换存储模式：校验支持列表与 R2 绑定；旧文件仍按原后端读取', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const r2 = createR2Stub();
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } },
        env: { R2: r2 }
    });
    t.after(() => app.d1.close());

    await app.upload([{ name: 'old.txt', content: 'from-webdav' }]);
    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files`)[0].message_id;

    const mode = await (await app.request('/api/admin/storage-mode')).json();
    assert.equal(mode.mode, 'webdav');
    assert.deepEqual(mode.available, ['s3', 'webdav', 'telegram', 'r2']);
    assert.equal(mode.r2Bound, true);
    assert.equal(mode.presignSupported, false);

    const bogus = await app.json('/api/admin/storage-mode', { mode: 'ftp' });
    assert.equal(bogus.status, 400);
    const localOnWorker = await app.json('/api/admin/storage-mode', { mode: 'local' });
    assert.equal(localOnWorker.status, 400);
    assert.match((await localOnWorker.json()).message, /普通 Node.js 自托管/);

    const switched = await app.json('/api/admin/storage-mode', { mode: 'r2' });
    assert.equal(switched.status, 200);
    assert.equal((await app.kv.get('config', { type: 'json' })).storageMode, 'r2');

    // 旧文件仍从 WebDAV 读取，新文件写入 R2
    const oldDownload = await app.request(`/download/proxy/${id}`);
    assert.equal(await oldDownload.text(), 'from-webdav');

    await app.upload([{ name: 'new.txt', content: 'from-r2' }]);
    assert.equal(r2.objects.size, 1);
    const rows = app.d1.query(`SELECT fileName, storage_type FROM files`);
    assert.deepEqual(
        Object.fromEntries(rows.map(r => [r.fileName, r.storage_type])),
        { 'old.txt': 'webdav', 'new.txt': 'r2' }
    );

    const newId = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'new.txt'`)[0].message_id;
    const newDownload = await app.request(`/download/proxy/${newId}`);
    assert.equal(await newDownload.text(), 'from-r2');
    const ranged = await app.request(`/download/proxy/${newId}`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), 'from');

    // 未绑定 R2 时拒绝切换
    const app2 = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app2.d1.close());
    const noBinding = await app2.json('/api/admin/storage-mode', { mode: 'r2' });
    assert.equal(noBinding.status, 400);
    assert.match((await noBinding.json()).message, /R2/);
});

test('R2 后端：上传 / Range 下载 / 缩略图 / 对账', async (t) => {
    const r2 = createR2Stub();
    const app = await createTestApp({ config: { storageMode: 'r2' }, env: { R2: r2 } });
    t.after(() => app.d1.close());

    await app.upload([{ name: 'movie.mp4', content: '0123456789', type: 'video/mp4' }]);
    const row = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files`)[0];
    assert.equal(row.file_id.split('/')[0], String(app.accounts.tester.id));

    const full = await app.request(`/download/proxy/${row.message_id}`);
    assert.equal(await full.text(), '0123456789');
    const ranged = await app.request(`/download/proxy/${row.message_id}`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), '2345');
    assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/10');

    // 对账：对象被删除 → missing；多余对象 → orphan
    r2.objects.set(`${app.accounts.tester.id}/1/orphan.bin`, { body: Buffer.from('x'), contentType: null, uploaded: new Date() });
    const before = await (await app.json('/api/admin/reconcile', {})).json();
    assert.equal(before.report.checked, 1);
    assert.deepEqual(before.report.missing, []);
    assert.deepEqual(before.report.orphans.map(o => o.fileId), [`${app.accounts.tester.id}/1/orphan.bin`]);

    r2.objects.delete(row.file_id);
    const after = await (await app.json('/api/admin/reconcile', { deleteOrphans: true })).json();
    assert.deepEqual(after.report.missing.map(m => m.fileName), ['movie.mp4']);
    assert.equal(after.removedOrphans, 0, 'scanning must not delete objects even if a legacy deleteOrphans flag is sent');
    assert.equal(r2.objects.has(`${app.accounts.tester.id}/1/orphan.bin`), true);

    const cleanup = await app.json('/api/admin/reconcile/action', {
        storageId: 'r2', action: 'deleteOrphans', orphans: before.report.orphans.map(orphan => orphan.fileId)
    });
    assert.equal(cleanup.status, 200, await cleanup.clone().text());
    assert.equal((await cleanup.json()).removedOrphans, 1);
    assert.equal(r2.objects.has(`${app.accounts.tester.id}/1/orphan.bin`), false);
});

test('预签名直传 / 直链下载（S3 兼容后端）', async (t) => {
    const s3 = await startFakeS3();
    t.after(() => s3.server.close());
    const app = await createTestApp({
        config: {
            storageMode: 's3',
            s3: { endpoint: s3.endpoint, bucketName: 'test-bucket', accessKeyId: 'AKID', secretAccessKey: 'SECRET', region: 'us-east-1' }
        }
    });
    t.after(() => app.d1.close());

    const presign = await app.json('/api/upload/presign', {
        folderId: app.encryptedRootId,
        fileName: 'big.bin',
        size: 11,
        contentType: 'application/octet-stream'
    });
    assert.equal(presign.status, 200);
    const ticket = await presign.json();
    assert.equal(ticket.supported, true);
    assert.match(ticket.url, /X-Amz-Signature=/);
    assert.match(ticket.url, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.equal(ticket.key.split('/')[0], String(app.accounts.tester.id));

    // 浏览器直接 PUT 到 S3，不经过 Worker
    const directPut = await fetch(ticket.url, { method: 'PUT', body: 'hello world', headers: { 'Content-Type': 'application/octet-stream' } });
    assert.equal(directPut.status, 200);
    assert.equal(s3.objects.get(ticket.key).body.toString(), 'hello world');
    const putRequest = s3.requests.find(request => request.method === 'PUT');
    assert.equal(putRequest.headers['content-length'], String(ticket.size));
    assert.equal(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');

    const complete = await app.json('/api/upload/complete', {
        folderId: app.encryptedRootId,
        key: ticket.key,
        ticket: ticket.ticket,
        name: ticket.name,
        size: ticket.size,
        contentType: 'application/octet-stream'
    });
    assert.equal(complete.status, 200);
    assert.deepEqual(await complete.json(), { success: true, name: 'big.bin', size: 11 });

    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'big.bin'`)[0].message_id;
    assert.equal(app.d1.query(`SELECT storage_type FROM files WHERE message_id = ?`, [id])[0].storage_type, 's3');

    // 直链下载
    const link = await (await app.request(`/api/file/presign/${id}`)).json();
    assert.equal(link.supported, true);
    assert.match(link.url, /response-content-disposition/);
    const directGet = await fetch(link.url);
    assert.equal(directGet.status, 200);
    assert.equal(await directGet.text(), 'hello world');

    // 伪造票据 / 跨目录 key 一律拒绝
    const forged = await app.json('/api/upload/complete', {
        folderId: app.encryptedRootId,
        key: ticket.key,
        ticket: '1.abc',
        name: 'big.bin'
    });
    assert.equal(forged.status, 403);

    const otherKey = await app.json('/api/upload/presign', { folderId: app.encryptedRootId, fileName: 'x.bin', size: 1 });
    const otherTicket = await otherKey.json();
    const crossFolder = await app.json('/api/upload/complete', {
        folderId: app.encryptId(app.accounts.tester.rootId + 1000),
        key: otherTicket.key,
        ticket: otherTicket.ticket,
        name: 'x.bin'
    });
    assert.equal(crossFolder.status, 403);
    assert.equal((await crossFolder.json()).message, '上传票据无效或已过期');

    // 连接测试走 ListObjectsV2
    const test = await app.json('/api/admin/storage-test', { mode: 's3' });
    assert.equal((await test.json()).success, true);

    // 对账：S3 中多出的对象
    s3.objects.set(`${app.accounts.tester.id}/1/orphan.bin`, { body: Buffer.from('x'), type: null });
    const reconcile = await (await app.json('/api/admin/reconcile', {})).json();
    assert.deepEqual(reconcile.report.orphans.map(o => o.fileId), [`${app.accounts.tester.id}/1/orphan.bin`]);
    assert.equal(reconcile.report.orphanScan, 'ok');
});

test('审计日志与用量统计', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        // 记录类开关默认关闭，这里显式打开才能断言写入
        config: {
            storageMode: 'webdav',
            webdav: { endpoint: webdav.endpoint },
            auditLogEnabled: true,
            operationLogEnabled: true,
            metricsEnabled: true
        },
        users: [
            { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
            { username: 'plain', password: 'password123', session: 'plain-token' }
        ]
    });
    t.after(() => app.d1.close());
    const asAdmin = (path, init = {}) => app.request(path, { ...init, headers: { Cookie: 'remember_me=admin-token', ...(init.headers || {}) } });

    await asAdmin('/upload?folderId=' + encodeURIComponent(app.encryptId(app.accounts.admin.rootId)), {
        method: 'POST',
        body: (() => {
            const form = new FormData();
            form.append('files', new File(['hello'], 'a.txt', { type: 'text/plain' }));
            return form;
        })()
    });
    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'a.txt'`)[0].message_id;
    await asAdmin(`/download/proxy/${id}`);
    await asAdmin('/api/share/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemType: 'file', itemId: id })
    });
    await app.settle();

    const audit = await (await asAdmin('/api/admin/audit?limit=20')).json();
    const actions = audit.logs.map(l => l.action);
    assert.ok(actions.includes('share_create'));
    assert.ok(audit.logs.every(l => l.username === 'admin' && l.ip));
    assert.ok(audit.logs.find(l => l.action === 'share_create').detail.startsWith('token='));

    const mine = await (await asAdmin('/api/user/audit?limit=5')).json();
    assert.ok(mine.logs.length > 0 && mine.logs.length <= 5);

    const forbidden = await app.request('/api/admin/audit', { headers: { Cookie: 'remember_me=plain-token' } });
    assert.equal(forbidden.status, 403);

    const metrics = await (await asAdmin('/api/admin/metrics?days=7')).json();
    assert.equal(metrics.series.length, 7);
    const today = metrics.series[metrics.series.length - 1];
    assert.equal(today.upload, 1);
    assert.equal(today.uploadBytes, 5);
    assert.equal(today.download, 1);
    assert.equal(today.downloadBytes, 5);
    assert.deepEqual(metrics.users.map(u => u.username).sort(), ['admin', 'plain']);

    const userMetrics = await (await app.request('/api/user/metrics?days=3', { headers: { Cookie: 'remember_me=plain-token' } })).json();
    assert.equal(userMetrics.series.length, 3);
    assert.equal(userMetrics.series[2].upload, 0);

    // 管理员强制下线
    const revoke = await asAdmin('/api/admin/revoke-sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: app.accounts.plain.id })
    });
    assert.equal(revoke.status, 200);
    assert.equal((await app.request('/api/user/me', { headers: { Cookie: 'remember_me=plain-token' } })).status, 401);
});
