import test from 'node:test';
import assert from 'node:assert/strict';

import { startFakeS3 } from '../helpers/fake-s3.mjs';
import { createTestApp } from '../helpers/test-app.mjs';
import { boot, readPublic, tick } from './helpers.mjs';

test('manager direct upload performs a CORS preflight, PUTs the exact body, and completes against S3', async t => {
    const s3 = await startFakeS3({ cors: true });
    t.after(() => s3.server.close());

    const app = await createTestApp({ config: {
        storages: [{
            id: 'browser-s3', type: 's3', name: 'Browser S3', enabled: true,
            config: {
                endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto',
                accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key'
            }
        }],
        defaultStorageId: 'browser-s3'
    } });
    t.after(() => app.d1.close());

    const encryptedRootId = app.encryptId(app.accounts.tester.rootId);
    const { window, document, errors } = boot('manager.html', {
        url: `http://localhost:3000/view/${encryptedRootId}`
    });
    t.after(() => window.close());
    window.alert = message => { throw new Error(`unexpected upload alert: ${message}`); };

    const apiCalls = [];
    let resolveComplete;
    const completed = new Promise(resolve => { resolveComplete = resolve; });
    const get = async url => {
        apiCalls.push(['GET', url]);
        const route = url.split('?')[0];
        if (route.startsWith('/api/folder/')) {
            return { data: {
                contents: { folders: [], files: [] },
                path: [{ id: app.accounts.tester.rootId, name: '/', encrypted_id: encryptedRootId }]
            } };
        }
        if (route === '/api/storage/usage') return { data: { max: 0, used: 0 } };
        if (route === '/api/user/me') return { data: { id: app.accounts.tester.id, username: 'tester', isAdmin: true } };
        throw new Error(`unexpected GET ${url}`);
    };
    const post = async (url, body) => {
        apiCalls.push(['POST', url, body]);
        if (url === '/api/file/check') return { data: { exists: false } };
        if (url === '/upload') throw new Error('direct upload unexpectedly fell back to the Worker proxy');
        if (url === '/api/upload/presign' || url === '/api/upload/complete') {
            const response = await app.json(url, body);
            const data = await response.json();
            if (!response.ok) {
                const error = new Error(data.message || `HTTP ${response.status}`);
                error.response = { status: response.status, data };
                throw error;
            }
            if (url.endsWith('/complete')) resolveComplete({ status: response.status, data });
            return { status: response.status, data };
        }
        throw new Error(`unexpected POST ${url}`);
    };
    window.axios = { get, post, delete: async url => { throw new Error(`unexpected DELETE ${url}`); } };

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(50);

    const size = 4 * 1024 * 1024;
    const file = new window.File([new Uint8Array(size)], 'cors-check.bin', { type: 'application/octet-stream' });
    Object.defineProperty(document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
    Object.defineProperty(document.getElementById('folderInput'), 'files', { value: [], configurable: true });
    document.getElementById('uploadForm').dispatchEvent(new window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    let completionTimeout;
    const completion = await Promise.race([
        completed,
        new Promise((_, reject) => {
            completionTimeout = setTimeout(() => reject(new Error('timed out waiting for the presigned upload completion')), 8000);
        })
    ]);
    clearTimeout(completionTimeout);
    assert.equal(completion.status, 200, JSON.stringify(completion.data));
    assert.equal(completion.data.success, true);

    const presignCall = apiCalls.find(call => call[0] === 'POST' && call[1] === '/api/upload/presign');
    assert.ok(presignCall, 'the frontend should request a signed upload URL');
    assert.equal(presignCall[2].size, size);
    assert.equal(presignCall[2].fileName, 'cors-check.bin');

    const preflight = s3.requests.find(request => request.method === 'OPTIONS');
    const put = s3.requests.find(request => request.method === 'PUT');
    const head = s3.requests.find(request => request.method === 'HEAD');
    assert.ok(preflight, 'cross-origin PUT with upload progress must send an OPTIONS preflight');
    assert.equal(preflight.headers.origin, 'http://localhost:3000');
    assert.equal(preflight.headers['access-control-request-method'], 'PUT');
    assert.ok(put, 'the browser-like XHR should send the object only after preflight succeeds');
    assert.equal(put.headers.origin, 'http://localhost:3000');
    assert.equal(put.headers['content-type'], 'application/octet-stream');
    assert.equal(Number(put.headers['content-length']), size);
    assert.equal(put.body.length, size);
    assert.ok(head, 'completion must HEAD the object and verify the stored size');
    assert.equal(apiCalls.some(call => call[0] === 'POST' && call[1] === '/upload'), false);

    const fileRow = await app.db.get(
        'SELECT fileName, size, storage_id, storage_type FROM files WHERE fileName = ?', ['cors-check.bin']
    );
    assert.deepEqual(fileRow, {
        fileName: 'cors-check.bin', size, storage_id: 'browser-s3', storage_type: 's3'
    });
    assert.deepEqual(errors, []);
});

test('manager falls back to the proxy when the S3 CORS preflight is rejected', async t => {
    const s3 = await startFakeS3();
    t.after(() => s3.server.close());
    const app = await createTestApp({ config: {
        storages: [{
            id: 'blocked-s3', type: 's3', name: 'Blocked S3', enabled: true,
            config: {
                endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto',
                accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key'
            }
        }],
        defaultStorageId: 'blocked-s3'
    } });
    t.after(() => app.d1.close());

    const encryptedRootId = app.encryptId(app.accounts.tester.rootId);
    const { window, document, errors } = boot('manager.html', {
        url: `http://localhost:3000/view/${encryptedRootId}`
    });
    t.after(() => window.close());
    window.alert = message => { throw new Error(`unexpected upload alert: ${message}`); };
    // Retry backoff is irrelevant to this CORS behavior test; preserve async ordering but avoid waiting seconds.
    window.setTimeout = (callback, ...args) => globalThis.setTimeout(callback, 0, ...args);

    let resolveProxy;
    const proxyCalled = new Promise(resolve => { resolveProxy = resolve; });
    const apiCalls = [];
    const get = async url => {
        apiCalls.push(['GET', url]);
        if (url.split('?')[0].startsWith('/api/folder/')) {
            return { data: {
                contents: { folders: [], files: [] },
                path: [{ id: app.accounts.tester.rootId, name: '/', encrypted_id: encryptedRootId }]
            } };
        }
        if (url === '/api/storage/usage') return { data: { max: 0, used: 0 } };
        if (url === '/api/user/me') return { data: { id: app.accounts.tester.id, username: 'tester', isAdmin: true } };
        throw new Error(`unexpected GET ${url}`);
    };
    const post = async (url, body) => {
        apiCalls.push(['POST', url, body]);
        if (url === '/api/file/check') return { data: { exists: false } };
        if (url === '/api/upload/presign') {
            const response = await app.json(url, body);
            const data = await response.json();
            if (!response.ok) {
                const error = new Error(data.message || `HTTP ${response.status}`);
                error.response = { status: response.status, data };
                throw error;
            }
            return { status: response.status, data };
        }
        if (url.startsWith('/upload?')) {
            resolveProxy({ url, body });
            return { data: { success: true, results: [{ name: 'cors-denied.bin', success: true }] } };
        }
        if (url === '/api/upload/complete') throw new Error('CORS-rejected direct upload must not be completed');
        throw new Error(`unexpected POST ${url}`);
    };
    window.axios = { get, post, delete: async url => { throw new Error(`unexpected DELETE ${url}`); } };

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(50);
    const file = new window.File([new Uint8Array(4 * 1024 * 1024)], 'cors-denied.bin', {
        type: 'application/octet-stream'
    });
    Object.defineProperty(document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
    Object.defineProperty(document.getElementById('folderInput'), 'files', { value: [], configurable: true });
    document.getElementById('uploadForm').dispatchEvent(new window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    let proxyTimeout;
    const proxy = await Promise.race([
        proxyCalled,
        new Promise((_, reject) => {
            proxyTimeout = setTimeout(() => reject(new Error('timed out waiting for proxy fallback')), 5000);
        })
    ]);
    clearTimeout(proxyTimeout);
    assert.match(proxy.url, /^\/upload\?/);
    assert.ok(proxy.body instanceof window.FormData);
    assert.ok(s3.requests.some(request => request.method === 'OPTIONS'), 'the failed cross-origin request should be an OPTIONS preflight');
    assert.equal(s3.requests.some(request => request.method === 'PUT'), false, 'the object PUT must not be sent after a rejected preflight');
    assert.equal(apiCalls.some(call => call[0] === 'POST' && call[1] === '/api/upload/complete'), false);
    await tick(50); // let executeUpload finish after the stubbed proxy response
    assert.ok(errors.length > 0, 'the simulated browser should report the rejected CORS preflight');
    assert.ok(errors.every(error => error.includes('Response for preflight has invalid HTTP status code 403')),
        'only the intentional CORS rejection should reach jsdom diagnostics');
});
