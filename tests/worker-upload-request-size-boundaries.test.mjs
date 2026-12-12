import test from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import worker from '../src/worker.js';
import { invalidateConfigCache } from '../src/config.js';
import { createTestApp } from './helpers/test-app.mjs';

function requestWithFormData(app, formData) {
    invalidateConfigCache();
    const request = new Request(`http://localhost/upload?folderId=${app.folderId}`, {
        method: 'POST', headers: { Cookie: 'remember_me=test-token', Origin: 'http://localhost' }
    });
    Object.defineProperty(request, 'formData', { value: async () => formData });
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    return worker.fetch(request, app.env, ctx);
}

async function oversizedUploadRequest(app) {
    invalidateConfigCache();
    let formDataCalls = 0;
    const request = new Request(`http://localhost/upload?folderId=${app.folderId}`, {
        method: 'POST',
        headers: {
            Cookie: 'remember_me=test-token',
            Origin: 'http://localhost',
            'Content-Type': 'multipart/form-data; boundary=test',
            'Content-Length': String(96 * 1024 * 1024 + 1)
        },
        body: 'x'
    });
    Object.defineProperty(request, 'formData', { value: async () => { formDataCalls++; return new FormData(); } });
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    return { response: await worker.fetch(request, app.env, ctx), get formDataCalls() { return formDataCalls; } };
}

test('upload route rejects an oversized request without allocating a 95 MB payload and catches malformed iterators', async t => {
    const app = await createTestApp({ config: {
        storageMode: 'webdav', webdav: { endpoint: 'https://upload-size.invalid' }
    } });
    t.after(() => app.d1.close());

    const oversizedRequest = await oversizedUploadRequest(app);
    assert.equal(oversizedRequest.response.status, 413, 'an oversized multipart request must be rejected at the stream boundary');
    assert.equal(oversizedRequest.formDataCalls, 0, 'the oversized body must not reach FormData parsing');

    const file = new File(['x'], 'large.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: 95 * 1024 * 1024 + 1 });
    assert.ok(file instanceof File);
    const oversized = await requestWithFormData(app, {
        entries: () => [['files', file]][Symbol.iterator]()
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).message, '单次上传总大小不能超过 95 MB，请分批上传');

    const originalError = console.error;
    console.error = () => {};
    try {
        const malformed = await requestWithFormData(app, {
            entries() { throw new Error('malformed form iterator'); }
        });
        assert.equal(malformed.status, 500);
        assert.equal((await malformed.json()).message, '上传失败');
    } finally {
        console.error = originalError;
    }
});
