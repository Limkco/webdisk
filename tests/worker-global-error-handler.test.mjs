import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('global error handler returns schema guidance for APIs and a generic page for browser routes', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    assert.equal((await app.request('/api/user/me')).status, 200, 'initialize schema and session before injecting a query failure');

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    const originalError = console.error;
    const errors = [];
    let failure = 'no such column: legacy_column';
    app.env.DB.prepare = (sql) => {
        if (/FROM folders/i.test(String(sql))) throw new Error(failure);
        return originalPrepare(sql);
    };
    const fakeCrypto = Object.create(globalThis.crypto);
    Object.defineProperty(fakeCrypto, 'randomUUID', { value: undefined, configurable: true });
    Object.defineProperty(globalThis, 'crypto', {
        configurable: true, enumerable: originalCrypto.enumerable, writable: true, value: fakeCrypto
    });
    console.error = (...args) => errors.push(args);
    try {
        const api = await app.request('/api/folders');
        assert.equal(api.status, 500);
        const apiBody = await api.json();
        assert.equal(apiBody.success, false);
        assert.equal(apiBody.message, '数据库结构不匹配，请联系管理员执行数据库迁移。');
        assert.match(apiBody.requestId, /^\d{8}$/);

        failure = 'database temporarily unavailable';
        const genericApi = await app.request('/api/folders');
        assert.equal(genericApi.status, 500);
        assert.equal((await genericApi.json()).message, '服务器内部错误');

        const page = await app.request('/');
        assert.equal(page.status, 500);
        assert.match(await page.text(), /系统错误（请求号 \d{8}）/);
    } finally {
        app.env.DB.prepare = originalPrepare;
        Object.defineProperty(globalThis, 'crypto', originalCrypto);
        console.error = originalError;
    }
    assert.equal(errors.filter(args => String(args[0]).includes('[FATAL')).length, 3);
});
