import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

globalThis.__ASSET_VERSION__ = 'worker-version-test';
const { default: worker } = await import('../src/worker.js?worker-assets-version-test');
delete globalThis.__ASSET_VERSION__;

const context = { waitUntil() {}, passThroughOnException() {} };

test('HTML page responses preserve request query and fingerprint local script/style assets', async () => {
    const requests = [];
    const assetHtml = '<script src="/manager.js"></script><script src="/theme.js?mode=dark"></script>' +
        '<link href="/manager.css">';
    const assets = {
        async fetch(request) {
            requests.push(request);
            return new Response(assetHtml, {
                headers: {
                    'Content-Type': 'text/html; charset=utf-8',
                    'Cache-Control': 'public, max-age=10',
                    ETag: '"origin-html-etag"',
                    'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
                    'Content-Length': String(new TextEncoder().encode(assetHtml).byteLength)
                }
            });
        }
    };
    const response = await worker.fetch(new Request('https://webdisk.example/login?source=preview'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: assets
    }, context);

    assert.equal(response.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].url).pathname, '/login');
    assert.equal(new URL(requests[0].url).search, '?source=preview');
    const html = await response.text();
    assert.match(html, /manager\.js\?v=worker-version-test/);
    assert.match(html, /theme\.js\?mode=dark&v=worker-version-test/);
    assert.match(html, /manager\.css\?v=worker-version-test/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
    const transformedEtag = response.headers.get('etag');
    assert.match(transformedEtag || '', /^W\/"html-[0-9a-f]{64}"$/);
    assert.notEqual(transformedEtag, '"origin-html-etag"', '重写后的 HTML 不能沿用静态源文件 ETag');
    assert.equal(response.headers.get('last-modified'), null, '源文件时间戳不能验证改写后的 HTML');
    assert.equal(Number(response.headers.get('content-length')), new TextEncoder().encode(html).byteLength);

    const cached = await worker.fetch(new Request('https://webdisk.example/login?source=preview', {
        headers: { 'If-None-Match': transformedEtag }
    }), { SESSION_SECRET: 'worker-tests-secret-123', ASSETS: assets }, context);
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('etag'), transformedEtag);
    assert.equal(cached.headers.get('content-length'), null);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers.get('if-none-match'), null,
        '底层 ASSETS 不应拿原始 HTML ETag 抢先返回 304');

    globalThis.__ASSET_VERSION__ = 'worker-version-test-next';
    const { default: nextWorker } = await import('../src/worker.js?worker-assets-version-next');
    delete globalThis.__ASSET_VERSION__;
    const refreshed = await nextWorker.fetch(new Request('https://webdisk.example/login?source=preview', {
        headers: { 'If-None-Match': transformedEtag }
    }), { SESSION_SECRET: 'worker-tests-secret-123', ASSETS: assets }, context);
    assert.equal(refreshed.status, 200, '部署新资源指纹后不能把旧 HTML 误判为未修改');
    assert.match(await refreshed.text(), /manager\.js\?v=worker-version-test-next/);
    assert.notEqual(refreshed.headers.get('etag'), transformedEtag);
});

test('static assets get safe caching defaults and a failed HTML normalization falls back to ASSETS', async () => {
    const staticResponse = await worker.fetch(new Request('https://webdisk.example/manager.js'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: { async fetch() { return new Response('bundle'); } }
    }, context);
    assert.equal(staticResponse.status, 200);
    assert.equal(staticResponse.headers.get('cache-control'), 'public, max-age=3600');

    const immutableResponse = await worker.fetch(new Request('https://webdisk.example/manager.js?v=abc'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: { async fetch() { return new Response('bundle'); } }
    }, context);
    assert.equal(immutableResponse.headers.get('cache-control'), 'public, max-age=31536000, immutable');

    let fetches = 0;
    const fallback = await worker.fetch(new Request('https://webdisk.example/login'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: { async fetch() {
            fetches++;
            return new Response('not HTML', { headers: { 'Content-Type': 'text/plain' } });
        } }
    }, context);
    assert.equal(fallback.status, 200);
    assert.equal(await fallback.text(), 'not HTML');
    assert.equal(fetches, 2, 'non-HTML content bypasses normalization and is fetched through the fallback');

    let notFoundFetches = 0;
    const notFound = await worker.fetch(new Request('https://webdisk.example/login'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: { async fetch() {
            notFoundFetches++;
            return new Response('missing', { status: 404, headers: { 'Content-Type': 'text/html' } });
        } }
    }, context);
    assert.equal(notFound.status, 404);
    assert.equal(await notFound.text(), 'missing');
    assert.equal(notFoundFetches, 2, 'non-success HTML responses are not rewritten or cached as app HTML');

    globalThis.__ASSET_VERSION__ = 'dev';
    const { default: unversionedWorker } = await import('../src/worker.js?worker-assets-dev-test');
    delete globalThis.__ASSET_VERSION__;
    const unversioned = await unversionedWorker.fetch(new Request('https://webdisk.example/login'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: { async fetch() {
            return new Response('<script src="/manager.js"></script>', {
                headers: { 'Content-Type': 'text/html' }
            });
        } }
    }, context);
    assert.doesNotMatch(await unversioned.text(), /manager\.js\?v=/);

    const app = await createTestApp({ config: {} });
    app.env.ASSETS = undefined;
    try {
        const noAssets = await app.request('/login');
        assert.equal(noAssets.status, 500);
        assert.match(await noAssets.text(), /ASSETS binding not found/);
    } finally {
        await app.d1.close();
    }
});
