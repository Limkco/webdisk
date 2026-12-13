import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../src/worker.js';
import { initCrypto } from '../src/crypto.js';

initCrypto('test-secret-0123456789');

// 只需要走到认证中间件即可：没有 Cookie 时，同源请求会返回 401。
// 这样可在不依赖真实 D1 的情况下验证 Origin/CSRF 判断。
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

function post(url, headers = {}) {
    return worker.fetch(new Request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({})
    }), env, ctx);
}

function request(url, method, headers = {}) {
    return worker.fetch(new Request(url, { method, headers }), env, ctx);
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

test('Origin 必须匹配协议和端口，不能只比较主机名', async () => {
    const wrongPort = await post('http://localhost:8788/api/file/save', {
        Origin: 'http://localhost',
        'Sec-Fetch-Site': 'same-site'
    });
    assert.equal(wrongPort.status, 403);

    const wrongScheme = await post('http://localhost:8788/api/file/save', {
        Origin: 'https://localhost:8788',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(wrongScheme.status, 403);
});

test('反向代理请求在可信代理规范化后的请求 URL 上按完整 Origin 放行', async () => {
    const res = await post('https://pan.example.com/api/file/save', {
        Origin: 'https://pan.example.com',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(res.status, 401);
});

test('客户端提供的 X-Forwarded-Host 不能覆盖 Worker 收到的请求 Origin', async () => {
    const res = await post('http://internal.local/api/file/save', {
        Origin: 'https://pan.example.com',
        'X-Forwarded-Host': 'pan.example.com',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(res.status, 403);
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

test('Origin: null 仅在浏览器标记为 same-origin 时放行', async () => {
    const sameOrigin = await post('http://localhost:8788/api/file/save', {
        Origin: 'null',
        'Sec-Fetch-Site': 'same-origin'
    });
    assert.equal(sameOrigin.status, 401, 'same-origin 元数据应通过 CSRF 检查并进入认证中间件');

    for (const site of ['', 'same-site', 'cross-site', 'none']) {
        const headers = { Origin: 'null' };
        if (site) headers['Sec-Fetch-Site'] = site;
        const res = await post('http://localhost:8788/api/file/save', headers);
        assert.equal(res.status, 403, `Origin: null + ${site || '缺少 Fetch Metadata'} 必须被拒绝`);
    }
});

test('Pages 登录表单的 Origin: null + same-origin 元数据进入登录处理器', async () => {
    const res = await worker.fetch(new Request('https://diskweb.pages.dev/login', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Origin: 'null',
            'Sec-Fetch-Site': 'same-origin'
        },
        body: 'username=test&password=redacted&remember=on'
    }), env, ctx);
    assert.equal(res.status, 401, '登录处理器拒绝测试账户，而不是 CSRF 中间件拒绝请求');
});

test('恶意或不完整的非空 Origin 不能通过同源 Fetch Metadata 覆盖', async () => {
    for (const origin of ['http://[invalid-host', 'http://localhost:8788/path']) {
        const res = await post('http://localhost:8788/api/file/save', {
            Origin: origin,
            'Sec-Fetch-Site': 'same-origin'
        });
        assert.equal(res.status, 403, `${origin} 应被拒绝`);
    }
});

test('缺少 Origin 时只接受浏览器标记为 same-origin/none 的请求', async () => {
    for (const site of ['same-origin', 'none']) {
        const res = await post('http://localhost:8788/api/file/save', { 'Sec-Fetch-Site': site });
        assert.equal(res.status, 401, `${site} 应通过 CSRF 检查后进入认证中间件`);
    }

    for (const site of ['same-site', 'cross-site']) {
        const res = await post('http://localhost:8788/api/file/save', { 'Sec-Fetch-Site': site });
        assert.equal(res.status, 403, `${site} 不能代替同源证明`);
    }

    const missingBoth = await post('http://localhost:8788/api/file/save');
    assert.equal(missingBoth.status, 403, '缺少 Origin 和 Fetch Metadata 的写请求必须拒绝');
});

test('没有 Origin/Fetch Metadata 的 WebDAV 客户端仍可进入 Basic 认证', async () => {
    const res = await request('http://localhost:8788/dav/', 'PROPFIND');
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') || '', /^Basic/);
});

test('GET 请求不受 Origin 校验影响', async () => {
    const res = await request('http://localhost:8788/api/file/save', 'GET', { Origin: 'https://evil.example' });
    await assertAllowed(res, 'GET');
});
