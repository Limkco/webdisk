import test from 'node:test';
import assert from 'node:assert/strict';

import { BACKUP_LIMITS } from '../src/backup.js';
import { buildBackupObjectKey, deleteBackupObject, downloadBackupObject, uploadBackupObject } from '../src/backup-storage.js';
import { validateBackupSettingsInput } from '../src/backup-service.js';

function streamOf(bytes) {
    return new ReadableStream({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        }
    });
}

test('S3 backup adapter uploads, downloads within the archive size limit, and prunes by object key', async () => {
    const requests = [];
    const removed = [];
    const archive = new TextEncoder().encode('{"ciphertext":"test"}');
    const storage = {
        objectUrl: key => `https://s3.example.test/bucket/${key}`,
        client: {
            async fetch(url, init) {
                requests.push({ url, init });
                return new Response(null, { status: 200 });
            }
        },
        async download(fileId, userId) {
            assert.equal(userId, 0);
            return { stream: streamOf(archive), headers: { 'Content-Length': String(archive.byteLength) } };
        },
        async remove(files) { removed.push(...files); }
    };

    assert.equal(buildBackupObjectKey('/system/backups/', 'snapshot.wdbak'), 'system/backups/snapshot.wdbak');
    const body = new Blob([archive]);
    const uploaded = await uploadBackupObject(storage, 's3', '/system/backups/', 'snapshot.wdbak', body);
    assert.equal(uploaded.key, 'system/backups/snapshot.wdbak');
    assert.equal(uploaded.fileId, uploaded.key);
    assert.equal(requests[0].init.method, 'PUT');
    assert.equal(requests[0].init.headers['Content-Type'], 'application/vnd.webdisk.backup+json');
    assert.deepEqual([...await downloadBackupObject(storage, 's3', uploaded)], [...archive]);

    await deleteBackupObject(storage, 's3', uploaded);
    assert.deepEqual(removed, [{ file_id: 'system/backups/snapshot.wdbak' }]);
});

test('Node local sources can be backup targets, while Cloudflare rejects local-only backup configuration', async () => {
    const archive = new TextEncoder().encode('{"local":"backup"}');
    const objects = new Map();
    const removed = [];
    const local = {
        async putObject(key, body, contentType) {
            assert.equal(contentType, 'application/vnd.webdisk.backup+json');
            objects.set(key, new Uint8Array(await body.arrayBuffer()));
            return { fileId: key };
        },
        async download(key) {
            return { stream: streamOf(objects.get(key)), headers: { 'Content-Length': String(objects.get(key).byteLength) } };
        },
        async remove(files) {
            for (const file of files) {
                removed.push(file.file_id);
                objects.delete(file.file_id);
            }
        }
    };
    const uploaded = await uploadBackupObject(local, 'local', 'system/backups', 'snapshot.wdbak', new Blob([archive]));
    assert.deepEqual([...await downloadBackupObject(local, 'local', uploaded)], [...archive]);
    await deleteBackupObject(local, 'local', uploaded);
    assert.deepEqual(removed, ['system/backups/snapshot.wdbak']);

    const raw = { enabled: true, storageId: 'disk', path: 'system/backups' };
    const config = { storages: [{ id: 'disk', type: 'local', enabled: true }] };
    assert.throws(() => validateBackupSettingsInput(raw, config, {}), /仅支持普通 Node.js 自托管/);
    assert.equal(validateBackupSettingsInput(raw, config, { NODE_SELF_HOSTED: true }).storageId, 'disk');
});

test('backup download rejects oversized declared objects and Telegram cleanup is always disabled', async () => {
    const neverRead = new ReadableStream({ start() {} });
    await assert.rejects(
        downloadBackupObject({ download: async () => ({
            stream: neverRead,
            headers: { 'Content-Length': String(BACKUP_LIMITS.maxEnvelopeBytes + 1) }
        }) }, 'webdav', { key: 'backup.wdbak' }),
        /超过安全大小上限/
    );

    let removeCalls = 0;
    await assert.rejects(
        deleteBackupObject({ remove: async () => { removeCalls++; } }, 'telegram', { telegramMessageId: 99 }),
        /Telegram 历史备份消息不会自动删除/
    );
    assert.equal(removeCalls, 0, 'the Telegram adapter must fail closed without calling deleteMessages');
});
