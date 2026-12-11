import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('malformed Origin values are safely rejected from URL parsing and endpoints are constrained in CSP', async t => {
    const app = await createTestApp({ config: { s3: { endpoint: 'not a URL' } } });
    t.after(() => app.d1.close());

    const malformedOrigin = await app.json('/api/file/save', { id: 'missing', content: 'x' }, {
        headers: { Origin: 'http://[invalid-host' }
    });
    assert.notEqual(malformedOrigin.status, 403, 'an unparseable Origin is treated like an omitted Origin');

    const invalid = await app.request('/api/user/me');
    assert.match(invalid.headers.get('content-security-policy') || '', /connect-src 'self';/);

    await app.kv.put('config', JSON.stringify({ s3: { endpoint: 'ftp://storage.example/bucket' } }));
    const unsupportedProtocol = await app.request('/api/user/me');
    assert.match(unsupportedProtocol.headers.get('content-security-policy') || '', /connect-src 'self';/);

    await app.kv.put('config', JSON.stringify({ s3: { endpoint: 'https://storage.example:9443/bucket' } }));
    const valid = await app.request('/api/user/me');
    assert.match(valid.headers.get('content-security-policy') || '', /connect-src 'self' https:\/\/storage\.example:9443;/);
});
