import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 记录类功能开关：审计日志 / 操作记录 / 用量统计，默认全部关闭。
// 关闭时：不写入、不展示，并在关闭动作里清空历史数据。
// 「登录会话」不在开关范围内 —— 它是登录凭证本身。

const rows = (app, table) => app.d1.query(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;

async function makeApp(t, config = {}) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint }, ...config }
    });
    t.after(() => app.d1.close());
    return app;
}

const toggle = (app, flag, enabled) => app.json('/api/admin/recording', { flag, enabled });

test('默认全部关闭：不写审计、不写统计，接口返回空并标记 disabled', async (t) => {
    const app = await makeApp(t);

    const state = await (await app.request('/api/admin/recording')).json();
    assert.deepEqual(
        {
            auditLogEnabled: state.auditLogEnabled,
            operationLogEnabled: state.operationLogEnabled,
            metricsEnabled: state.metricsEnabled
        },
        { auditLogEnabled: false, operationLogEnabled: false, metricsEnabled: false }
    );

    await app.upload([{ name: 'a.txt', content: 'hello' }]);
    await app.settle();
    assert.equal(rows(app, 'audit_logs'), 0, '默认不写审计');
    assert.equal(rows(app, 'metrics_daily'), 0, '默认不写用量统计');

    const audit = await (await app.request('/api/admin/audit')).json();
    assert.deepEqual(audit.logs, []);
    assert.equal(audit.disabled, true);

    const metrics = await (await app.request('/api/admin/metrics?days=7')).json();
    assert.deepEqual(metrics.series, []);
    assert.equal(metrics.disabled, true);

    const mine = await (await app.request('/api/user/audit')).json();
    assert.equal(mine.disabled, true);
    const myUsage = await (await app.request('/api/user/metrics?days=7')).json();
    assert.equal(myUsage.disabled, true);
});

test('打开用量统计后才开始写，关闭时清空历史', async (t) => {
    const app = await makeApp(t);

    const on = await toggle(app, 'metricsEnabled', true);
    assert.equal(on.status, 200);
    assert.equal((await on.json()).metricsEnabled, true);

    await app.upload([{ name: 'a.txt', content: 'hello' }]);
    await app.settle();
    assert.equal(rows(app, 'metrics_daily'), 1, '开启后上传写 1 行统计');

    const series = (await (await app.request('/api/admin/metrics?days=7')).json()).series;
    assert.equal(series.length > 0, true);

    const off = await (await toggle(app, 'metricsEnabled', false)).json();
    assert.equal(off.metricsEnabled, false);
    assert.equal(off.purgedRows, 1, '关闭时应清空 1 行历史');
    assert.equal(rows(app, 'metrics_daily'), 0);

    // 关闭后行为不变：既不再写，也读不到了
    await app.upload([{ name: 'b.txt', content: 'world' }]);
    await app.settle();
    assert.equal(rows(app, 'metrics_daily'), 0);
    assert.equal((await (await app.request('/api/user/metrics')).json()).disabled, true);
});

test('审计日志 / 操作记录拆开：各自控制读取，共用一张表时不误删', async (t) => {
    const app = await makeApp(t, { auditLogEnabled: true, operationLogEnabled: true });

    await app.json('/api/delete', { id: 999999 }); // 触发一条审计（delete 会记录）
    await app.settle();
    const written = rows(app, 'audit_logs');
    assert.ok(written >= 1, '开启时应写入审计');

    // 两个视图此时都能读到
    assert.equal((await (await app.request('/api/admin/audit')).json()).disabled, undefined);
    assert.equal((await (await app.request('/api/user/audit')).json()).disabled, undefined);

    // 只关「审计日志」：表里还有数据（操作记录仍需要），但管理员视图被关闭
    const offAudit = await (await toggle(app, 'auditLogEnabled', false)).json();
    assert.equal(offAudit.auditLogEnabled, false);
    assert.equal(offAudit.purgedRows, 0, '另一个开关还开着时不能清空共用表');
    assert.equal(rows(app, 'audit_logs'), written, '关审计本身不应再写一条审计（否则“已清空”后马上又冒出一行）');
    assert.equal((await (await app.request('/api/admin/audit')).json()).disabled, true);
    assert.equal((await (await app.request('/api/user/audit')).json()).disabled, undefined);

    // 再把「操作记录」也关掉：两个都关才清空，且清空后必须真的是空的
    const offOps = await (await toggle(app, 'operationLogEnabled', false)).json();
    assert.equal(offOps.purgedRows, written);
    assert.equal(rows(app, 'audit_logs'), 0, '关闭后表里必须真的没有残留行');
    assert.equal((await (await app.request('/api/user/audit')).json()).disabled, true);

    // 都关之后不再写入
    await app.json('/api/delete', { id: 999998 });
    await app.settle();
    assert.equal(rows(app, 'audit_logs'), 0);
});

test('登录会话不受开关影响：登录照常，会话记录还在', async (t) => {
    const app = await makeApp(t);

    const login = await app.anonymous('/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'tester', password: 'password123' }).toString()
    });
    assert.equal(login.status, 302);

    const sessions = await (await app.request('/api/sessions')).json();
    assert.ok(sessions.sessions.length >= 1, '会话记录必须照常保留');
    const token = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.match(token, /^remember_me=/);
});

test('开关只对管理员开放，非法参数被拒绝', async (t) => {
    const app = await createTestApp({
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'plain', password: 'password123', isAdmin: false, session: 'plain-token' }
        ]
    });
    t.after(() => app.d1.close());

    const asPlain = (body) => app.request('/api/admin/recording', {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', cookie: 'remember_me=plain-token' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    assert.equal((await asPlain()).status, 403);
    assert.equal((await asPlain({ flag: 'metricsEnabled', enabled: true })).status, 403);
    assert.equal((await app.anonymous('/api/admin/recording')).status, 401);

    assert.equal((await toggle(app, 'sessionTrackingEnabled', false)).status, 400, '登录会话不可关闭');
    assert.equal((await toggle(app, 'unknownFlag', true)).status, 400);
    assert.equal((await app.json('/api/admin/recording', { flag: 'metricsEnabled', enabled: 'yes' })).status, 400);

    const state = await (await app.request('/api/admin/recording')).json();
    assert.equal(state.metricsEnabled, false, '非法请求不应改动开关');
});
