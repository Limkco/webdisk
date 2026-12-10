import test from 'node:test';
import assert from 'node:assert/strict';

import { removeStoredObjects } from '../src/data.js';
import { S3Storage } from '../src/storage/s3.js';
import { TelegramStorage } from '../src/storage/telegram.js';

test('shared cleanup propagates storage deletion and source-resolution failures', async () => {
    const storage = { remove: async () => { throw new Error('upstream denied DELETE'); } };
    await assert.rejects(
        removeStoredObjects(storage, [{ file_id: 'object-key' }], [], 1),
        /upstream denied DELETE/
    );
    await assert.rejects(
        removeStoredObjects(storage, [{ file_id: 'object-key' }], [], 1, () => { throw new Error('source disabled'); }),
        /source disabled/
    );
});

test('S3 deletion treats 404 as idempotent success and propagates upstream failures', async () => {
    const storage = new S3Storage({
        endpoint: 'https://s3.example.test', bucketName: 'files',
        accessKeyId: 'test-access', secretAccessKey: 'test-secret', region: 'auto'
    });
    storage.client.fetch = async () => new Response(null, { status: 404 });
    await storage.remove([{ file_id: 'user/object.txt' }], [], 1);

    storage.client.fetch = async () => new Response(null, { status: 503 });
    await assert.rejects(
        storage.remove([{ file_id: 'user/object.txt' }], [], 1),
        /S3 删除失败.*HTTP 503/
    );
});

test('Telegram deletion propagates HTTP and API-level failures', async () => {
    const storage = new TelegramStorage({ botToken: 'test-token', chatId: 'test-chat' });
    const originalFetch = globalThis.fetch;
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
    try {
        globalThis.fetch = async () => json({ ok: false, description: 'not allowed' });
        await assert.rejects(
            storage.remove([{ tg_message_id: 17 }], [], 1),
            /Telegram 删除失败：API 未确认/
        );

        globalThis.fetch = async () => new Response('', { status: 502 });
        await assert.rejects(
            storage.remove([{ tg_message_id: 18 }], [], 1),
            /Telegram 删除失败: HTTP 502/
        );

        globalThis.fetch = async () => json({ ok: true, result: true });
        await storage.remove([{ tg_message_id: 19 }], [], 1);
    } finally {
        globalThis.fetch = originalFetch;
    }
});
