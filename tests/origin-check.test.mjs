import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/worker.js';
import { initCrypto } from '../src/crypto.js';

initCrypto('test-secret-0123456789');

// 只需要走到认证中间件即可：没有 Cookie 时返回 401。
// 这样可以在不依赖 D1 的情况下验证 Origin/CSRF 判断是否放行。
// 避免 executeSystemTasks 在测试中打印数据库错误：提供一个空操作的 D1 stub
const emptyStatement = {
    bind() { return this; },
    async run() { return { meta: { changes: 0, last_row_id: 1 } }; },
    async first() { return null; },
    async all() { return { results: [] }; }
};
const fakeDB = { prepare() { return emptyStatement; }, async batch() { return []; } };

const env = {
    DB: fakeDB,
    CONFIG_KV: { async get() { return null; }, async put() {} },
    SESSION_SECRET: 'test-secret-0123456789',
    ASSETS: { fetch: async () => await fetch('data:text/html,page') }
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

function post(url, headers) {
    return worker.fetch(new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({})
    }), env, ctx);
}

async function assertAllowed(res, label) {
    const body = await res.text();
    assert.notEqual(res.status, 403, `${label}: 不应被跨站校验拒绝 (${body})`);
    assert.doesNotMatch(body, /跨站请求被拒绝/);
}

test('同源 Origin + Sec-Fetch-Site: same-origin 放行', async () => {
    const res = await post('http://localhost:8788/api/file/save', {
        Origin: 'http://localhost:8788',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(res.status, 401);
});

test('Origin 省略端口（仅端口不同）仍视为同源', async () => {
    const res = await post('http://localhost:8788/api/file/save', {
        Origin: 'http://localhost'
    });
    assert.equal(res.status, 401);
});

test('反向代理/自定义域名通过 X-Forwarded-Host 放行', async () => {
    const res = await post('http://internal.local/api/file/save', {
        Origin: 'https://pan.example.com',
        'X-Forwarded-Host': 'pan.example.com'
    });
    assert.equal(res.status, 401);
});

test('反向代理下依赖 Sec-Fetch-Site: same-origin 放行', async () => {
    const res = await post('http://internal.local/api/file/save', {
        Origin: 'https://pan.example.com',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(res.status, 401);
});

test('跨站 Origin + Sec-Fetch-Site: cross-site 拒绝', async () => {
    const res = await post('http://localhost:8788/api/file/save', {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site'
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.message, '跨站请求被拒绝');
});

test('跨站 Origin 且无 Fetch Metadata 时拒绝', async () => {
    const res = await post('http://localhost:8788/api/file/save', {
        Origin: 'https://evil.example'
    });
    assert.equal(res.status, 403);
});

test('无 Origin 的 POST（脚本/客户端）放行', async () => {
    const res = await post('http://localhost:8788/api/file/save', {});
    assert.equal(res.status, 401);
});

test('GET 请求不受 Origin 校验影响', async () => {
    const res = await worker.fetch(new Request('http://localhost:8788/api/file/save', {
        headers: { Origin: 'https://evil.example' }
    }), env, ctx);
    await assertAllowed(res, 'GET');
});
