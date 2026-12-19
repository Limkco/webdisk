import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '../src/database.js';
import { S3Storage } from '../src/storage/s3.js';
import { R2Storage } from '../src/storage/r2.js';
import { TelegramStorage } from '../src/storage/telegram.js';
import { LocalStorage } from '../src/node/local-storage.js';
import { startFakeS3 } from './helpers/fake-s3.mjs';
import { createTestApp } from './helpers/test-app.mjs';

async function uploadedFile(app, name, content) {
    const response = await app.upload([{ name, content }]);
    assert.equal(response.status, 200, await response.clone().text());
    return await app.db.get(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id, tg_message_id, size,
                storage_type, storage_id
         FROM files WHERE fileName = ? ORDER BY id DESC LIMIT 1`,
        [name]
    );
}

function fakeR2Bucket() {
    const objects = new Map();
    let nextTruncation = null;
    return {
        objects,
        truncateNextPut(bytes) { nextTruncation = bytes; },
        async put(key, value, options = {}) {
            if (options.onlyIf?.etagDoesNotMatch === '*' && objects.has(key)) return null;
            const fullBody = Buffer.from(await value.arrayBuffer());
            const body = nextTruncation === null ? fullBody : fullBody.subarray(0, nextTruncation);
            nextTruncation = null;
            const object = {
                body: Buffer.from(body),
                httpMetadata: options.httpMetadata || {},
                uploaded: new Date(),
                httpEtag: `"r2-${crypto.randomUUID()}"`
            };
            objects.set(key, object);
            return { key, size: body.length, uploaded: object.uploaded, httpMetadata: object.httpMetadata };
        },
        async get(key) {
            const object = objects.get(key);
            if (!object) return null;
            return {
                body: new Response(object.body).body,
                size: object.body.length,
                uploaded: object.uploaded,
                httpEtag: object.httpEtag,
                httpMetadata: object.httpMetadata,
                range: null
            };
        },
        async head(key) {
            const object = objects.get(key);
            if (!object) return null;
            return { size: object.body.length, httpMetadata: object.httpMetadata, uploaded: object.uploaded };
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

function installTelegramApi(t) {
    const originalFetch = globalThis.fetch;
    const messages = new Map();
    let nextId = 0;
    let loseNextSendResponse = false;
    let nextSendTruncation = null;
    globalThis.fetch = async (input, init = {}) => {
        const url = String(input);
        if (url.endsWith('/sendDocument')) {
            const form = init.body;
            const document = form.get('document');
            const fullBody = Buffer.from(await document.arrayBuffer());
            const body = nextSendTruncation === null ? fullBody : fullBody.subarray(0, nextSendTruncation);
            nextSendTruncation = null;
            const messageId = ++nextId;
            const fileId = `tg-file-${messageId}`;
            messages.set(messageId, { messageId, fileId, body, caption: form.get('caption') || '' });
            if (loseNextSendResponse) {
                loseNextSendResponse = false;
                throw new TypeError('simulated Telegram response loss after sendDocument');
            }
            return Response.json({
                ok: true,
                result: { message_id: messageId, document: { file_id: fileId } }
            });
        }
        if (url.includes('/getFile?file_id=')) {
            const fileId = new URL(url).searchParams.get('file_id');
            const message = [...messages.values()].find(item => item.fileId === fileId);
            if (!message) return Response.json({ ok: false, description: 'file not found' }, { status: 404 });
            return Response.json({
                ok: true,
                result: { file_id: fileId, file_size: message.body.length, file_path: `files/${message.messageId}` }
            });
        }
        if (url.includes('/file/bot') && !url.includes('/getFile')) {
            const messageId = Number(new URL(url).pathname.split('/').pop());
            const message = messages.get(messageId);
            if (!message) return new Response('not found', { status: 404 });
            return new Response(message.body, { headers: { 'Content-Length': String(message.body.length) } });
        }
        if (url.endsWith('/deleteMessages')) {
            const { message_ids: ids } = JSON.parse(init.body);
            for (const id of ids) messages.delete(Number(id));
            return Response.json({ ok: true, result: true });
        }
        return await originalFetch(input, init);
    };
    t.after(() => { globalThis.fetch = originalFetch; });
    return {
        messages,
        loseNextSendResponse() { loseNextSendResponse = true; },
        truncateNextSend(bytes) { nextSendTruncation = bytes; }
    };
}

test('S3 save recovers a lost PUT reply and a lost D1 commit reply without changing storage identity', async t => {
    const remote = await startFakeS3();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        storageMode: 's3',
        s3: {
            endpoint: remote.endpoint, bucketName: 'bucket', region: 'auto',
            accessKeyId: 'AK', secretAccessKey: 'SK'
        }
    } });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 's3-save.txt', 'before');
    const originalUpload = S3Storage.prototype.upload;
    const originalRunBatch = Database.prototype.runBatch;
    let lostPutReply = false;
    let lostD1Reply = false;
    S3Storage.prototype.upload = async function (...args) {
        const result = await originalUpload.apply(this, args);
        if (!lostPutReply) {
            lostPutReply = true;
            throw new TypeError('simulated lost S3 PUT response');
        }
        return result;
    };
    Database.prototype.runBatch = async function (statements) {
        const results = await originalRunBatch.call(this, statements);
        if (!lostD1Reply && statements.some(statement => statement.sql.includes("SET state = 'committed'"))) {
            lostD1Reply = true;
            throw new Error('simulated lost S3 D1 commit response');
        }
        return results;
    };

    let saved;
    try {
        saved = await app.save(file.message_id, 'new verified S3 bytes');
    } finally {
        S3Storage.prototype.upload = originalUpload;
        Database.prototype.runBatch = originalRunBatch;
    }

    assert.equal(lostPutReply, true);
    assert.equal(lostD1Reply, true);
    assert.equal(saved.status, 200, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size, storage_type, storage_id FROM files WHERE message_id = ?', [file.message_id]);
    assert.notEqual(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('new verified S3 bytes'));
    assert.equal(current.storage_type, 's3');
    assert.equal(current.storage_id, 's3');
    assert.equal(remote.objects.get(current.file_id).body.toString(), 'new verified S3 bytes');
    assert.equal(remote.objects.get(file.file_id).body.toString(), 'before');
    assert.deepEqual(await app.db.get('SELECT file_id, size, storage_type, storage_id FROM file_versions WHERE message_id = ?',
        [file.message_id]), {
        file_id: file.file_id, size: 6, storage_type: 's3', storage_id: 's3'
    });
    const operation = await app.db.get('SELECT state, storage_type, upload_complete FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.deepEqual(operation, { state: 'committed', storage_type: 's3', upload_complete: 1 });
});

test('S3 staged save survives repeated D1 failures and scheduled recovery commits it later', async t => {
    const remote = await startFakeS3();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        storageMode: 's3',
        s3: {
            endpoint: remote.endpoint, bucketName: 'bucket', region: 'auto',
            accessKeyId: 'AK', secretAccessKey: 'SK'
        }
    } });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 's3-recovery.txt', 'before recovery');
    const originalRunBatch = Database.prototype.runBatch;
    Database.prototype.runBatch = async function (statements) {
        if (statements.some(statement => statement.sql.includes('UPDATE files'))) {
            throw new Error('simulated unavailable D1 commit');
        }
        return await originalRunBatch.call(this, statements);
    };
    let saved;
    try {
        saved = await app.save(file.message_id, 'verified bytes awaiting D1');
    } finally {
        Database.prototype.runBatch = originalRunBatch;
    }

    assert.equal(saved.status, 503, await saved.clone().text());
    let operation = await app.db.get('SELECT operation_id, state FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.equal(operation.state, 'rollback_pending');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', [file.message_id])).file_id,
        file.file_id, 'the old pointer remains until the recovered D1 transaction succeeds');

    await app.db.run('UPDATE file_save_operations SET lease_until = 0 WHERE operation_id = ?', [operation.operation_id]);
    await app.request('/api/user/me');
    await app.settle();
    operation = await app.db.get('SELECT state FROM file_save_operations WHERE operation_id = ?', [operation.operation_id]);
    assert.equal(operation.state, 'committed');
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.notEqual(current.file_id, file.file_id);
    assert.equal(remote.objects.get(current.file_id).body.toString(), 'verified bytes awaiting D1');
    assert.equal((await app.db.get('SELECT file_id FROM file_versions WHERE message_id = ?', [file.message_id])).file_id,
        file.file_id);
});

test('R2 save verifies returned bytes, discards a truncated replacement, and keeps the old pointer', async t => {
    const bucket = fakeR2Bucket();
    const app = await createTestApp({ config: { storageMode: 'r2' }, env: { R2: bucket } });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 'r2-save.txt', 'known good R2 content');
    bucket.truncateNextPut(4);
    const saved = await app.save(file.message_id, 'replacement which must not be truncated');
    assert.equal(saved.status, 502, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size, storage_type, storage_id FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('known good R2 content'));
    assert.equal(current.storage_type, 'r2');
    assert.equal(current.storage_id, file.storage_id, 'failed save leaves the original source identity unchanged');
    assert.equal(bucket.objects.get(file.file_id).body.toString(), 'known good R2 content');
    assert.equal(bucket.objects.size, 1, 'the truncated operation-specific object is deleted');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', [file.message_id])).n, 0);
    assert.equal((await app.db.get('SELECT state FROM file_save_operations WHERE message_id = ?', [file.message_id])).state,
        'rolled_back');

    const emptied = await app.save(file.message_id, '');
    assert.equal(emptied.status, 200, await emptied.clone().text());
    const emptyRow = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.deepEqual(emptyRow, { file_id: '', size: 0 });
    assert.equal((await app.db.get('SELECT file_id, size FROM file_versions WHERE message_id = ?', [file.message_id])).file_id,
        file.file_id, 'empty saves still archive the known-good pre-image');
});

test('local save recognizes a completed atomic rename after its upload result is lost', async t => {
    await import('../src/node/storage.js');
    const storageRoot = await mkdtemp(join(tmpdir(), 'webdisk-save-local-'));
    t.after(() => rm(storageRoot, { recursive: true, force: true }));
    const app = await createTestApp({
        config: { storageMode: 'local' },
        env: { NODE_STORAGE_ROOT: storageRoot }
    });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 'local-save.txt', 'local original');
    const originalUpload = LocalStorage.prototype.upload;
    let lostReply = false;
    LocalStorage.prototype.upload = async function (...args) {
        const result = await originalUpload.apply(this, args);
        if (!lostReply) {
            lostReply = true;
            throw new Error('simulated lost local upload result');
        }
        return result;
    };
    let saved;
    try {
        saved = await app.save(file.message_id, 'local replacement content');
    } finally {
        LocalStorage.prototype.upload = originalUpload;
    }

    assert.equal(lostReply, true);
    assert.equal(saved.status, 200, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, size, storage_type, storage_id FROM files WHERE message_id = ?', [file.message_id]);
    assert.notEqual(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('local replacement content'));
    assert.equal(current.storage_type, 'local');
    assert.equal(current.storage_id, 'local');
    const storage = new LocalStorage({ storageRoot, sourceId: 'local' });
    const downloaded = await storage.download(current.file_id);
    assert.equal(await new Response(downloaded.stream).text(), 'local replacement content');
    assert.equal((await app.db.get('SELECT file_id FROM file_versions WHERE message_id = ?', [file.message_id])).file_id,
        file.file_id);
    assert.equal((await app.db.get('SELECT state, storage_type FROM file_save_operations WHERE message_id = ?',
        [file.message_id])).state, 'committed');
});

test('Telegram save deletes a known incomplete message when read-back verification fails', async t => {
    const telegram = installTelegramApi(t);
    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 'telegram-truncated.txt', 'original Telegram content');
    telegram.truncateNextSend(4);
    const saved = await app.save(file.message_id, 'this upload will be truncated remotely');
    assert.equal(saved.status, 502, await saved.clone().text());
    const current = await app.db.get('SELECT file_id, tg_message_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, file.file_id);
    assert.equal(current.tg_message_id, file.tg_message_id);
    assert.equal(current.size, Buffer.byteLength('original Telegram content'));
    assert.equal(telegram.messages.size, 1, 'the known incomplete message is removed by its Telegram message ID');
    assert.equal((await app.db.get("SELECT state FROM file_save_operations WHERE message_id = ? AND state = 'rolled_back'",
        [file.message_id])).state, 'rolled_back');
});

test('Telegram response loss is recorded as uncertain without replacing the old live file', async t => {
    const telegram = installTelegramApi(t);
    const app = await createTestApp({ config: {
        storageMode: 'telegram',
        telegram: { botToken: '123456:TEST', chatId: '789' }
    } });
    t.after(() => app.d1.close());

    const file = await uploadedFile(app, 'telegram-save.txt', 'telegram original');
    const oldMessageId = file.tg_message_id;
    telegram.loseNextSendResponse();
    const uncertainSave = await app.save(file.message_id, 'message created but the reply was lost');
    assert.equal(uncertainSave.status, 503, await uncertainSave.clone().text());
    const uncertainResponse = await uncertainSave.json();
    assert.match(uncertainResponse.message, /孤立消息/);
    assert.match(uncertainResponse.operationId, /^[a-f0-9-]{36}$/i);
    assert.match(telegram.messages.get(2).caption, new RegExp(`Operation ID: ${uncertainResponse.operationId}`),
        'the Telegram caption carries the same operation ID returned to the caller');
    const oldPointer = await app.db.get('SELECT file_id, tg_message_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(oldPointer.file_id, file.file_id);
    assert.equal(oldPointer.tg_message_id, oldMessageId);
    assert.equal(oldPointer.size, Buffer.byteLength('telegram original'));
    assert.equal(telegram.messages.size, 2, 'the unknown remote send cannot be found or safely deleted via the Bot API');
    const uncertain = await app.db.get('SELECT state, active_key, storage_type FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.deepEqual(uncertain, { state: 'uncertain', active_key: null, storage_type: 'telegram' });

    const nextSave = await app.save(file.message_id, 'a later save with a confirmed Telegram response');
    assert.equal(nextSave.status, 200, await nextSave.clone().text());
    const current = await app.db.get('SELECT file_id, tg_message_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.notEqual(current.file_id, file.file_id);
    assert.equal(current.size, Buffer.byteLength('a later save with a confirmed Telegram response'));
    assert.equal((await app.db.get('SELECT tg_message_id FROM file_versions WHERE message_id = ?', [file.message_id])).tg_message_id,
        oldMessageId);
    assert.equal(telegram.messages.size, 3, 'the next confirmed save works; the earlier unknown message remains an orphan');
});
