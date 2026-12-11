import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

globalThis.__ASSET_VERSION__ = 'worker-version-test';
const { default: worker } = await import('../src/worker.js?worker-assets-version-test');
delete globalThis.__ASSET_VERSION__;

const context = { waitUntil() {}, passThroughOnException() {} };

test('HTML page responses preserve request query and fingerprint local script/style assets', async () => {
    const requests = [];
    const response = await worker.fetch(new Request('https://webdisk.example/login?source=preview'), {
        SESSION_SECRET: 'worker-tests-secret-123',
        ASSETS: {
            async fetch(request) {
                requests.push(new URL(request.url));
                return new Response(
                    '<script src="/manager.js"></script><script src="/theme.js?mode=dark"></script>' +
                    '<link href="/manager.css">',
                    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=10' } }
                );
            }
        }
    }, context);

    assert.equal(response.status, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].pathname, '/login');
    assert.equal(requests[0].search, '?source=preview');
    const html = await response.text();
    assert.match(html, /manager\.js\?v=worker-version-test/);
    assert.match(html, /theme\.js\?mode=dark&v=worker-version-test/);
    assert.match(html, /manager\.css\?v=worker-version-test/);
    assert.equal(response.headers.get('cache-control'), 'no-cache');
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
