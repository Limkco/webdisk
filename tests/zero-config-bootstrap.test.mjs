import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyAccountPassword } from '../src/passwords.js';

import worker from '../src/worker.js';
import { createTestApp } from './helpers/test-app.mjs';
import { createSqliteD1 } from './helpers/sqlite-d1.mjs';

// “零配置启动”回归：
//   1. 不配置 SESSION_SECRET 时自动在 CONFIG_KV 生成并复用密钥（不再直接 500）
//   2. 全新部署直接访问 /（或 /login）会被引导到 /setup，而不是卡在登录页
//   3. /setup 一次 POST 就能建好管理员（自动建表，无需迁移、无需环境变量）
//   4. 已初始化后再访问 /setup 是幂等的，还提供“重置初始密码”兜底

const BASE = 'http://localhost';

function memoryKV(initial = new Map()) {
    const store = new Map(initial);
    return {
        store,
        async get(key) { return store.has(key) ? store.get(key) : null; },
        async put(key, value) { store.set(key, String(value)); },
        async delete(key) { store.delete(key); }
    };
}

async function buildWorkerEnv({ withSecret = true } = {}) {
    const d1 = await createSqliteD1();
    const kv = memoryKV();
    const env = {
        DB: d1,
        CONFIG_KV: kv,
        ASSETS: { fetch: async () => new Response('<html>page</html>', { headers: { 'Content-Type': 'text/html' } }) }
    };
    if (withSecret) env.SESSION_SECRET = 'test-secret-0123456789';
    return { d1, kv, env };
}

function ctx() {
    const pending = [];
    return { pending, waitUntil(p) { pending.push(Promise.resolve(p)); }, passThroughOnException() {} };
}

let ipSeq = 0;
// 限速器是进程内全局状态，测试里给每个请求一个独立的客户端 IP，避免互相干扰
async function call(env, path, init = {}, c = ctx()) {
    const headers = new Headers(init.headers || {});
    const method = String(init.method || 'GET').toUpperCase();
    if (!headers.has('accept')) headers.set('accept', 'text/html');
    if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', `10.1.0.${++ipSeq}`);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers.has('origin')) {
        headers.set('origin', new URL(`${BASE}${path}`).origin);
    }
    const response = await worker.fetch(new Request(`${BASE}${path}`, { ...init, headers }), env, c);
    // Cloudflare keeps waitUntil work alive after the response. In these tests the SQL.js
    // database is closed at teardown, so drain that work first rather than racing DB.close().
    await Promise.allSettled(c.pending);
    return response;
}

// 新语义：GET /setup 只显示表单，必须 POST 才会创建管理员
const createAdmin = (env, body = '') => call(env, '/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body
});

const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;
const silence = () => { console.log = () => {}; console.warn = () => {}; console.error = () => {}; };
const restore = () => { console.log = originalLog; console.warn = originalWarn; console.error = originalError; };

test('未配置 SESSION_SECRET 时自动生成密钥并写入 KV，且跨请求复用', async (t) => {
    const { d1, kv, env } = await buildWorkerEnv({ withSecret: false });
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const res = await call(env, '/setup', { redirect: 'manual' });
    assert.equal(res.status, 200, '缺少 SESSION_SECRET 不应再返回 500');

    const stored = kv.store.get('auto_session_secret');
    assert.match(stored, /^[0-9a-f]{48}$/, '密钥应为 24 字节随机 hex');

    // 第二次请求复用同一个密钥（不会每次重新生成，否则会话会全部失效）
    await call(env, '/setup');
    assert.equal(kv.store.get('auto_session_secret'), stored);
});

test('未配置 SESSION_SECRET 时生成的新密码可以真正登录', async (t) => {
    const { d1, env } = await buildWorkerEnv({ withSecret: false });
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const setup = await call(env, '/setup', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'my-password-123' }) });
    assert.equal(setup.status, 200);
    const html = await setup.text();
    assert.match(html, /my-password-123/, '页面应回显本次设置的初始密码');

    // 登录走表单 POST，成功时 302 到 /
    const login = await call(env, '/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password: 'my-password-123' })
    });
    assert.equal(login.status, 302);
    assert.match(login.headers.get('set-cookie') || '', /remember_me=/);
});

test('/setup refuses short admin passwords, while blank input still generates a strong password', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const tooShort = await createAdmin(env, new URLSearchParams({ password: 'short' }));
    assert.equal(tooShort.status, 400);
    assert.match(await tooShort.text(), /管理员密码至少需要 6 个字符/);
    assert.equal(d1.query('SELECT id FROM users WHERE is_admin = 1').length, 0);

    env.INITIAL_ADMIN_PASSWORD = 'short';
    const invalidEnvironment = await createAdmin(env, new URLSearchParams({ password: 'valid-admin-password' }));
    assert.equal(invalidEnvironment.status, 400);
    assert.match(await invalidEnvironment.text(), /INITIAL_ADMIN_PASSWORD 至少需要 6 个字符/);
    assert.equal(d1.query('SELECT id FROM users WHERE is_admin = 1').length, 0);
    delete env.INITIAL_ADMIN_PASSWORD;

    const created = await createAdmin(env);
    assert.equal(created.status, 200);
    const initialPassword = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(await created.text())?.[1];
    assert.ok(initialPassword);
    const originalHash = d1.query('SELECT password FROM users WHERE username = ?', ['admin'])[0].password;

    const shortReset = await call(env, '/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ currentPassword: initialPassword, password: 'short' })
    });
    assert.equal(shortReset.status, 400);
    assert.equal(d1.query('SELECT password FROM users WHERE username = ?', ['admin'])[0].password, originalHash,
        'a rejected reset must leave the current credential untouched');
});

test('全新部署：直接打开 /login 会被引导到 /setup', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const res = await call(env, '/login', { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/setup');
});

test('/ 在未初始化时重定向到 /setup，初始化后重定向到 /login', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const before = await call(env, '/', { redirect: 'manual' });
    assert.equal(before.status, 302);
    assert.equal(before.headers.get('location'), '/setup');

    const setup = await createAdmin(env);
    assert.equal(setup.status, 200);

    const after = await call(env, '/', { redirect: 'manual' });
    assert.equal(after.status, 302);
    assert.equal(after.headers.get('location'), '/login');

    const login = await call(env, '/login', { redirect: 'manual' });
    assert.equal(login.status, 200, '初始化后登录页正常渲染');
});

test('/setup 自动建表并创建 admin（无需迁移、无需环境变量）', async (t) => {
    const { d1, env } = await buildWorkerEnv({ withSecret: false });
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const res = await createAdmin(env);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /admin/);
    // 随机生成的 16 位密码会在页面里以 <code> 形式出现
    const password = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(html)?.[1];
    assert.ok(password, '页面应展示随机初始密码');

    const user = d1.query('SELECT username, password, is_admin FROM users WHERE username = ?', ['admin'])[0];
    assert.equal(user.is_admin, 1);
    assert.equal(await verifyAccountPassword(password, user.password), true);

    const root = d1.query('SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL', [
        d1.query('SELECT id FROM users WHERE username = ?', ['admin'])[0].id
    ]);
    assert.equal(root.length, 1, '同时创建根目录');
});

test('/setup 已初始化后 GET 幂等；没有凭据时不允许 POST 重置密码', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const first = await createAdmin(env);
    const password = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(await first.text())?.[1];

    const again = await call(env, '/setup');
    assert.equal(again.status, 200, '重复访问不应再返回 403');
    assert.match(await again.text(), /系统已初始化/);

    // 无 SETUP_TOKEN 且不带原密码：不能接管已有实例
    const denied = await createAdmin(env);
    assert.equal(denied.status, 403);

    // 密码错误同样拒绝
    const wrong = await call(env, '/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ currentPassword: 'not-the-password' })
    });
    assert.equal(wrong.status, 403);

    // 带上正确的当前密码：允许重置
    const ok = await call(env, '/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ currentPassword: password, password: 'brand-new-pass' })
    });
    assert.equal(ok.status, 200);
    const login = await call(env, '/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password: 'brand-new-pass' })
    });
    assert.equal(login.status, 302);
});

test('配置 SETUP_TOKEN 后可用 POST /setup 重置初始密码', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    env.SETUP_TOKEN = 'reset-me';
    t.after(() => d1.close());
    silence();
    t.after(restore);

    await call(env, '/setup?token=reset-me', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: ''
    });
    const reset = await call(env, '/setup?token=reset-me', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: ''
    });
    assert.equal(reset.status, 200);
    const password = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(await reset.text())?.[1];
    assert.ok(password, '应展示新的随机密码');

    const login = await call(env, '/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password })
    });
    assert.equal(login.status, 302);
});

test('配置了 SESSION_SECRET 时优先使用它，不写入 KV', async (t) => {
    const webdavFree = await buildWorkerEnv();
    t.after(() => webdavFree.d1.close());
    silence();
    t.after(restore);

    await call(webdavFree.env, '/setup');
    assert.equal(webdavFree.kv.store.get('auto_session_secret'), undefined);
});

test('SETUP_TOKEN 生效时，/setup 需要带 token', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    env.SETUP_TOKEN = 'let-me-in';
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const denied = await call(env, '/setup');
    assert.equal(denied.status, 403);

    const allowed = await call(env, '/setup?token=let-me-in', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: ''
    });
    assert.equal(allowed.status, 200);
    assert.equal(d1.query('SELECT id FROM users WHERE is_admin = 1').length, 1);
});

test('INITIAL_ADMIN_PASSWORD 优先于表单输入', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    env.INITIAL_ADMIN_PASSWORD = 'from-env-123';
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const res = await call(env, '/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: 'from-form-123' })
    });
    assert.match(await res.text(), /from-env-123/);
});

test('初始化流程不影响普通鉴权接口（无 Cookie 仍 401）', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const res = await app.anonymous('/api/items/recent');
    assert.equal(res.status, 401);
});

test('缺少 D1/KV 绑定时返回自助修复页（503），不再是裸 500 报错', async (t) => {
    silence();
    t.after(restore);

    // 什么都不绑：模拟「网页拖拽上传完成，但项目里没有 D1/KV」
    const emptyEnv = { ASSETS: { fetch: async () => new Response('page', { headers: { 'Content-Type': 'text/html' } }) } };
    const page = await call(emptyEnv, '/', { headers: { accept: 'text/html' } });
    assert.equal(page.status, 503);
    const html = await page.text();
    assert.match(html, /Bindings/, '应该提示去 Settings → Bindings');
    assert.match(html, /DB/, '应该点名缺失的 DB');
    assert.match(html, /CONFIG_KV/, '应该点名缺失的 CONFIG_KV');
    assert.match(html, /npm run deploy:pages/, '应该给出自动化命令');

    // API 请求返回结构化 JSON，方便前端提示
    const api = await call(emptyEnv, '/api/items/recent', { headers: { accept: 'application/json' } });
    assert.equal(api.status, 500);
    const payload = await api.json();
    assert.deepEqual(payload.missing.sort(), ['CONFIG_KV', 'DB']);
});

test('只缺一个绑定时，页面只提示缺的那个', async (t) => {
    silence();
    t.after(restore);
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    delete env.CONFIG_KV;

    const res = await call(env, '/', { headers: { accept: 'text/html' } });
    assert.equal(res.status, 503);
    const html = await res.text();
    assert.match(html, /CONFIG_KV/);
    assert.match(html, /还差 1 个绑定/);
});

test('GET /setup 没有副作用：只打开页面不会消耗掉初始化机会', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    // 模拟链接预览 / 扫描器连续访问
    for (let i = 0; i < 3; i++) {
        const res = await call(env, '/setup');
        assert.equal(res.status, 200);
        assert.match(await res.text(), /创建管理员并显示密码/, '仍然应该是创建表单');
    }
    assert.equal(d1.query('SELECT COUNT(*) AS n FROM users')[0].n, 0, 'GET 不应创建任何账号');

    // 真正的初始化仍然可用，并且能拿到密码
    const created = await createAdmin(env);
    const password = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(await created.text())?.[1];
    assert.ok(password, 'POST 后必须给出密码');
});

test('忘了密码可以自助找回：GET 展示重置入口，带当前密码即可换新密码', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const created = await createAdmin(env);
    const password = /<code id="pw">([0-9a-f]{16})<\/code>/.exec(await created.text())?.[1];

    // 页面始终提供入口，并显示状态（管理员数 / 绑定情况）
    const page = await call(env, '/setup');
    const html = await page.text();
    assert.match(html, /忘了 admin 密码/);
    assert.match(html, /管理员 已存在（1 个）/);
    assert.match(html, /D1 ✓/);

    const reset = await call(env, '/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ currentPassword: password, password: 'recovered-pass' })
    });
    assert.equal(reset.status, 200);
    assert.match(await reset.text(), /recovered-pass/);

    const login = await call(env, '/login', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password: 'recovered-pass' })
    });
    assert.equal(login.status, 302);
});

test('GET /setup 支持 JSON：返回初始化状态，方便排查', async (t) => {
    const { d1, env } = await buildWorkerEnv();
    t.after(() => d1.close());
    silence();
    t.after(restore);

    const before = await (await call(env, '/setup', { headers: { accept: 'application/json' } })).json();
    assert.equal(before.initialized, false);
    assert.equal(before.db, true);
    assert.equal(before.kv, true);

    await createAdmin(env);
    const after = await (await call(env, '/setup', { headers: { accept: 'application/json' } })).json();
    assert.equal(after.initialized, true);
    assert.equal(after.adminCount, 1);
});
