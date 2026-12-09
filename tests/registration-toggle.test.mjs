import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp } from './helpers/test-app.mjs';

// 管理面板里的「开放自由注册」开关：
//   - 默认关闭：不配置环境变量、不动开关时，匿名注册被拒绝
//   - 面板打开后立即生效（不用改环境变量、不用重新部署）
//   - 面板关闭后立即恢复拒绝，且会覆盖环境变量 ALLOW_REGISTRATION=true
//   - 只有管理员能读写这个开关

const form = (app, path, data, ip = '10.9.0.1') => app.anonymous(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
    body: new URLSearchParams(data).toString()
});

const register = (app, username, ip) => form(app, '/register', { username, password: 'password123' }, ip);
const userCount = (app, username) => app.d1.query(
    `SELECT COUNT(*) AS n FROM users WHERE username = '${username}'`
)[0].n;

test('开放注册默认关闭：无环境变量、无邀请码时拒绝注册', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());

    const state = await (await app.request('/api/admin/registration')).json();
    assert.deepEqual(
        { allowRegistration: state.allowRegistration, explicit: state.explicit },
        { allowRegistration: false, explicit: false }
    );

    const res = await register(app, 'nobody', '10.9.0.2');
    assert.equal(res.status, 403);
    assert.equal(userCount(app, 'nobody'), 0);
});

test('面板打开开关后立即可以注册，关闭后立即回到拒绝', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());

    const opened = await app.json('/api/admin/registration', { allowRegistration: true });
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).allowRegistration, true);

    // 开关是持久化的，重新读回来还是 true
    const state = await (await app.request('/api/admin/registration')).json();
    assert.equal(state.allowRegistration, true);
    assert.equal(state.explicit, true);

    const ok = await register(app, 'opened', '10.9.0.3');
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), '/login?registered=true');
    assert.equal(userCount(app, 'opened'), 1);

    const closed = await app.json('/api/admin/registration', { allowRegistration: false });
    assert.equal((await closed.json()).allowRegistration, false);

    const denied = await register(app, 'blocked', '10.9.0.3');
    assert.equal(denied.status, 403);
    assert.equal(userCount(app, 'blocked'), 0);

    // 关着开关时邀请码依然可用（不是把注册彻底堵死）
    const created = await (await app.json('/api/admin/invites', { maxUses: 1, expiresInDays: 7 })).json();
    const invited = await form(app, '/register', {
        username: 'invited',
        password: 'password123',
        inviteCode: created.invite.code
    }, '10.9.0.3');
    assert.equal(invited.status, 302);
    assert.equal(userCount(app, 'invited'), 1);
});

test('面板开关优先于环境变量 ALLOW_REGISTRATION', async (t) => {
    const app = await createTestApp({ env: { ALLOW_REGISTRATION: 'true' } });
    t.after(() => app.d1.close());

    // 没在面板上存过值时，沿用环境变量（向后兼容老部署）
    const initial = await (await app.request('/api/admin/registration')).json();
    assert.equal(initial.allowRegistration, true);
    assert.equal(initial.explicit, false);
    assert.equal(initial.envDefault, true);

    // 面板显式关闭后，环境变量的 true 不再生效
    await app.json('/api/admin/registration', { allowRegistration: false });
    const denied = await register(app, 'envblocked', '10.9.0.4');
    assert.equal(denied.status, 403);
    assert.equal(userCount(app, 'envblocked'), 0);

    // 面板再打开，照常放行
    await app.json('/api/admin/registration', { allowRegistration: true });
    const ok = await register(app, 'envopen', '10.9.0.4');
    assert.equal(ok.status, 302);
});

test('注册开关只对管理员开放，且拒绝非布尔值', async (t) => {
    const app = await createTestApp({
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'plain', password: 'password123', isAdmin: false, session: 'plain-token' }
        ]
    });
    t.after(() => app.d1.close());

    const asUser = (path, body) => app.request(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', cookie: 'remember_me=plain-token' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });

    assert.equal((await asUser('/api/admin/registration')).status, 403);
    assert.equal((await asUser('/api/admin/registration', { allowRegistration: true })).status, 403);
    // 未登录直接 401；非管理员 403。两者都不能读到开关
    assert.equal((await app.anonymous('/api/admin/registration')).status, 401);

    // 开关没被越权请求改动
    const state = await (await app.request('/api/admin/registration')).json();
    assert.equal(state.allowRegistration, false);

    const invalid = await app.json('/api/admin/registration', { allowRegistration: 'yes' });
    assert.equal(invalid.status, 400);
    assert.equal((await (await app.request('/api/admin/registration')).json()).allowRegistration, false);
});

test('切换开关会写入审计日志', async (t) => {
    // 审计默认关闭，显式打开后再验证「切换开关会留下审计」
    const app = await createTestApp({ config: { auditLogEnabled: true } });
    t.after(() => app.d1.close());

    await app.json('/api/admin/registration', { allowRegistration: true });
    await app.settle();

    const rows = app.d1.query(`SELECT action, target FROM audit_logs WHERE action = 'registration_toggle'`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'open');
});
