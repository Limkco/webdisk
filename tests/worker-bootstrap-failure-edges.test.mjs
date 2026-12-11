import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createTestApp } from './helpers/test-app.mjs';

const context = { waitUntil() {}, passThroughOnException() {} };

test('automatic session secret failures are retryable and a generated secret is reused', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    app.env.SESSION_SECRET = undefined;

    const originalGet = app.kv.get.bind(app.kv);
    const originalPut = app.kv.put.bind(app.kv);
    let failRead = true;
    let secretReads = 0;
    app.kv.get = async (key, options) => {
        if (key === 'auto_session_secret') {
            secretReads++;
            if (failRead) throw new Error('KV temporarily unavailable');
        }
        return originalGet(key, options);
    };

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        const failedPage = await app.anonymous('/');
        assert.equal(failedPage.status, 500);
        assert.match(await failedPage.text(), /SESSION_SECRET/);

        const failed = await app.anonymous('/api/items/recent');
        assert.equal(failed.status, 500);
        assert.match((await failed.json()).message, /SESSION_SECRET/);
        assert.ok(warnings.some(args => args[0] === '[Security] 自动生成会话密钥失败:'));

        failRead = false;
        const retried = await app.anonymous('/api/public/share/no-such-share');
        assert.equal(retried.status, 404);
        await app.settle();
        const saved = await originalGet('auto_session_secret');
        assert.match(saved, /^[a-f0-9]{48}$/);

        const readsAfterGeneration = secretReads;
        const cached = await app.anonymous('/api/public/share/no-such-share');
        assert.equal(cached.status, 404);
        await app.settle();
        assert.equal(secretReads, readsAfterGeneration, 'same isolate reuses the pending/resolved secret promise');
    } finally {
        app.kv.get = originalGet;
        app.kv.put = originalPut;
        console.warn = originalWarn;
    }
});

test('automatic session secrets reuse valid persisted values and replace short ones', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const env = { ...app.env, SESSION_SECRET: undefined };

    const { default: persistedWorker } = await import('../src/worker.js?persisted-session-secret-test');
    await app.kv.put('auto_session_secret', 'persisted-secret-0123456789');
    const persisted = await persistedWorker.fetch(new Request('https://webdisk.example/api/public/share/missing-persisted'), env, context);
    assert.equal(persisted.status, 404);
    assert.equal(await app.kv.get('auto_session_secret'), 'persisted-secret-0123456789');

    const { default: shortSecretWorker } = await import('../src/worker.js?short-session-secret-test');
    await app.kv.put('auto_session_secret', 'too-short');
    const replaced = await shortSecretWorker.fetch(new Request('https://webdisk.example/api/public/share/missing-short'), env, context);
    assert.equal(replaced.status, 404);
    assert.match(await app.kv.get('auto_session_secret'), /^[a-f0-9]{48}$/);
});

test('a disappearing KV binding prevents session-secret fallback, and setup initialization errors are handled', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { default: isolatedWorker } = await import('../src/worker.js?missing-session-kv-test');
    const env = { ...app.env, SESSION_SECRET: undefined };
    let kvReads = 0;
    Object.defineProperty(env, 'CONFIG_KV', {
        configurable: true,
        get() { kvReads++; return kvReads === 1 ? app.kv : undefined; }
    });
    const response = await isolatedWorker.fetch(new Request('https://webdisk.example/api/public/share/no-kv'), env, context);
    assert.equal(response.status, 500);
    assert.match((await response.json()).message, /SESSION_SECRET/);
    assert.equal(kvReads, 2);

    assert.equal((await app.request('/api/user/me')).status, 200, 'warm the schema cache before injecting setup-only migration failure');
    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    const errors = [];
    app.env.DB.prepare = sql => {
        if (/CREATE TABLE IF NOT EXISTS users/i.test(String(sql))) throw new Error('setup migration unavailable');
        return originalPrepare(sql);
    };
    console.error = (...args) => errors.push(args);
    try {
        const setup = await app.request('/setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'password=initial-admin-password'
        });
        assert.equal(setup.status, 500);
        assert.equal(await setup.text(), '初始化失败，请检查数据库绑定与日志。');
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === 'Setup failed:'));
});

test('login page remains available when installation-state inspection fails unexpectedly', async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        const response = await worker.fetch(new Request('https://webdisk.example/login'), {
            DB: { prepare() { throw new Error('database offline'); } },
            CONFIG_KV: { async get() { return null; }, async put() {} },
            SESSION_SECRET: 'worker-tests-secret-123',
            ASSETS: { async fetch() { return new Response('<html>login</html>', { headers: { 'Content-Type': 'text/html' } }); } }
        }, context);
        assert.equal(response.status, 200);
        assert.match(await response.text(), /login/);
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.some(args => args[0] === '[Setup] 检查初始化状态失败:' && /database offline/.test(args[1])));
});
