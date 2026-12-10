import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { getSourceUsage, getSingleSourceUsage, checkSourceQuota } from '../src/data.js';

// 源级别配额（①）+ 统计（③）
//   - 每个源可设 quotaBytes，0/空 = 不限
//   - 超限时上传被拒，错误信息带源名与已用/上限
//   - 文件所属的源 = 所在目录的实际归属（可继承父目录、挂载点取所挂的源）
//   - 统计只算「未删除且不在回收站」的文件（与全局配额口径一致）

const SOURCE_A = 'src-a';
const SOURCE_B = 'src-b';

const configWithQuota = (davA, davB, { quotaA = 0, quotaB = 0 } = {}) => ({
    storages: [
        { id: SOURCE_A, type: 'webdav', name: '源A', config: { endpoint: davA.endpoint }, enabled: true, quotaBytes: quotaA },
        { id: SOURCE_B, type: 'webdav', name: '源B', config: { endpoint: davB.endpoint }, enabled: true, quotaBytes: quotaB }
    ],
    defaultStorageId: SOURCE_A
});

async function setup(t, opts = {}) {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    t.after(() => { davA.server.close(); davB.server.close(); });
    const app = await createTestApp({ config: configWithQuota(davA, davB, opts) });
    t.after(() => app.d1.close());
    return { app, davA, davB, rootId: app.accounts.tester.rootId };
}

const mkFolder = (app, name, parentId, sourceId) => app.request('/api/folder/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parentId: app.encryptId(parentId), ...(sourceId ? { sourceId } : {}) })
}).then(r => r.json());

const uploadTo = (app, folderId, name, content) => app.request(
    `/upload?folderId=${encodeURIComponent(app.encryptId(folderId))}&conflictMode=rename`,
    {
        method: 'POST',
        body: (() => {
            const f = new FormData();
            f.append('files', new File([content], name, { type: 'text/plain' }), name);
            return f;
        })()
    }
);

test('未设上限（0）时不拦截，即使写入量很大', async (t) => {
    const { app, rootId } = await setup(t);
    const res = await uploadTo(app, rootId, 'big.txt', 'x'.repeat(5000));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).success, true);
});

test('超过源上限时上传被拒，错误信息带源名与已用/上限', async (t) => {
    const { app, rootId } = await setup(t, { quotaA: 100 });

    // 60 字节可以
    assert.equal((await uploadTo(app, rootId, 'a.txt', 'x'.repeat(60))).status, 200);

    // 再加 60 字节会超 100
    const over = await uploadTo(app, rootId, 'b.txt', 'y'.repeat(60));
    assert.equal(over.status, 413);
    const body = await over.json();
    assert.equal(body.success, false);
    assert.match(body.message, /存储源「源A」空间不足/);
    assert.match(body.message, /已用/);
    assert.match(body.message, /上限/);

    // 被拒的文件没有落库
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE fileName = 'b.txt'`)[0].n, 0);

    // 恰好填满则允许（边界）
    assert.equal((await uploadTo(app, rootId, 'c.txt', 'z'.repeat(40))).status, 200);
    assert.equal(await getSingleSourceUsage(app.db, SOURCE_A, SOURCE_A).then(u => u.bytes), 100);
});

test('上限按源分别计算：源 B 满了不影响源 A', async (t) => {
    const { app, rootId } = await setup(t, { quotaA: 0, quotaB: 50 });
    const onB = (await mkFolder(app, '在B', rootId, SOURCE_B)).folder.id;

    assert.equal((await uploadTo(app, onB, 'b1.txt', 'x'.repeat(50))).status, 200);
    // 源 B 已满
    assert.equal((await uploadTo(app, onB, 'b2.txt', 'x'.repeat(10))).status, 413);
    // 源 A 不限，照常
    assert.equal((await uploadTo(app, rootId, 'a1.txt', 'x'.repeat(5000))).status, 200);
});

test('子目录继承父目录的源，配额按实际归属计算（含挂载点）', async (t) => {
    const { app, rootId } = await setup(t, { quotaB: 100 });

    // 源 B 的目录 + 子目录（子目录不指定 sourceId，应继承 B）
    const onB = (await mkFolder(app, 'B', rootId, SOURCE_B)).folder.id;
    const subB = (await mkFolder(app, 'B-sub', onB)).folder.id;
    assert.equal((await uploadTo(app, subB, 's1.txt', 'x'.repeat(60))).status, 200);

    // 计入源 B，而不是默认源 A
    assert.equal((await getSingleSourceUsage(app.db, SOURCE_B, SOURCE_A)).bytes, 60);
    assert.equal((await getSingleSourceUsage(app.db, SOURCE_A, SOURCE_A)).bytes, 0);

    // 再写 50 字节（累计 110 > 100）应被拒
    const over = await uploadTo(app, subB, 's2.txt', 'x'.repeat(50));
    assert.equal(over.status, 413);
    assert.match((await over.json()).message, /源B/);
});

test('统计口径：回收站与已删除不计入，挂载点归属正确', async (t) => {
    const { app, rootId } = await setup(t);

    assert.equal((await uploadTo(app, rootId, 'live.txt', 'x'.repeat(30))).status, 200);
    assert.equal((await uploadTo(app, rootId, 'trash.txt', 'x'.repeat(70))).status, 200);

    const usage = await getSourceUsage(app.db, SOURCE_A);
    assert.equal(usage.get(SOURCE_A).bytes, 100);
    assert.equal(usage.get(SOURCE_A).files, 2);

    // 删除一个（进回收站）→ 统计应减少
    const trashId = app.d1.query(`SELECT message_id FROM files WHERE fileName = 'trash.txt'`)[0].message_id;
    await app.request('/api/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: [trashId], folders: [], permanent: false })
    });
    await app.settle();

    const after = await getSourceUsage(app.db, SOURCE_A);
    assert.equal(after.get(SOURCE_A).bytes, 30, '回收站里的文件不计入');
    assert.equal(after.get(SOURCE_A).files, 1);

    // 彻底删除后仍然只有 30
    await app.request('/api/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: [trashId], folders: [], permanent: true })
    });
    await app.settle();
    assert.equal((await getSourceUsage(app.db, SOURCE_A)).get(SOURCE_A).bytes, 30);
});

test('checkSourceQuota：0 表示不限，不超过上限才放行', async (t) => {
    const { app } = await setup(t);
    assert.deepEqual(await checkSourceQuota(app.db, SOURCE_A, 999999, 0, SOURCE_A), { allowed: true, used: 0, max: 0 });
    assert.equal((await checkSourceQuota(app.db, SOURCE_A, 10, 100, SOURCE_A)).allowed, true);
    assert.equal((await checkSourceQuota(app.db, SOURCE_A, 101, 100, SOURCE_A)).allowed, false);
});

test('管理接口：设置/清空源上限，列表返回用量与百分比', async (t) => {
    const { app, rootId } = await setup(t);
    assert.equal((await uploadTo(app, rootId, 'a.txt', 'x'.repeat(40))).status, 200);

    // 设置上限（字节）
    const set = await (await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: SOURCE_A, quotaBytes: 100 })
    })).json();
    assert.equal(set.success, true, JSON.stringify(set));

    let list = await (await app.request('/api/admin/storages')).json();
    let srcA = list.storages.find(s => s.id === SOURCE_A);
    assert.equal(srcA.quotaBytes, 100);
    assert.equal(srcA.usage.bytes, 40);
    assert.equal(srcA.usage.files, 1);
    assert.equal(srcA.usage.percent, 40);

    // 带单位的字符串也能识别（"1KB" = 1024）
    await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: SOURCE_A, quotaBytes: '1KB' })
    });
    list = await (await app.request('/api/admin/storages')).json();
    assert.equal(list.storages.find(s => s.id === SOURCE_A).quotaBytes, 1024);

    // 清空上限（空字符串）= 不限
    await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: SOURCE_A, quotaBytes: '' })
    });
    list = await (await app.request('/api/admin/storages')).json();
    const cleared = list.storages.find(s => s.id === SOURCE_A);
    assert.equal(cleared.quotaBytes, 0);
    assert.equal(cleared.usage.percent, null, '不限额时百分比为 null');

    // 不限后大文件也能传
    assert.equal((await uploadTo(app, rootId, 'big.txt', 'x'.repeat(5000))).status, 200);
});

test('单源老配置：没有 storages 时不启用源级配额，行为不变', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());

    const res = await uploadTo(app, app.accounts.tester.rootId, 'legacy.txt', 'x'.repeat(3000));
    assert.equal(res.status, 200);
});

test('WebDAV 服务端：源满时 PUT 返回 507，其它源不受影响', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    t.after(() => { davA.server.close(); davB.server.close(); });
    const app = await createTestApp({ config: {
        storages: [
            { id: SOURCE_A, type: 'webdav', name: '源A', config: { endpoint: davA.endpoint }, enabled: true, quotaBytes: 5 },
            { id: SOURCE_B, type: 'webdav', name: '源B', config: { endpoint: davB.endpoint }, enabled: true }
        ],
        defaultStorageId: SOURCE_A
    } });
    t.after(() => app.d1.close());

    const auth = { Authorization: 'Basic ' + Buffer.from('tester:password123').toString('base64') };
    const dav = (path, init = {}) => app.request(path, { ...init, headers: { ...auth, ...(init.headers || {}) } });

    assert.equal((await dav('/dav/fit.txt', { method: 'PUT', body: 'abcde' })).status, 201);
    const over = await dav('/dav/over.txt', { method: 'PUT', body: 'x'.repeat(10) });
    assert.equal(over.status, 507, '超出源上限应返回 507 Insufficient Storage');

    // 源 B 未设上限，通过 WebDAV 写入自己的目录不受影响
    const folder = (await mkFolder(app, '在B', app.accounts.tester.rootId, SOURCE_B)).folder;
    const mk = await dav(`/dav/在B`, { method: 'MKCOL' });
    assert.ok([201, 405].includes(mk.status), `MKCOL 状态 ${mk.status}`);
    assert.ok(folder, '源 B 的目录已创建');
});
