import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramStorage } from '../src/storage/telegram.js';

async function withResponses(t, responses) {
    const originalFetch = globalThis.fetch;
    const queue = [...responses];
    globalThis.fetch = async () => {
        const next = queue.shift();
        if (typeof next === 'function') return next();
        return next;
    };
    t.after(() => { globalThis.fetch = originalFetch; });
    return queue;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('Telegram metadata fallbacks cover missing document, thumbnails, message ids, and zero-byte heads', async t => {
    const responses = [
        json({ ok: true, result: { document: { thumb: { file_id: 'document-thumb' } } } }),
        json({ ok: true, result: { thumb: { file_id: 'result-thumb' } } }),
        json({ ok: true, result: {} }),
        json({ ok: true, result: { file_size: 0 } })
    ];
    await withResponses(t, responses);
    const storage = new TelegramStorage({ botToken: 'test-token', chatId: 'test-chat' });

    assert.deepEqual(await storage.upload(new Blob(['a']), 'a.txt', 'text/plain', 1, 1), {
        fileId: undefined, thumbId: 'document-thumb', tgMessageId: null
    });
    assert.deepEqual(await storage.upload(new Blob(['b']), 'b.txt', 'text/plain', 1, 1), {
        fileId: undefined, thumbId: 'result-thumb', tgMessageId: null
    });
    assert.deepEqual(await storage.upload(new Blob(['c']), 'c.txt', 'text/plain', 1, 1), {
        fileId: undefined, thumbId: null, tgMessageId: null
    });
    assert.deepEqual(await storage.head('zero-size'), { size: 0, contentType: null });
});

test('Telegram omits null and empty range headers and handles upstream responses without a numeric status', async t => {
    const responses = [
        json({ ok: true, result: { file_path: 'files/empty.bin' } }),
        new Response(null, { status: 416 }),
        json({ ok: true, result: { file_path: 'files/empty-headers.bin' } }),
        new Response('body', { headers: { 'Content-Length': '', 'Content-Range': '', 'Accept-Ranges': '' } }),
        () => ({ ok: false, status: 0, async text() { return ''; } })
    ];
    await withResponses(t, responses);
    const storage = new TelegramStorage({ botToken: 'test-token', chatId: 'test-chat' });

    const outOfRange = await storage.download('range-id', 1, { range: 'bytes=9-' });
    assert.equal(outOfRange.status, 416);
    assert.deepEqual(outOfRange.headers, { 'Accept-Ranges': 'bytes' });

    const emptyHeaders = await storage.download('empty-header-id', 1);
    assert.equal(emptyHeaders.status, 200);
    assert.equal(emptyHeaders.headers['Accept-Ranges'], 'bytes');
    assert.equal(emptyHeaders.headers['Content-Length'], undefined);
    assert.equal(emptyHeaders.headers['Content-Range'], undefined);

    await assert.rejects(storage.upload(new Blob(['x']), 'bad.txt', 'text/plain', 1, 1), error => {
        assert.equal(error.message, 'Telegram 上传失败：Telegram API 未提供具体原因');
        return true;
    });
});

test('Telegram connection test uses username and chat-id fallbacks when API fields are missing', async t => {
    const responses = [
        json({ ok: true, result: {} }),
        json({ ok: true, result: { username: 'files_channel' } }),
        json({ ok: true, result: {} }),
        json({ ok: true, result: {} })
    ];
    await withResponses(t, responses);
    const storage = new TelegramStorage({ botToken: 'test-token', chatId: '@files-channel' });

    assert.match((await storage.test()).message, /机器人: @\?，会话: files_channel/);
    assert.match((await storage.test()).message, /机器人: @\?，会话: @files-channel/);
});

test('Telegram chat error falls back to HTTP status when the API omits its description', async t => {
    await withResponses(t, [
        json({ ok: true, result: { username: 'testbot' } }),
        json({ ok: false }, 403)
    ]);
    const storage = new TelegramStorage({ botToken: 'test-token', chatId: 'restricted-chat' });
    await assert.rejects(storage.test(), /Telegram 无法访问 Chat restricted-chat: 403/);
});
