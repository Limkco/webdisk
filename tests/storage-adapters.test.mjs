import test from 'node:test';
import assert from 'node:assert/strict';
import { R2Storage } from '../src/storage/r2.js';
import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from '../src/storage/keys.js';
import { TelegramStorage } from '../src/storage/telegram.js';

const jsonResponse = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers });
const withFetch = (t, handler) => {
    const original = globalThis.fetch;
    globalThis.fetch = handler;
    t.after(() => { globalThis.fetch = original; });
};

function fakeBucket() {
    const objects = new Map();
    const calls = [];
    return {
        objects,
        calls,
        async put(key, body, options = {}) {
            calls.push(['put', key, options]);
            objects.set(key, { body, ...options });
        },
        async get(key, options) {
            calls.push(['get', key, options]);
            if (!objects.has(key)) return null;
            const source = objects.get(key);
            if (options?.range) {
                const range = options.range.get('Range') || '';
                return {
                    ...source,
                    body: new Blob(['range']).stream(),
                    size: 5,
                    range: range.includes('bytes=2-') ? { offset: 2 } : { length: 2 },
                    httpEtag: '"r2-range"',
                    httpMetadata: source.httpMetadata
                };
            }
            return {
                ...source,
                size: 5,
                httpEtag: '"r2-object"',
                uploaded: new Date('2026-01-02T03:04:05Z'),
                body: new Blob(['whole']).stream()
            };
        },
        async head(key) {
            calls.push(['head', key]);
            if (!objects.has(key)) return null;
            const source = objects.get(key);
            return { size: source.size ?? 5, httpMetadata: source.httpMetadata };
        },
        async list(options) {
            calls.push(['list', options]);
            return { objects: [], truncated: false };
        },
        async delete(keys) {
            calls.push(['delete', keys]);
            for (const key of keys) objects.delete(key);
        }
    };
}

test('storage key helpers normalize paths, reject traversal variants, and handle missing Web Crypto', () => {
    assert.equal(normalizeMountPath(1), null);
    assert.equal(normalizeMountPath(''), '/');
    assert.equal(normalizeMountPath('   '), '/');
    assert.equal(normalizeMountPath('/'), '/');
    assert.equal(normalizeMountPath('photos/'), '/photos');
    assert.equal(normalizeMountPath('//a///b//'), '/a/b');
    assert.equal(normalizeMountPath('/a/./b'), '/a/b');
    assert.equal(normalizeMountPath('\\\\server\\share'), '/server/share');
    assert.equal(normalizeMountPath('/ a / b '), '/a/b');
    assert.equal(normalizeMountPath('/a\0b'), null);
    let deeplyEncodedTraversal = '%2e%2e';
    for (let depth = 0; depth < 10; depth++) deeplyEncodedTraversal = encodeURIComponent(deeplyEncodedTraversal);
    for (const unsafe of [
        '/../x', 'a/..', '/%2e%2e/x', '/.%2e/x', '/%2e./x', 'C:\\..\\x',
        '/%2e%2e%2fx', '/%252e%252e/x', '/safe%252f%252e%252e%252fescape', `/${deeplyEncodedTraversal}/x`
    ]) {
        assert.equal(normalizeMountPath(unsafe), null, `reject ${unsafe}`);
    }
    assert.equal(toSafeStorageKey('/photos/a'), 'photos/a');
    assert.equal(toSafeStorageKey('/'), '');
    assert.equal(toSafeStorageKey(null), null);
    assert.equal(toSafeStorageKey('/../../etc'), null);

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    try {
        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID: () => 'stable-uuid' } });
        assert.equal(buildObjectKey(2, 7, 'PHOTO.JpG'), '2/7/stable-uuid.jpg');
        assert.equal(buildObjectKey(2, 7, 'README'), '2/7/stable-uuid');
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: { getRandomValues(bytes) { bytes.fill(0xab); return bytes; } }
        });
        assert.equal(buildObjectKey(3, 8, 'archive.ZIP'), `3/8/${'ab'.repeat(16)}.zip`);
        Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
        assert.throws(() => buildObjectKey(3, 8, 'archive.ZIP'), /缺少 Web Crypto 随机源/);
    } finally {
        if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
        else delete globalThis.crypto;
    }
});

test('R2Storage covers construction, upload/download ranges, metadata, copy, deletion batches, and listing', async () => {
    assert.throws(() => new R2Storage(null), /未绑定/);
    const bucket = fakeBucket();
    const storage = new R2Storage(bucket);
    const uploaded = await storage.upload(new Blob(['hello']), 'hello.TXT', '', 3, 9);
    assert.match(uploaded.fileId, /^3\/9\/[a-f0-9-]+\.txt$/);
    assert.equal(uploaded.thumbId, null);
    assert.equal(bucket.objects.get(uploaded.fileId).httpMetadata.contentType, 'application/octet-stream');
    await assert.rejects(storage.download('missing', 3), /404 \(missing\)/);

    const downloaded = await storage.download(uploaded.fileId, 3);
    assert.equal(downloaded.status, 200);
    assert.equal(downloaded.contentType, 'application/octet-stream');
    assert.equal(downloaded.headers['Content-Length'], '5');
    assert.equal(downloaded.headers['Last-Modified'], 'Fri, 02 Jan 2026 03:04:05 GMT');
    const ranged = await storage.download(uploaded.fileId, 3, { range: 'bytes=2-6' });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers['Content-Range'], 'bytes 2-4/5');
    assert.equal(ranged.headers['Content-Length'], '3', 'range length defaults from the object size');
    const offsetDefaulted = await storage.download(uploaded.fileId, 3, { range: 'bytes=0-1' });
    assert.equal(offsetDefaulted.headers['Content-Range'], 'bytes 0-1/5', 'missing range offset defaults to zero');
    assert.ok(bucket.calls.some(([method, , options]) => method === 'get' && options?.range instanceof Headers));

    assert.equal(await storage.head('missing'), null);
    assert.deepEqual(await storage.head(uploaded.fileId), { size: 5, contentType: 'application/octet-stream' });
    bucket.objects.set('zero', { size: 0, httpMetadata: {} });
    assert.deepEqual(await storage.head('zero'), { size: 0, contentType: null });
    assert.deepEqual(await storage.test(), { ok: true, message: 'R2 连接成功（存储桶可访问）' });
    const sparse = new R2Storage({ get: async () => ({ body: new Blob(['x']).stream(), size: 1, httpMetadata: {} }) });
    const sparseResult = await sparse.download('sparse', 1);
    assert.equal(sparseResult.contentType, 'application/octet-stream');
    assert.equal(sparseResult.headers['Last-Modified'], undefined);
    await assert.rejects(storage.copy('missing', 'copy'), /源对象不存在/);
});

test('R2Storage copies and removes objects in bounded batches and handles pagination limits', async () => {
    const bucket = fakeBucket();
    const storage = new R2Storage(bucket);
    await bucket.put('source', new Blob(['copy']), { httpMetadata: { contentType: 'text/plain' } });
    assert.deepEqual(await storage.copy('source', 'target'), { fileId: 'target', thumbId: null });
    assert.equal(bucket.objects.get('target').httpMetadata.contentType, 'text/plain');
    await assert.rejects(storage.copy('missing', 'target-2'), /源对象不存在/);

    await storage.remove(null, [], 1);
    await storage.remove([], [], 1);
    await storage.remove([{ file_id: '' }, {}], [], 1);
    const many = Array.from({ length: 1001 }, (_, i) => ({ file_id: `key-${i}` }));
    await storage.remove(many, [], 1);
    const deleteCalls = bucket.calls.filter(call => call[0] === 'delete');
    assert.deepEqual(deleteCalls.map(([, keys]) => keys.length), [1000, 1]);

    assert.deepEqual(await storage.list('prefix/'), []);
    const listCalls = bucket.calls.filter(call => call[0] === 'list');
    assert.deepEqual(listCalls.at(-1)[1], { prefix: 'prefix/', cursor: undefined, limit: 1000 });

    const pageCalls = [];
    let responseIndex = 0;
    const paged = new R2Storage({
        list: async options => {
            pageCalls.push(options);
            responseIndex++;
            if (responseIndex === 1) {
                return { objects: [{ key: 'one', size: '4', uploaded: new Date('2026-02-03T00:00:00Z') }], truncated: true, cursor: 'next' };
            }
            if (responseIndex === 2) return { objects: [{ key: 'two' }], truncated: true, cursor: 'final' };
            return { objects: null, truncated: false };
        }
    });
    const beforeFallback = Date.now();
    const listed = await paged.list('folder/');
    assert.deepEqual(listed[0], { fileId: 'one', size: 4, updatedAt: Date.parse('2026-02-03T00:00:00Z') });
    assert.equal(listed.length, 2, 'missing object arrays are treated as empty pages');
    assert.deepEqual(pageCalls.map(call => call.cursor), [undefined, 'next', 'final']);
    assert.equal(listed.at(-1).fileId, 'two');
    assert.equal(listed.at(-1).size, 0);
    assert.ok(listed.at(-1).updatedAt >= beforeFallback, 'objects without upload timestamps use the current time');

    let cappedCalls = 0;
    const capped = new R2Storage({ list: async () => { cappedCalls++; return { truncated: true, cursor: 'loop' }; } });
    await assert.rejects(capped.list(''), /超过 50 页安全上限/);
    assert.equal(cappedCalls, 50, 'pagination rejects rather than silently returning a truncated result at the hard 50-page bound');

    const malformed = new R2Storage({ list: async () => ({ objects: [{ key: 'partial' }], truncated: true, cursor: '' }) });
    await assert.rejects(malformed.list(''), /缺少有效的分页游标/);
});

test('TelegramStorage upload enforces limits, stores file metadata, and redacts credentials from errors', async (t) => {
    const calls = [];
    let response = jsonResponse({
        ok: true,
        result: { document: { file_id: 'file-id', thumbnail: { file_id: 'thumb-id' } }, message_id: 77 }
    });
    withFetch(t, async (url, options) => { calls.push([String(url), options]); return response; });
    const storage = new TelegramStorage({ botToken: 'secret-token', chatId: 'secret-chat' });

    await assert.rejects(storage.upload({ size: 50 * 1024 * 1024 + 1 }, 'large.bin', 'application/octet-stream', 1, 2), /50 MB/);
    assert.equal(calls.length, 0, 'oversized upload should be rejected before making a request');

    const result = await storage.upload(new Blob(['data']), 'doc.txt', 'text/plain', 5, 8);
    assert.deepEqual(result, { fileId: 'file-id', thumbId: 'thumb-id', tgMessageId: 77 });
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /\/sendDocument$/);
    assert.equal(calls[0][1].method, 'POST');
    assert.equal(calls[0][1].body.get('chat_id'), 'secret-chat');
    assert.match(calls[0][1].body.get('caption'), /User: 5\nPath: 8\/doc\.txt/);

    response = jsonResponse({ ok: false, description: 'Forbidden secret-token secret-chat bot123:ABC https://internal.example/path' }, 403);
    await assert.rejects(storage.upload(new Blob(['data']), 'x.bin', '', 1, 1), error => {
        assert.match(error.message, /\[已隐藏\]/);
        assert.doesNotMatch(error.message, /secret-token|secret-chat|https:\/\/internal/);
        assert.match(error.message, /HTTP 403/);
        return true;
    });

    response = new Response('not JSON', { status: 200 });
    await assert.rejects(storage.upload(new Blob(['data']), 'x.bin', '', 1, 1), /无效响应/);
});

test('TelegramStorage download and head cover upstream errors, range responses, and missing metadata', async (t) => {
    const urls = [];
    let response = new Response('invalid JSON', { status: 502 });
    withFetch(t, async (url, options) => {
        urls.push([String(url), options]);
        return response;
    });
    const storage = new TelegramStorage({ botToken: 'bot-token', chatId: 'chat' });

    await assert.rejects(storage.download('id', 1), /GetFile Error: HTTP 502/);
    response = jsonResponse({ ok: false, description: 'bad file id' });
    await assert.rejects(storage.download('id', 1), /bad file id/);
    response = jsonResponse({ ok: true, result: { file_size: 20 * 1024 * 1024 + 1 } });
    await assert.rejects(storage.download('id', 1), /超过 20 MB/);

    response = jsonResponse({ ok: true, result: { file_size: 4, file_path: 'files/a.bin' } });
    let secondResponse = new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */4' } });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        urls.push([String(url), options]);
        return String(url).includes('/getFile?')
            ? jsonResponse({ ok: true, result: { file_size: 4, file_path: 'files/a.bin' } })
            : secondResponse;
    };
    const outOfRange = await storage.download('id', 1, { range: 'bytes=9-10' });
    assert.deepEqual(outOfRange, {
        stream: null,
        status: 416,
        contentType: null,
        headers: { 'Content-Range': 'bytes */4', 'Accept-Ranges': 'bytes' }
    });
    assert.equal(urls.at(-1)[1].headers.Range, 'bytes=9-10');

    secondResponse = new Response('partial', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-6/7' } });
    const partial = await storage.download('id', 1, { range: 'bytes=0-6' });
    assert.equal(partial.status, 206, '206 remains valid even when Response.ok is false');
    assert.equal(partial.contentType, 'video/mp4');
    assert.equal(partial.headers['Content-Range'], 'bytes 0-6/7');

    secondResponse = new Response('upstream failure', { status: 503 });
    await assert.rejects(storage.download('id', 1), /Download Error: 503/);
    secondResponse = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Length': '9' } });
    const full = await storage.download('id', 1);
    assert.equal(full.status, 200);
    assert.equal(full.contentType, 'application/octet-stream');
    assert.equal(full.headers['Content-Length'], '9');
    assert.equal(full.headers.ETag, '"tg-id"');
    globalThis.fetch = originalFetch;

    response = new Response('not JSON', { status: 500 });
    assert.equal(await storage.head('id'), null);
    response = jsonResponse({ ok: false, result: { file_size: 4 } });
    assert.equal(await storage.head('id'), null);
    response = jsonResponse({ ok: true, result: null });
    assert.equal(await storage.head('id'), null);
    response = jsonResponse({ ok: true, result: { file_size: '12' } });
    assert.deepEqual(await storage.head('id'), { size: 12, contentType: null });
});

test('TelegramStorage test, removal batching, API failures, and unsupported listing', async (t) => {
    const calls = [];
    let responder;
    withFetch(t, async (url, options) => {
        calls.push([String(url), options]);
        return responder(String(url), options);
    });
    const storage = new TelegramStorage({ botToken: 'token', chatId: '-42' });

    responder = (url) => url.endsWith('/getMe') ? new Response('invalid JSON', { status: 401 }) : jsonResponse({ ok: true, result: {} });
    await assert.rejects(storage.test(), /Bot Token 无效/);
    responder = (url) => url.endsWith('/getMe') ? jsonResponse({ ok: true, result: { username: 'bot' } }) : jsonResponse({ ok: false, description: 'chat forbidden' }, 403);
    await assert.rejects(storage.test(), /无法访问 Chat -42: chat forbidden/);
    responder = (url) => url.endsWith('/getMe')
        ? jsonResponse({ ok: true, result: { username: 'bot' } })
        : jsonResponse({ ok: true, result: { title: 'Files' } });
    assert.match((await storage.test()).message, /@bot.*Files/);

    await storage.remove(null, [], 1);
    await storage.remove([], [], 1);
    await storage.remove([{ tg_message_id: null }, { tg_message_id: undefined }], [], 1);
    assert.equal(calls.filter(([url]) => url.endsWith('/deleteMessages')).length, 0);

    const ids = Array.from({ length: 101 }, (_, i) => ({ tg_message_id: i + 1 }));
    const deleteSizes = [];
    responder = (url, options) => {
        if (url.endsWith('/deleteMessages')) {
            deleteSizes.push(JSON.parse(options.body).message_ids.length);
            return jsonResponse({ ok: true, result: true });
        }
        return jsonResponse({ ok: true, result: {} });
    };
    await storage.remove(ids, [], 1);
    assert.deepEqual(deleteSizes, [100, 1]);
    assert.deepEqual(await storage.list('anything'), []);

    responder = (url) => url.endsWith('/deleteMessages') ? new Response('no', { status: 503 }) : jsonResponse({ ok: true, result: {} });
    await assert.rejects(storage.remove([{ tg_message_id: 9 }], [], 1), /删除失败: HTTP 503/);
    responder = (url) => url.endsWith('/deleteMessages') ? new Response('invalid JSON') : jsonResponse({ ok: true, result: {} });
    await assert.rejects(storage.remove([{ tg_message_id: 10 }], [], 1), /API 未确认/);
    responder = (url) => url.endsWith('/deleteMessages') ? jsonResponse({ ok: true, result: false }) : jsonResponse({ ok: true, result: {} });
    await assert.rejects(storage.remove([{ tg_message_id: 11 }], [], 1), /API 未确认/);
});
