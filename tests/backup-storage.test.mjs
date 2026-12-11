import test from 'node:test';
import assert from 'node:assert/strict';

import { BACKUP_LIMITS } from '../src/backup.js';
import { buildBackupObjectKey, deleteBackupObject, downloadBackupObject, uploadBackupObject } from '../src/backup-storage.js';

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
