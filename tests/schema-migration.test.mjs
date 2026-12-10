import test from 'node:test';
import assert from 'node:assert/strict';

import Database from '../src/database.js';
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

    // 模拟「升级前跑过 v3 迁移」：标记存在，但数据库里没有 v4 新表/旧列
    await app.env.CONFIG_KV.put('schema_ready_v1', `v3:${Date.now()}`);
    app.d1.query('DROP TABLE mount_shares');
    app.d1.query('ALTER TABLE folders DROP COLUMN mount_auto_created');
    const before = app.d1.query(`PRAGMA table_info(folders)`).map(c => c.name);
    assert.ok(!before.includes('mount_auto_created'), '前置条件：列已被删掉');

    // 任意一次请求都会走 ensureSchema：带版本的标记对不上，应当重新迁移
    const res = await app.request('/api/admin/storages');
    assert.equal(res.status, 200, '不应因为缺列而 500');

    const after = app.d1.query(`PRAGMA table_info(folders)`).map(c => c.name);
    assert.ok(after.includes('mount_auto_created'), '旧列应被补上');
    assert.ok(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mount_shares'").length > 0,
        'v4 的挂载共享表应被创建');

    // 标记也升级成最新版本，避免每次请求都重跑迁移
    const marker = await app.env.CONFIG_KV.get('schema_ready_v1');
    assert.match(String(marker), /^v4:/, `标记应升级到 v4，实际是 ${marker}`);
});

test('并发首次请求共享 schema 迁移，不污染全局 console', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    await app.env.CONFIG_KV.delete('schema_ready_v1');

    const originalInitDB = Database.prototype.initDB;
    const originalLog = console.log;
    let initCalls = 0;
    Database.prototype.initDB = async function (options) {
        initCalls++;
        // 留出并发窗口，确保所有请求都撞上同一次冷启动迁移。
        await new Promise(resolve => setTimeout(resolve, 10));
        return originalInitDB.call(this, options);
    };
    t.after(() => { Database.prototype.initDB = originalInitDB; });

    const path = `/api/folder/${encodeURIComponent(app.encryptedRootId)}`;
    const responses = await Promise.all(Array.from({ length: 20 }, () => app.request(path)));
    assert.ok(responses.every(response => response.status === 200), '并发请求都应等待迁移完成');
    assert.equal(initCalls, 1, '同一 D1 绑定上的并发请求只执行一次迁移');
    assert.equal(console.log, originalLog, '迁移过程不能改写 isolate 的全局 logger');
    await app.settle();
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
