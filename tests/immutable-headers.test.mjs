import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/worker.js';
import { initCrypto } from '../src/crypto.js';
import { createTestApp } from './helpers/test-app.mjs';

initCrypto('test-secret-0123456789');

// 模拟 Cloudflare Pages 的 ASSETS 绑定：fetch() 返回的 Response headers 是只读的。
// 旧实现把该 Response 直接交给 Hono，安全头中间件再 headers.set() 会抛
// "Can't modify immutable headers"，导致 /login、/view 等页面 500。
const immutableAssets = {
    fetch: async () => await fetch('data:text/html,<html><body>page</body></html>')
};

const env = {
    ASSETS: immutableAssets,
    SESSION_SECRET: 'test-secret-0123456789'
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

const request = (path) => worker.fetch(new Request(`http://localhost${path}`), env, ctx);

async function authenticatedApp(t) {
    const app = await createTestApp({ env: { ASSETS: immutableAssets } });
    t.after(() => app.d1.close());
    return app;
}

test('ASSETS 返回只读 headers 时 /login 仍返回 200', async () => {
    const res = await request('/login');
    const body = await res.text();

    assert.equal(res.status, 200);
    assert.match(body, /page/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
});

test('ASSETS 返回只读 headers 时 authenticated /admin 仍返回 200', async t => {
    const app = await authenticatedApp(t);
    const res = await app.request('/admin');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
});

test('ASSETS 返回只读 headers 时 authenticated /view/* 仍返回 200', async t => {
    const app = await authenticatedApp(t);
    const res = await app.request('/view/anything');
    assert.equal(res.status, 200);
});
