import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 第二梯队 ③：文件版本历史（保留最近 N 个版本、回滚、删除、清空）

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());
    return { app, webdav };
}

const currentFile = (app) => app.d1.query(
    `SELECT CAST(message_id AS TEXT) AS message_id, fileName, size, file_id FROM files ORDER BY id ASC LIMIT 1`
)[0];

const listVersions = async (app, id) => {
    const res = await app.request(`/api/file/versions?messageId=${id}`);
    assert.equal(res.status, 200);
    return (await res.json()).versions;
};

test('覆盖上传与在线编辑都会归档旧版本；可恢复、删除、清空', async (t) => {
    const { app, webdav } = await setup(t);

    await app.upload([{ name: 'doc.txt', content: 'one' }]);
    const id = currentFile(app).message_id;
    await app.upload([{ name: 'doc.txt', content: 'two!' }], 'overwrite');
    await app.save(id, 'three');

    let versions = await listVersions(app, id);
    assert.deepEqual(versions.map(v => v.size), [4, 3], '按时间倒序：two!(4) 在前，one(3) 在后');
    assert.equal(webdav.objects.size, 3, '当前对象 + 2 个历史版本');

    // 恢复最早版本
    const oldest = versions[versions.length - 1];
    const restored = await app.json('/api/file/version/restore', { messageId: id, versionId: oldest.id });
    assert.deepEqual(await restored.json(), { success: true, size: 3 });
    assert.equal(currentFile(app).size, 3);
    const download = await app.request(`/download/proxy/${id}`);
    assert.equal(await download.text(), 'one');

    // 恢复后：被恢复的版本消失，原“当前内容”变成最新版本
    versions = await listVersions(app, id);
    assert.deepEqual(versions.map(v => v.size), [5, 4]);
    assert.equal(webdav.objects.size, 3, '恢复只转移引用，不复制也不删除对象');

    // 删除单个版本
    const removed = await app.json('/api/file/version/delete', { messageId: id, versionId: versions[0].id });
    assert.deepEqual(await removed.json(), { success: true });
    await app.settle();
    assert.equal(webdav.objects.size, 2);
    assert.deepEqual((await listVersions(app, id)).map(v => v.size), [4]);

    // 清空全部版本
    const cleared = await app.json('/api/file/versions/clear', { messageId: id });
    assert.deepEqual(await cleared.json(), { success: true, removed: 1 });
    await app.settle();
    assert.equal(webdav.objects.size, 1, '只剩当前对象');
    assert.deepEqual(await listVersions(app, id), []);
    assert.equal(await (await app.request(`/download/proxy/${id}`)).text(), 'one', '清空历史不影响当前文件');
});

test('版本数量超过上限时淘汰最旧版本，并回收其存储对象', async (t) => {
    const { app, webdav } = await setup(t);

    await app.upload([{ name: 'log.txt', content: 'v0' }]);
    const id = currentFile(app).message_id;
    for (let i = 1; i <= 12; i++) {
        const res = await app.save(id, `v${i}`);
        assert.equal(res.status, 200);
    }
    await app.settle();

    const versions = await listVersions(app, id);
    assert.equal(versions.length, 10, '最多保留 10 个历史版本');
    assert.equal(webdav.objects.size, 11, '当前对象 + 10 个版本；被淘汰的 2 个对象已回收');
    // 只统计对象删除（WebDAV 适配器还会尝试清理空目录，URL 以 "/" 结尾）
    assert.equal(webdav.requests.filter(r => r.method === 'DELETE' && !r.url.endsWith('/')).length, 2);

    const max = await (await app.request(`/api/file/versions?messageId=${id}`)).json();
    assert.equal(max.maxVersions, 10);
    assert.equal(max.current.size, 3);
});

test('永久删除文件会同时回收当前对象与全部历史版本', async (t) => {
    const { app, webdav } = await setup(t);

    await app.upload([{ name: 'doc.txt', content: 'v1' }]);
    const id = currentFile(app).message_id;
    await app.save(id, 'v22');
    await app.save(id, 'v333');
    await app.settle();
    assert.equal(webdav.objects.size, 3);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM file_versions`)[0].n, 2);

    const res = await app.json('/api/delete', { files: [id], folders: [], permanent: true });
    assert.equal(res.status, 200);
    await app.settle();

    assert.equal(webdav.objects.size, 0);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM file_versions`)[0].n, 0);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files`)[0].n, 0);
});

test('版本接口拒绝访问他人文件', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } },
        users: [
            { username: 'alice', password: 'password123', session: 'alice-token' },
            { username: 'bob', password: 'password123', isAdmin: true, session: 'bob-token' }
        ]
    });
    t.after(() => app.d1.close());

    // alice 上传（使用 alice 的会话）
    const form = new FormData();
    form.append('files', new File(['secret'], 'a.txt', { type: 'text/plain' }));
    const upload = await app.request(`/upload?folderId=${encodeURIComponent(app.encryptId(app.accounts.alice.rootId))}`, {
        method: 'POST',
        headers: { Cookie: 'remember_me=alice-token' },
        body: form
    });
    assert.equal(upload.status, 200);
    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'a.txt'`)[0].message_id;

    const res = await app.request(`/api/file/versions?messageId=${id}`, { headers: { Cookie: 'remember_me=bob-token' } });
    assert.equal(res.status, 404);
});
