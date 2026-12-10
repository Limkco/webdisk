import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 回归：结构版本升级后必须真的补列。
//
// 曾经的问题：建表/补列只在启动时跑一次，结果缓存在 KV 的 schema_ready_v1 里。
// 后来代码新增了列（例如 folders.mount_auto_created），老部署的 KV 里还有旧标记，
// 迁移不会重跑 → 任何碰到该列的查询都会报 "no such column"，界面显示
// 「数据库结构不匹配」。现在缓存值带版本号，版本一变就会重新迁移。

test('KV 里的旧 schema 标记不会阻止新列迁移', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    // 模拟「升级前跑过迁移」：标记存在，且数据库里确实没有新列
    await app.env.CONFIG_KV.put('schema_ready_v1', String(Date.now()));
    app.d1.query('ALTER TABLE folders DROP COLUMN mount_auto_created');
    const before = app.d1.query(`PRAGMA table_info(folders)`).map(c => c.name);
    assert.ok(!before.includes('mount_auto_created'), '前置条件：列已被删掉');

    // 任意一次请求都会走 ensureSchema：带版本的标记对不上，应当重新迁移
    const res = await app.request('/api/admin/storages');
    assert.equal(res.status, 200, '不应因为缺列而 500');

    const after = app.d1.query(`PRAGMA table_info(folders)`).map(c => c.name);
    assert.ok(after.includes('mount_auto_created'), '新列应被补上');

    // 标记也升级成带版本号的形式，避免每次请求都重跑迁移
    const marker = await app.env.CONFIG_KV.get('schema_ready_v1');
    assert.match(String(marker), /^v\d+:/, `标记应带版本号，实际是 ${marker}`);
});

test('迁移完成后，涉及新列的接口都能正常工作', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    // 建源时自动挂载（用到 mount_auto_created）
    const created = await app.json('/api/admin/storages', {
        type: 'webdav',
        name: '迁移后验证',
        config: { endpoint: dav.endpoint },
        mountFolder: '目录'
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.ok(body.mountFolder);

    // 列表（读取 mounts + mount_auto_created）
    const list = await (await app.request('/api/admin/storages')).json();
    const source = list.storages.find(s => s.id === body.id);
    assert.equal(source.mounts.length, 1);

    // 删除（用到 mount_auto_created 的占用判断）
    const del = await app.request(`/api/admin/storages/${body.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.deepEqual((await del.json()).removedMounts, ['目录']);
});
