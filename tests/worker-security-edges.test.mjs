import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { invalidateConfigCache } from '../src/config.js';
import { createTestApp } from './helpers/test-app.mjs';

test('malformed Origin values are safely rejected from URL parsing and endpoints are constrained in CSP', async t => {
    const app = await createTestApp({ config: { s3: { endpoint: 'not a URL' } } });
    t.after(() => app.d1.close());

    const malformedOrigin = await app.json('/api/file/save', { id: 'missing', content: 'x' }, {
        headers: { Origin: 'http://[invalid-host' }
    });
    assert.equal(malformedOrigin.status, 403, 'an unparseable Origin must be rejected, not treated as absent');

    const invalid = await app.request('/api/user/me');
    assert.match(invalid.headers.get('content-security-policy') || '', /connect-src 'self';/);

    await app.kv.put('config', JSON.stringify({ s3: { endpoint: 'ftp://storage.example/bucket' } }));
    const unsupportedProtocol = await app.request('/api/user/me');
    assert.match(unsupportedProtocol.headers.get('content-security-policy') || '', /connect-src 'self';/);

    await app.kv.put('config', JSON.stringify({ s3: { endpoint: 'https://storage.example:9443/bucket' } }));
    const valid = await app.request('/api/user/me');
    assert.match(valid.headers.get('content-security-policy') || '', /connect-src 'self' https:\/\/storage\.example:9443;/);
});

test('blocks same-site/no-Origin simple POSTs from creating a folder', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const context = { waitUntil() {}, passThroughOnException() {} };
    const body = JSON.stringify({ name: 'csrf-regression-no-origin', parentId: app.encryptedRootId });

    for (const metadata of [{}, { 'Sec-Fetch-Site': 'same-site' }]) {
        invalidateConfigCache();
        const request = new Request('http://localhost:4444/api/folder/create', {
            method: 'POST',
            headers: {
                Cookie: 'remember_me=test-token',
                'Content-Type': 'text/plain',
                ...metadata
            },
            body
        });
        const response = await worker.fetch(request, app.env, context);
        assert.equal(response.status, 403, 'an opaque simple request must fail before reaching the mutating route');
        assert.equal((await response.json()).message, '跨站请求被拒绝');
    }

    const created = await app.db.get(
        'SELECT id FROM folders WHERE user_id = ? AND name = ?',
        [app.accounts.tester.id, 'csrf-regression-no-origin']
    );
    assert.equal(created, null, 'the authenticated session must not create a folder through a cross-origin simple POST');
});
