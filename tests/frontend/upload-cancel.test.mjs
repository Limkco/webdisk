import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, readPublic, tick } from './helpers.mjs';

async function waitFor(predicate, message, timeoutMs = 5000) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start >= timeoutMs) throw new Error(message);
        await tick(5);
    }
}

async function bootUploadFixture({ post, XMLHttpRequestClass, omitCancelButton = false } = {}) {
    const { window, document, errors } = boot('manager.html', { url: 'http://localhost/view/enc-root' });
    if (omitCancelButton) document.getElementById('taskCancelBtn')?.remove();
    const calls = [];
    const alerts = [];
    window.alert = message => alerts.push(message);
    window.confirm = () => true;
    if (XMLHttpRequestClass) window.XMLHttpRequest = XMLHttpRequestClass;

    window.axios = {
        get: async (url, config) => {
            calls.push(['GET', url, config]);
            if (url.split('?')[0].startsWith('/api/folder/')) {
                return { data: {
                    contents: { folders: [], files: [] },
                    path: [{ id: 1, name: '/', encrypted_id: 'enc-root' }]
                } };
            }
            if (url === '/api/storage/usage') return { data: { used: 0, max: 0 } };
            if (url === '/api/user/me') return { data: { id: 1, username: 'tester', isAdmin: true } };
            if (url === '/api/items/starred' || url === '/api/items/recent') {
                return { data: { files: [], folders: [] } };
            }
            if (url === '/api/tags') return { data: { tags: [] } };
            throw new Error(`unexpected GET ${url}`);
        },
        post: async (url, body, config = {}) => {
            calls.push(['POST', url, body, config]);
            if (post) return post(url, body, config, calls);
            if (url === '/api/file/check') return { data: { exists: false } };
            throw new Error(`unexpected POST ${url}`);
        },
        delete: async url => { throw new Error(`unexpected DELETE ${url}`); }
    };

    await tick(100);
    window.eval(readPublic('manager.js'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    await tick(40);

    const submitFiles = files => {
        Object.defineProperty(document.getElementById('fileInput'), 'files', {
            value: files, configurable: true
        });
        Object.defineProperty(document.getElementById('folderInput'), 'files', {
            value: [], configurable: true
        });
        document.getElementById('uploadForm').dispatchEvent(new window.Event('submit', {
            bubbles: true, cancelable: true
        }));
    };

    return { window, document, errors, alerts, calls, submitFiles };
}

function makeFiles(window, count, size = 1) {
    const bytes = new Uint8Array(size);
    return Array.from({ length: count }, (_, index) => new window.File(
        [bytes], `pressure-${String(index + 1).padStart(4, '0')}.bin`, { type: 'application/octet-stream' }
    ));
}

test('upload stress: 713 files complete with a maximum of three concurrent transfers', async t => {
    const fileCount = 713;
    let active = 0;
    let maxActive = 0;
    let completed = 0;
    let checked = 0;
    const fixture = await bootUploadFixture({
        post: async (url, body) => {
            if (url === '/api/file/check') {
                checked++;
                return { data: { exists: false } };
            }
            if (url.startsWith('/upload?')) {
                active++;
                maxActive = Math.max(maxActive, active);
                const name = body.get('files').name;
                return new Promise(resolve => setTimeout(() => {
                    active--;
                    completed++;
                    resolve({ data: { success: true, results: [{ name, success: true }] } });
                }, 1));
            }
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    // Submit a 713-file batch, matching the queue size visible in the user's report.
    fixture.submitFiles(makeFiles(fixture.window, fileCount));

    await waitFor(() => completed === fileCount, `only ${completed}/${fileCount} uploads completed`);
    assert.equal(checked, fileCount, 'every file should pass the sequential conflict check');
    assert.equal(maxActive, 3, 'the queue should use the configured three concurrent upload workers');
    assert.equal(active, 0);
    assert.equal(fixture.alerts.length, 0);
    assert.equal(fixture.document.getElementById('taskText').textContent, '所有文件上传完成');
    assert.deepEqual(fixture.errors, []);

    const taskBar = fixture.document.getElementById('taskStatusBar');
    await waitFor(() => !taskBar.classList.contains('active'), 'task bar should hide after successful uploads', 4000);
    assert.equal(fixture.document.getElementById('taskCancelBtn').style.display, 'none');
});

test('upload cancel: aborts all in-flight proxy requests and stops the remaining 713-file queue', async t => {
    const fileCount = 713;
    let checked = 0;
    let started = 0;
    let active = 0;
    let maxActive = 0;
    let aborted = 0;
    const fixture = await bootUploadFixture({
        post: async (url, body, config) => {
            if (url === '/api/file/check') {
                checked++;
                return { data: { exists: false } };
            }
            if (url.startsWith('/upload?')) {
                started++;
                active++;
                maxActive = Math.max(maxActive, active);
                return new Promise((resolve, reject) => {
                    const signal = config.signal;
                    assert.ok(signal, 'the proxy upload must carry the batch cancellation signal');
                    const onAbort = () => {
                        active--;
                        aborted++;
                        reject(Object.assign(new Error('aborted'), { name: 'CanceledError', code: 'ERR_CANCELED' }));
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                });
            }
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    const files = makeFiles(fixture.window, fileCount);
    Object.defineProperty(fixture.document.getElementById('fileInput'), 'files', { value: files, configurable: true });
    fixture.document.getElementById('uploadForm').dispatchEvent(new fixture.window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    await waitFor(() => started === 3, 'the first three concurrent uploads did not start');
    const taskBar = fixture.document.getElementById('taskStatusBar');
    const cancelButton = fixture.document.getElementById('taskCancelBtn');
    assert.equal(taskBar.classList.contains('cancelable'), true);
    assert.equal(cancelButton.hidden, false);
    assert.equal(cancelButton.style.display, 'inline-flex');
    assert.equal(cancelButton.querySelector('[data-task-cancel-label]').textContent, '取消');
    assert.equal(checked, fileCount, 'all paths should be planned before concurrent uploads begin');
    assert.equal(maxActive, 3);

    cancelButton.click();
    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('上传已取消'),
        'the cancelled batch did not settle');
    await tick(30);

    assert.equal(aborted, 3, 'all in-flight proxy requests should be aborted');
    assert.equal(active, 0);
    assert.equal(started, 3, 'no queued file may start after cancellation');
    assert.equal(cancelButton.style.display, 'none');
    assert.equal(fixture.alerts.length, 0, 'cancelling should not show a failure alert');
    assert.deepEqual(fixture.errors, []);

    await waitFor(() => !taskBar.classList.contains('active'), 'task bar should hide after cancellation', 4000);
    assert.equal(cancelButton.hidden, true);
});

test('upload cancel during planning aborts the conflict check and does not inspect later files', async t => {
    const fileCount = 713;
    let checked = 0;
    let aborted = false;
    let uploadStarted = false;
    const fixture = await bootUploadFixture({
        post: async (url, body, config) => {
            if (url === '/api/file/check') {
                checked++;
                return new Promise((resolve, reject) => {
                    config.signal.addEventListener('abort', () => {
                        aborted = true;
                        reject(Object.assign(new Error('aborted'), { name: 'CanceledError', code: 'ERR_CANCELED' }));
                    }, { once: true });
                });
            }
            if (url.startsWith('/upload?')) uploadStarted = true;
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    fixture.submitFiles(makeFiles(fixture.window, fileCount));
    await waitFor(() => checked === 1, 'planning did not start the first conflict check');
    fixture.document.getElementById('taskCancelBtn').click();
    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('上传已取消'),
        'planning cancellation did not settle');

    assert.equal(aborted, true, 'the in-flight conflict check should receive the abort signal');
    assert.equal(checked, 1, 'no subsequent file checks should start after cancellation');
    assert.equal(uploadStarted, false);
    assert.equal(fixture.alerts.length, 0);
    assert.deepEqual(fixture.errors, []);
});

test('upload cancel while waiting for a presign response aborts the request without starting storage upload', async t => {
    let presignSignal = null;
    let presignAborted = false;
    let xhrStarted = false;
    class FakeXHR {
        constructor() { this.upload = {}; }
        open() {}
        setRequestHeader() {}
        send() { xhrStarted = true; }
        abort() {}
    }

    const fixture = await bootUploadFixture({
        XMLHttpRequestClass: FakeXHR,
        post: async (url, body, config = {}) => {
            if (url === '/api/file/check') return { data: { exists: false } };
            if (url === '/api/upload/presign') {
                presignSignal = config.signal;
                return new Promise((resolve, reject) => {
                    const onAbort = () => {
                        presignAborted = true;
                        reject(Object.assign(new Error('aborted'), { name: 'CanceledError', code: 'ERR_CANCELED' }));
                    };
                    presignSignal.addEventListener('abort', onAbort, { once: true });
                });
            }
            if (url === '/api/upload/complete') throw new Error('cancelled upload must not be indexed');
            if (url.startsWith('/upload?')) throw new Error('cancelled direct upload must not fall back to proxy');
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    const file = new fixture.window.File([new Uint8Array(4 * 1024 * 1024)], 'presign-pending.bin', {
        type: 'application/octet-stream'
    });
    Object.defineProperty(fixture.document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
    fixture.document.getElementById('uploadForm').dispatchEvent(new fixture.window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    await waitFor(() => presignSignal !== null, 'presign request did not start');
    assert.ok(presignSignal, 'the presign request should receive the batch cancellation signal');
    fixture.document.getElementById('taskCancelBtn').click();
    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('上传已取消'),
        'presign cancellation did not settle');

    assert.equal(presignAborted, true);
    assert.equal(xhrStarted, false, 'storage upload must not begin after presign cancellation');
    assert.equal(fixture.calls.some(call => call[1] === '/api/upload/complete'), false);
    assert.equal(fixture.calls.some(call => call[1].startsWith('/upload?')), false);
    assert.equal(fixture.alerts.length, 0);
    assert.deepEqual(fixture.errors, []);
});

test('upload cancel: aborts a presigned XHR and does not call completion or fall back to proxy', async t => {
    let xhrInstance = null;
    class FakeXHR {
        constructor() {
            this.upload = {};
            xhrInstance = this;
        }
        open(method, url) { this.method = method; this.url = url; }
        setRequestHeader(name, value) { this.headers ??= {}; this.headers[name] = value; }
        send(file) { this.file = file; this.sent = true; }
        abort() {
            this.aborted = true;
            if (this.onabort) this.onabort();
        }
    }

    const fixture = await bootUploadFixture({
        XMLHttpRequestClass: FakeXHR,
        omitCancelButton: true,
        post: async url => {
            if (url === '/api/file/check') return { data: { exists: false } };
            if (url === '/api/upload/presign') return { data: {
                supported: true,
                url: 'https://storage.example.test/signed-upload',
                key: 'uploads/pending.bin', ticket: 'ticket', name: 'pending.bin', size: 4 * 1024 * 1024
            } };
            if (url === '/api/upload/complete') throw new Error('cancelled upload must not be indexed');
            if (url.startsWith('/upload?')) throw new Error('cancelled direct upload must not fall back to proxy');
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    const file = new fixture.window.File([new Uint8Array(4 * 1024 * 1024)], 'pending.bin', {
        type: 'application/octet-stream'
    });
    Object.defineProperty(fixture.document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
    fixture.document.getElementById('uploadForm').dispatchEvent(new fixture.window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    await waitFor(() => xhrInstance?.sent, 'presigned XHR did not start');
    const cancelButton = fixture.document.getElementById('taskCancelBtn');
    assert.equal(cancelButton.hidden, false);
    cancelButton.click();
    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('上传已取消'),
        'presigned upload cancellation did not settle');

    assert.equal(xhrInstance.aborted, true);
    assert.equal(fixture.calls.some(call => call[1] === '/api/upload/complete'), false);
    assert.equal(fixture.calls.some(call => call[1].startsWith('/upload?')), false);
    assert.equal(fixture.alerts.length, 0);
    assert.deepEqual(fixture.errors, []);
});

test('upload cancel: interrupting a retry backoff prevents another attempt', async t => {
    let attempts = 0;
    const fixture = await bootUploadFixture({
        post: async (url) => {
            if (url === '/api/file/check') return { data: { exists: false } };
            if (url.startsWith('/upload?')) {
                attempts++;
                const error = new Error('temporary outage');
                error.response = { status: 503 };
                throw error;
            }
            throw new Error(`unexpected POST ${url}`);
        }
    });
    t.after(() => fixture.window.close());

    const file = new fixture.window.File(['x'], 'retry.bin', { type: 'application/octet-stream' });
    Object.defineProperty(fixture.document.getElementById('fileInput'), 'files', { value: [file], configurable: true });
    fixture.document.getElementById('uploadForm').dispatchEvent(new fixture.window.Event('submit', {
        bubbles: true, cancelable: true
    }));

    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('0.8 秒后重试'),
        'the retry backoff did not start');
    fixture.document.getElementById('taskCancelBtn').click();
    await waitFor(() => fixture.document.getElementById('taskText').textContent.includes('上传已取消'),
        'cancellation did not interrupt the retry backoff');
    await tick(50);

    assert.equal(attempts, 1, 'no retry should occur after cancellation');
    assert.equal(fixture.alerts.length, 0);
    assert.deepEqual(fixture.errors, []);
});
