import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { generateTotp } from '../src/twofa.js';
import * as data from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';

// 代码复查后的回归测试：D1 绑定参数上限、缩略图回收、标签泄露、恢复码、用量统计、CSP

const AUTH = { Authorization: 'Basic ' + Buffer.from('tester:password123').toString('base64') };
const form = (app, path, body, ip = '10.9.0.1') => app.anonymous(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
    body: new URLSearchParams(body).toString()
});
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const challengeOf = (html) => /name="challenge" value="([^"]+)"/.exec(html)[1];

async function setup(t, options = {}) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    // 记录类开关默认关闭，这里显式打开才能断言用量写入
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint }, metricsEnabled: true }, ...options });
    t.after(() => app.d1.close());
    const account = app.accounts.tester;
    const idOf = (name) => app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = ?`, [name])[0].message_id;
    return { app, webdav, userId: account.id, rootId: account.rootId, idOf };
}

// 直接入库 N 个文件（不经过存储后端），用于批量操作测试
async function seedFiles(app, userId, rootId, count) {
    const ids = [];
    for (let i = 0; i < count; i++) {
        const messageId = `bulk-${i}-${Math.random().toString(36).slice(2, 8)}`;
        await data.addFile(app.db, {
            message_id: messageId,
            fileName: `bulk-${i}.txt`,
            mimetype: 'text/plain',
            file_id: `${userId}/${rootId}/bulk-${i}.txt`,
            size: 1,
            date: Date.now()
        }, rootId, userId, 'webdav');
        ids.push(messageId);
    }
    return ids;
}

test('批量操作不会超过 D1 的绑定参数上限（100）', async (t) => {
    const { app, userId, rootId } = await setup(t);
    const ids = await seedFiles(app, userId, rootId, 250);

    // 软删除：getFilesByIds + UPDATE ... IN (...) 都必须分块
    const soft = await app.json('/api/delete', { files: ids });
    assert.equal(soft.status, 200, await soft.clone().text());
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE is_deleted = 1`)[0].n, 250);

    // 还原
    const restore = await app.json('/api/trash/restore', { files: ids });
    assert.equal(restore.status, 200, await restore.clone().text());
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE is_deleted = 1`)[0].n, 0);

    // 永久删除：executeDeletion 里的 DELETE ... IN (...) 同样分块
    const permanent = await app.json('/api/delete', { files: ids, permanent: true });
    assert.equal(permanent.status, 200, await permanent.clone().text());
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files`)[0].n, 0);
});

test('管理员配额列表在用户很多时也分块查询用量', async (t) => {
    const users = [{ username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' }];
    for (let i = 0; i < 120; i++) users.push({ username: `user${i}`, password: 'password123', isAdmin: false });
    const app = await createTestApp({ users });
    t.after(() => app.d1.close());

    const res = await app.request('/api/admin/users-with-quota');
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    assert.equal(body.users.length, 121);
    assert.ok(body.users.every(u => u.used_storage_bytes === 0));
});

test('标签列表不泄露加密目录中的标签名', async (t) => {
    const { app, idOf, userId } = await setup(t);
    await app.db.run('UPDATE users SET is_admin = 0, permissions = ? WHERE id = ?', [
        JSON.stringify({ ...DEFAULT_USER_PERMISSIONS, storageManage: true, passwordBypass: false }), userId
    ]);
    await app.upload([{ name: 'open.txt', content: 'o' }]);

    const folderRes = await app.json('/api/folder/create', { name: 'docs', parentId: app.encryptedRootId });
    assert.equal(folderRes.status, 200);
    const docsId = app.d1.query(`SELECT id FROM folders WHERE name = 'docs'`)[0].id;
    await app.upload([{ name: 'secret.txt', content: 's' }], 'rename', { folderId: docsId });
    await app.json('/api/folder/lock', { folderId: app.encryptId(docsId), password: 'pw' });

    // 模拟“加密前就打上的标签”
    app.d1.exec(`UPDATE files SET tags = '机密' WHERE fileName = 'secret.txt'`);
    app.d1.exec(`UPDATE files SET tags = '公开' WHERE fileName = 'open.txt'`);

    const tags = await (await app.request('/api/tags')).json();
    const names = tags.tags.map(x => x.name);
    assert.ok(names.includes('公开'));
    assert.ok(!names.includes('机密'), '加密目录里的标签不应出现在标签列表中');
    assert.ok(idOf('secret.txt'));
});

test('存储对账不会把缩略图当成孤儿对象', async (t) => {
    const { app, userId } = await setup(t);
    await app.upload([{ name: 'pic.jpg', content: 'image-bytes', type: 'image/jpeg', thumb: 'thumb-bytes' }]);
    const row = app.d1.query(`SELECT file_id, thumb_file_id FROM files WHERE fileName = 'pic.jpg'`)[0];
    assert.ok(row.thumb_file_id, '应生成独立缩略图对象');

    // 用可控的假存储直接验证引用集合
    const fakeStorage = {
        head: async () => ({ size: 1 }),
        list: async () => [
            { fileId: row.file_id, size: 11 },
            { fileId: row.thumb_file_id, size: 11 },
            { fileId: `${userId}/999/orphan.bin`, size: 3 }
        ]
    };
    const report = await data.reconcileStorage(app.db, fakeStorage, userId, 'webdav');
    assert.deepEqual(report.orphans.map(o => o.fileId), [`${userId}/999/orphan.bin`]);

    // 走接口：缩略图仍然可用
    const res = await app.json('/api/admin/reconcile', { deleteOrphans: true });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).removedOrphans, 0);
    const thumb = await app.request(`/api/thumbnail/${app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files`)[0].message_id}`);
    assert.equal(thumb.status, 200);
    assert.equal(await thumb.text(), 'thumb-bytes');
});

test('删除历史版本时一并回收旧缩略图对象', async (t) => {
    const { app, webdav, idOf } = await setup(t);
    await app.upload([{ name: 'pic.jpg', content: 'v1', type: 'image/jpeg', thumb: 'thumb-v1' }]);
    const id = idOf('pic.jpg');
    assert.equal(webdav.objects.size, 2, '文件 + 缩略图');

    const saved = await app.save(id, 'v2');
    assert.equal(saved.status, 200);
    await app.settle();
    assert.equal(webdav.objects.size, 3, '旧文件 + 旧缩略图 + 新文件');

    const versions = await (await app.request(`/api/file/versions?messageId=${encodeURIComponent(id)}`)).json();
    assert.equal(versions.versions.length, 1);

    const del = await app.json('/api/file/version/delete', { messageId: id, versionId: versions.versions[0].id });
    assert.equal(del.status, 200, await del.clone().text());
    await app.settle();
    assert.equal(webdav.objects.size, 1, '旧文件与旧缩略图都应被回收');
});

test('清空历史版本时一并回收旧缩略图对象', async (t) => {
    const { app, webdav, idOf } = await setup(t);
    await app.upload([{ name: 'pic.jpg', content: 'v1', type: 'image/jpeg', thumb: 'thumb-v1' }]);
    const id = idOf('pic.jpg');
    await app.save(id, 'v2');
    await app.settle();

    const clear = await app.json('/api/file/versions/clear', { messageId: id });
    assert.equal(clear.status, 200, await clear.clone().text());
    await app.settle();
    assert.equal(webdav.objects.size, 1);
});

test('WebDAV 覆盖上传时一并回收旧缩略图对象', async (t) => {
    const { app, webdav } = await setup(t);
    await app.upload([{ name: 'pic.jpg', content: 'v1', type: 'image/jpeg', thumb: 'thumb-v1' }]);
    assert.equal(webdav.objects.size, 2);

    const put = await app.request('/dav/pic.jpg', {
        method: 'PUT',
        body: 'v2',
        headers: { ...AUTH, 'Content-Type': 'image/jpeg' }
    });
    assert.equal(put.status, 204);
    await app.settle();
    assert.equal(webdav.objects.size, 1, '旧文件与旧缩略图都应被回收');
    assert.equal(app.d1.query(`SELECT thumb_file_id FROM files WHERE fileName = 'pic.jpg'`)[0].thumb_file_id, null);
});

test('缩略图对象丢失时回退到原图', async (t) => {
    const { app, webdav, idOf } = await setup(t);
    await app.upload([{ name: 'pic.jpg', content: 'image-bytes', type: 'image/jpeg', thumb: 'thumb-bytes' }]);
    const id = idOf('pic.jpg');
    const thumbId = app.d1.query(`SELECT thumb_file_id FROM files WHERE fileName = 'pic.jpg'`)[0].thumb_file_id;

    // 直接从存储后端删掉缩略图对象
    webdav.objects.delete('/' + thumbId);
    const res = await app.request(`/api/thumbnail/${encodeURIComponent(id)}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'image-bytes');
    assert.equal(res.headers.get('content-type'), 'image/jpeg');
});

test('仅更新元数据（收藏/标签）不会还原回收站中的文件', async (t) => {
    const { app, userId, idOf } = await setup(t);
    await app.upload([{ name: 'a.txt', content: 'a' }]);
    const id = idOf('a.txt');

    assert.equal((await app.json('/api/delete', { files: [id] })).status, 200);
    await data.updateFile(app.db, id, { starred: 1, tags: 'x' }, userId);
    let row = app.d1.query(`SELECT is_deleted, deleted_at FROM files WHERE message_id = ?`, [id])[0];
    assert.equal(row.is_deleted, 1, '收藏不应把文件从回收站还原');
    assert.ok(row.deleted_at);

    // 更新内容字段则按原逻辑还原
    await data.updateFile(app.db, id, { fileName: 'b.txt' }, userId);
    row = app.d1.query(`SELECT is_deleted, deleted_at FROM files WHERE message_id = ?`, [id])[0];
    assert.equal(row.is_deleted, 0);
    assert.equal(row.deleted_at, null);
});

test('恢复码可以不带连字符 / 带空格输入，且仍然一次性', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());
    const ip = '10.9.0.2';

    const setupRes = await (await app.json('/api/2fa/setup', { password: 'password123' })).json();
    const enabled = await app.json('/api/2fa/enable', { code: await generateTotp(setupRes.secret) });
    assert.equal(enabled.status, 200);
    const { backupCodes } = await enabled.json();

    const challenge = challengeOf(await (await form(app, '/login', { username: 'tester', password: 'password123' }, ip)).text());
    const withoutHyphen = backupCodes[0].replace('-', '').toLowerCase();
    const ok = await form(app, '/login/2fa', { challenge, code: withoutHyphen }, ip);
    assert.equal(ok.status, 302, await ok.clone().text());

    const reuse = await form(app, '/login/2fa', { challenge, code: backupCodes[0] }, ip);
    assert.equal(reuse.status, 401, '恢复码用过后立即失效');

    const cookie = cookieOf(ok);
    const status = await (await app.request('/api/2fa/status', { headers: { Cookie: cookie } })).json();
    assert.equal(status.backupCodesLeft, 7);

    // 带空格 / 连字符的写法同样有效
    const challenge2 = challengeOf(await (await form(app, '/login', { username: 'tester', password: 'password123' }, ip)).text());
    const spaced = ` ${backupCodes[1].slice(0, 5)} ${backupCodes[1].slice(6)} `;
    const ok2 = await form(app, '/login/2fa', { challenge: challenge2, code: spaced }, ip);
    assert.equal(ok2.status, 302, await ok2.clone().text());
});

test('分享列表标记“已用完”的链接', async (t) => {
    const { app, idOf } = await setup(t);
    await app.upload([{ name: 'a.txt', content: 'a' }]);
    const created = await app.json('/api/share/create', { itemType: 'file', itemId: idOf('a.txt'), maxDownloads: 1 });
    assert.equal(created.status, 200, await created.clone().text());
    const { token } = await created.json();

    let list = await (await app.request('/api/shares')).json();
    assert.equal(list[0].exhausted, false);

    const download = await app.anonymous(`/share/download/${token}`);
    assert.equal(download.status, 200);
    await app.settle();

    list = await (await app.request('/api/shares')).json();
    assert.equal(list[0].exhausted, true);
    assert.equal(list[0].expired, false);
});

test('断点续传 / 拖动进度产生的 Range 请求不重复计入下载量', async (t) => {
    const { app, idOf } = await setup(t);
    await app.upload([{ name: 'a.txt', content: '0123456789' }]);
    const id = idOf('a.txt');
    const count = async () => app.d1.query(`SELECT COALESCE(SUM(count), 0) AS n FROM metrics_daily WHERE metric = 'download'`)[0].n;

    const partial = await app.request(`/download/proxy/${encodeURIComponent(id)}`, { headers: { Range: 'bytes=0-4' } });
    assert.equal(partial.status, 206);
    await app.settle();
    assert.equal(await count(), 0, 'Range 请求不应计数');

    const full = await app.request(`/download/proxy/${encodeURIComponent(id)}`);
    assert.equal(full.status, 200);
    await app.settle();
    assert.equal(await count(), 1);

    const tail = await app.request(`/download/proxy/${encodeURIComponent(id)}`, { headers: { Range: 'bytes=5-' } });
    assert.equal(tail.status, 206);
    await app.settle();
    assert.equal(await count(), 1, '续传不重复计数');

    // bytes=0- 实际就是完整下载，按完整下载计数
    const whole = await app.request(`/download/proxy/${encodeURIComponent(id)}`, { headers: { Range: 'bytes=0-' } });
    assert.equal(whole.status, 206);
    await app.settle();
    assert.equal(await count(), 2);
});

test('CSP 不再允许内联脚本', async (t) => {
    const { app } = await setup(t);
    const res = await app.request('/api/user/me');
    const csp = res.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self';/);
    assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp), csp);
});
