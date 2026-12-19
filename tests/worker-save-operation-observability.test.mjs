import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import worker from '../src/worker.js';
import '../src/node/storage.js';
import { LocalStorage } from '../src/node/local-storage.js';
import { R2Storage } from '../src/storage/r2.js';
import { S3Storage } from '../src/storage/s3.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { startFakeS3 } from './helpers/fake-s3.mjs';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const TEST_OPERATION_ID = '22222222-2222-4222-8222-222222222222';

async function createSavedWebDAVFile(app, name = 'operation-status.txt') {
    const uploaded = await app.upload([{ name, content: 'before' }]);
    assert.equal(uploaded.status, 200, await uploaded.clone().text());
    return app.db.get(
        'SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files WHERE fileName = ? ORDER BY id DESC LIMIT 1',
        [name]
    );
}

function fakeR2Bucket() {
    const objects = new Map();
    return {
        objects,
        async put(key, value, options = {}) {
            if (options.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
            const body = Buffer.from(await value.arrayBuffer());
            const object = {
                body,
                httpMetadata: options.httpMetadata || {},
                uploaded: new Date(),
                httpEtag: `"probe-${crypto.randomUUID()}"`
            };
            objects.set(key, object);
            return { key, size: body.length, uploaded: object.uploaded, httpMetadata: object.httpMetadata };
        },
        async get(key) {
            const object = objects.get(key);
            return object ? {
                body: new Response(object.body).body,
                size: object.body.length,
                uploaded: object.uploaded,
                httpEtag: object.httpEtag,
                httpMetadata: object.httpMetadata,
                range: null
            } : null;
        },
        async head(key) {
            const object = objects.get(key);
            return object ? { size: object.body.length, httpMetadata: object.httpMetadata, uploaded: object.uploaded } : null;
        },
        async delete(keys) {
            for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
        },
        async list({ prefix = '' } = {}) {
            return {
                objects: [...objects.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, object]) => ({
                    key, size: object.body.length, uploaded: object.uploaded
                })),
                truncated: false
            };
        }
    };
}

test('save responses are replay-safe and operation status is visible only to its owner', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } },
        users: [
            { username: 'tester', isAdmin: true, session: 'test-token' },
            { username: 'alice', session: 'alice-token' }
        ]
    });
    t.after(() => app.d1.close());

    const file = await createSavedWebDAVFile(app);
    const response = await app.save(file.message_id, 'after', TEST_OPERATION_ID);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.operationId, TEST_OPERATION_ID);
    assert.equal(body.state, 'committed');

    const replay = await app.save(file.message_id, 'after', TEST_OPERATION_ID);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal((await replay.json()).operationId, TEST_OPERATION_ID);
    const differentContent = await app.save(file.message_id, 'not the same bytes', TEST_OPERATION_ID);
    assert.equal(differentContent.status, 409);

    const ownStatusResponse = await app.request(`/api/file/save/status/${TEST_OPERATION_ID}`);
    assert.equal(ownStatusResponse.status, 200);
    const ownStatus = await ownStatusResponse.json();
    assert.equal(ownStatus.state, 'committed');
    assert.equal(ownStatus.operationId, TEST_OPERATION_ID);
    assert.equal(ownStatus.resolved, true);
    assert.ok(ownStatus.etag);

    const otherUserStatus = await app.request(`/api/file/save/status/${TEST_OPERATION_ID}`, {
        headers: { cookie: 'remember_me=alice-token' }
    });
    assert.equal(otherUserStatus.status, 404, 'a different user must not learn whether the operation exists');
    const otherUserAdminList = await app.request('/api/admin/file-save-operations', {
        headers: { cookie: 'remember_me=alice-token' }
    });
    assert.equal(otherUserAdminList.status, 403);
});

test('uncertain operations remain visible until acknowledged and then follow the 30-day cleanup policy', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } }
    });
    t.after(() => app.d1.close());

    const file = await createSavedWebDAVFile(app, 'uncertain-status.txt');
    const saved = await app.save(file.message_id, 'committed before test state change', TEST_OPERATION_ID);
    assert.equal(saved.status, 200, await saved.clone().text());
    await app.settle();

    await app.db.run(
        `UPDATE file_save_operations
         SET state = 'uncertain', active_key = NULL, storage_type = 'telegram', lease_until = 0,
             last_error = 'Telegram response was lost; operation ID should be searched manually.',
             updated_at = ?
         WHERE operation_id = ?`,
        [Date.now() - 31 * 24 * 60 * 60 * 1000, TEST_OPERATION_ID]
    );

    const monitorResponse = await app.request('/api/admin/file-save-operations?limit=20');
    assert.equal(monitorResponse.status, 200);
    const monitor = await monitorResponse.json();
    const operation = monitor.operations.find(item => item.operationId === TEST_OPERATION_ID);
    assert.ok(operation);
    assert.equal(operation.state, 'uncertain');
    assert.equal(operation.canAcknowledge, true);
    assert.equal(operation.storageType, 'telegram');

    const statusResponse = await app.request(`/api/file/save/status/${TEST_OPERATION_ID}`);
    const status = await statusResponse.json();
    assert.equal(status.state, 'uncertain');
    assert.equal(status.uncertain, true);
    assert.match(status.message, /操作 ID|Telegram/);

    const scheduledTasks = [];
    await worker.scheduled({ cron: '0 * * * *' }, app.env, {
        waitUntil(promise) { scheduledTasks.push(Promise.resolve(promise)); },
        passThroughOnException() {}
    });
    await Promise.allSettled(scheduledTasks);
    assert.equal((await app.db.get(
        'SELECT state FROM file_save_operations WHERE operation_id = ?', [TEST_OPERATION_ID]
    )).state, 'uncertain', 'uncertain records are never aged out automatically');

    const notConfirmed = await app.json(
        `/api/admin/file-save-operations/${TEST_OPERATION_ID}/acknowledge`, { confirm: false }
    );
    assert.equal(notConfirmed.status, 400);
    const acknowledged = await app.json(
        `/api/admin/file-save-operations/${TEST_OPERATION_ID}/acknowledge`, { confirm: true }
    );
    assert.equal(acknowledged.status, 200, await acknowledged.clone().text());
    assert.equal((await acknowledged.json()).state, 'resolved_uncertain');

    const resolvedStatusResponse = await app.request(`/api/file/save/status/${TEST_OPERATION_ID}`);
    assert.equal((await resolvedStatusResponse.json()).state, 'resolved_uncertain');

    await app.db.run(
        'UPDATE file_save_operations SET updated_at = ? WHERE operation_id = ?',
        [Date.now() - 31 * 24 * 60 * 60 * 1000, TEST_OPERATION_ID]
    );
    const cleanupTasks = [];
    await worker.scheduled({ cron: '0 * * * *' }, app.env, {
        waitUntil(promise) { cleanupTasks.push(Promise.resolve(promise)); },
        passThroughOnException() {}
    });
    await Promise.allSettled(cleanupTasks);
    assert.equal(await app.db.get(
        'SELECT operation_id FROM file_save_operations WHERE operation_id = ?', [TEST_OPERATION_ID]
    ), null, 'acknowledged uncertainty is pruned after 30 days');
});

test('admin save-protocol probe verifies S3 conditional create, read-back, and safe cleanup on a unique key', async t => {
    const remote = await startFakeS3();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const storageConfig = {
        endpoint: remote.endpoint,
        bucketName: 'probe-bucket',
        region: 'auto',
        accessKeyId: 'probe-key',
        secretAccessKey: 'probe-secret'
    };

    const response = await app.json('/api/admin/storage-test', {
        type: 's3',
        config: storageConfig,
        verifySaveProtocol: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.saveProtocol.passed, true, JSON.stringify(body.saveProtocol));
    assert.equal(body.saveProtocol.conditionalWrite.status, 'passed');
    assert.equal(body.saveProtocol.readBack.status, 'passed');
    assert.equal(body.saveProtocol.delete.status, 'passed');
    assert.equal(body.saveProtocol.cleanup.status, 'passed');
    assert.match(body.saveProtocol.objectKey, /^\.webdisk-save-probes\/[a-f0-9-]{36}$/i);
    assert.equal(remote.objects.size, 0, 'the temporary object is removed after verification');
    const probePuts = remote.requests.filter(request => request.method === 'PUT'
        && request.url.includes('.webdisk-save-probes/'));
    assert.equal(probePuts.length, 2, 'one conditional create and one conditional collision probe ran');
    assert.ok(probePuts.every(request => request.headers['if-none-match'] === '*'));

    remote.objects.set('.webdisk-save-probes/stale', { body: Buffer.from('orphan'), type: 'text/plain' });
    assert.deepEqual(await new S3Storage(storageConfig).list(''), [], 'stale probe objects stay out of normal scans');
});

test('WebDAV save-protocol probe verifies conditional create, read-back, safe cleanup, and hides its namespace', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const response = await app.json('/api/admin/storage-test', {
        type: 'webdav',
        config: { endpoint: remote.endpoint },
        verifySaveProtocol: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.saveProtocol.passed, true, JSON.stringify(body.saveProtocol));
    assert.equal(body.saveProtocol.conditionalWrite.status, 'passed');
    assert.equal(body.saveProtocol.readBack.status, 'passed');
    assert.equal(body.saveProtocol.delete.status, 'passed');
    assert.equal(body.saveProtocol.cleanup.status, 'passed');
    assert.equal(remote.objects.size, 0);
    const probePuts = remote.requests.filter(request => request.method === 'PUT'
        && request.url.includes('.webdisk-save-probes/'));
    assert.equal(probePuts.length, 2);
    assert.ok(probePuts.every(request => request.headers['if-none-match'] === '*'));
    const listing = await new WebDAVStorage({ endpoint: remote.endpoint }).listDirectory('/');
    assert.ok(!listing.folders.some(folder => folder.name === '.webdisk-save-probes'),
        'the leftover empty probe folder is hidden from WebDAV directory browsing');
});

test('R2 save-protocol probe verifies native conditional creates, read-back, and filtered scans', async t => {
    const bucket = fakeR2Bucket();
    const app = await createTestApp({ config: {}, env: { R2: bucket } });
    t.after(() => app.d1.close());

    const response = await app.json('/api/admin/storage-test', {
        type: 'r2',
        config: {},
        verifySaveProtocol: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.saveProtocol.passed, true, JSON.stringify(body.saveProtocol));
    assert.equal(body.saveProtocol.conditionalWrite.status, 'passed');
    assert.equal(body.saveProtocol.readBack.status, 'passed');
    assert.equal(body.saveProtocol.delete.status, 'passed');
    assert.equal(body.saveProtocol.cleanup.status, 'passed');
    assert.equal(bucket.objects.size, 0);

    bucket.objects.set('.webdisk-save-probes/stale', {
        body: Buffer.from('orphan'), httpMetadata: {}, uploaded: new Date(), httpEtag: '"stale"'
    });
    assert.deepEqual(await new R2Storage(bucket).list(''), [], 'stale probe objects stay out of normal scans');
});

test('Node local save-protocol probe verifies exclusive create, read-back, and hidden cleanup', async t => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'webdisk-save-probe-'));
    t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
    const storageRoot = join(temporaryRoot, 'storage');
    const app = await createTestApp({
        config: {},
        env: { NODE_SELF_HOSTED: true, NODE_STORAGE_ROOT: storageRoot }
    });
    t.after(() => app.d1.close());

    const response = await app.json('/api/admin/storage-test', {
        type: 'local',
        config: {},
        verifySaveProtocol: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.saveProtocol.passed, true, JSON.stringify(body.saveProtocol));
    assert.equal(body.saveProtocol.conditionalWrite.status, 'passed');
    assert.equal(body.saveProtocol.readBack.status, 'passed');
    assert.equal(body.saveProtocol.delete.status, 'passed');
    assert.equal(body.saveProtocol.cleanup.status, 'passed');

    const local = new LocalStorage({ storageRoot, directory: 'inspection' });
    await local.test();
    await local.putObject('.webdisk-save-probes/stale', 'orphan');
    assert.deepEqual(await local.list(''), [], 'stale probe objects stay out of normal scans');
    assert.ok(!(await local.listDirectory('/')).folders.some(folder => folder.name === '.webdisk-save-probes'));
    await assert.rejects(local.listDirectory('/.webdisk-save-probes'), /保留目录/);
});

test('Telegram save-protocol probe reports conditional writes as unsupported and deletes its identified test message', async t => {
    const originalFetch = globalThis.fetch;
    const messages = new Map();
    const captions = [];
    let nextMessageId = 0;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'probe_bot' } });
        if (url.includes('/getChat?chat_id=')) return Response.json({ ok: true, result: { title: 'Probe chat' } });
        if (url.endsWith('/sendDocument')) {
            const form = init.body;
            const document = form.get('document');
            const id = ++nextMessageId;
            const fileId = `probe-file-${id}`;
            const caption = form.get('caption') || '';
            captions.push(caption);
            messages.set(id, { fileId, body: Buffer.from(await document.arrayBuffer()) });
            return Response.json({ ok: true, result: { message_id: id, document: { file_id: fileId } } });
        }
        if (url.includes('/getFile?file_id=')) {
            const fileId = new URL(url).searchParams.get('file_id');
            const entry = [...messages.entries()].find(([, value]) => value.fileId === fileId);
            if (!entry) return Response.json({ ok: false, description: 'file not found' }, { status: 404 });
            return Response.json({ ok: true, result: { file_size: entry[1].body.length, file_path: `files/${entry[0]}` } });
        }
        if (url.includes('/file/bot') && !url.includes('/getFile')) {
            const id = Number(new URL(url).pathname.split('/').pop());
            const entry = messages.get(id);
            return entry ? new Response(entry.body) : new Response('not found', { status: 404 });
        }
        if (url.endsWith('/deleteMessages')) {
            const { message_ids: ids } = JSON.parse(init.body);
            for (const id of ids) messages.delete(Number(id));
            return Response.json({ ok: true, result: true });
        }
        return originalFetch(input, init);
    };
    t.after(() => { globalThis.fetch = originalFetch; });

    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const response = await app.json('/api/admin/storage-test', {
        type: 'telegram',
        config: { botToken: '123456:TEST', chatId: '-100123' },
        verifySaveProtocol: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.equal(body.saveProtocol.passed, true, JSON.stringify(body.saveProtocol));
    assert.equal(body.saveProtocol.conditionalWrite.status, 'unsupported');
    assert.equal(body.saveProtocol.readBack.status, 'passed');
    assert.equal(body.saveProtocol.cleanup.status, 'passed');
    assert.match(captions[0], new RegExp(`Operation ID: ${body.saveProtocol.operationId}`));
    assert.equal(messages.size, 0, 'the test document is deleted by its acknowledged Telegram message ID');
});
