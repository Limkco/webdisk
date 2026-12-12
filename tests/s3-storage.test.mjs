import test from 'node:test';
import assert from 'node:assert/strict';
import { S3Storage } from '../src/storage/s3.js';

const ok = (body = '', headers = {}) => new Response(body, { status: 200, headers });
const xml = (contents = '', extra = '') => `<ListBucketResult>${contents}${extra}</ListBucketResult>`;
const item = (key, options = {}) => `<Contents><Key>${key}</Key>${options.size == null ? '' : `<Size>${options.size}</Size>`}${options.date == null ? '' : `<LastModified>${options.date}</LastModified>`}</Contents>`;

function createStorage() {
    const storage = new S3Storage({
        accessKeyId: 'access', secretAccessKey: 'secret', endpoint: 'https://s3.example/base///', bucketName: 'my bucket'
    });
    const calls = [];
    storage.client.fetch = async (url, options = {}) => {
        calls.push([String(url), options]);
        return ok();
    };
    storage.client.sign = async (url, options) => ({ url: `signed:${url}`, options });
    return { storage, calls };
}

test('S3Storage validates configuration and encodes safe object-key path segments', () => {
    assert.throws(() => new S3Storage({ accessKeyId: 'access', secretAccessKey: 'secret', endpoint: '', bucketName: 'bucket' }), /配置不完整/);
    assert.throws(() => new S3Storage({ accessKeyId: 'access', secretAccessKey: 'secret', endpoint: 'https://s3.example', bucketName: '' }), /配置不完整/);
    const { storage } = createStorage();
    assert.equal(storage.endpoint, 'https://s3.example/base');
    assert.equal(storage.objectUrl('/folder/a b#?.txt'), 'https://s3.example/base/my%20bucket/folder/a%20b%23%3F.txt');
    assert.throws(() => storage.objectUrl('/../../etc/passwd'), /对象路径不合法/);
    assert.throws(() => storage.objectUrl('/../../etc/'), /对象路径不合法/,
        'unsafe paths must not collapse to the bucket root');
    assert.equal(storage.objectUrl('folder/'), 'https://s3.example/base/my%20bucket/folder/');
    assert.throws(() => storage.objectUrl(null), /对象路径不合法/);
    assert.throws(() => storage.objectUrl(''), /对象路径无效/);
});

test('S3 upload, download, and head cover success, range responses, fallback headers, and errors', async () => {
    const { storage, calls } = createStorage();
    let current = ok();
    storage.client.fetch = async (url, options = {}) => { calls.push([String(url), options]); return current; };

    const uploaded = await storage.upload(new Blob(['payload']), 'photo.PNG', '', 12, 34);
    assert.match(uploaded.fileId, /^12\/34\/[a-f0-9-]+\.png$/);
    assert.equal(uploaded.thumbId, null);
    assert.equal(calls[0][1].method, 'PUT');
    assert.equal(calls[0][1].headers['Content-Type'], 'application/octet-stream');
    assert.ok(calls[0][1].body instanceof Blob);
    current = new Response('upstream details', { status: 503 });
    await assert.rejects(storage.upload(new Blob(['x']), 'x.bin', 'application/x-test', 1, 2), /S3 Upload Failed: 503 upstream details/);
    current = { ok: false, status: 500, async text() { throw new Error('unavailable'); } };
    await assert.rejects(storage.upload(new Blob(['x']), 'x.bin', '', 1, 2), /S3 Upload Failed: 500$/);

    current = new Response('full', { status: 200, headers: {
        'Content-Type': 'application/pdf', 'Content-Length': '4', 'ETag': '"etag"',
        'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT', 'Accept-Ranges': 'bytes'
    } });
    const full = await storage.download('folder/file.pdf', 3);
    assert.equal(full.status, 200);
    assert.equal(full.contentType, 'application/pdf');
    assert.deepEqual(full.headers, {
        'Content-Length': '4', 'Accept-Ranges': 'bytes', 'ETag': '"etag"',
        'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
    });
    assert.deepEqual(calls.at(-1)[1], { method: 'GET', headers: {} });

    current = new Response(new Uint8Array([1, 2]), { status: 206, headers: { 'Content-Range': 'bytes 1-2/4', 'Content-Length': '2' } });
    const partial = await storage.download('folder/file.pdf', 3, { range: 'bytes=1-2' });
    assert.equal(partial.status, 206);
    assert.equal(partial.contentType, 'application/octet-stream');
    assert.equal(partial.headers['Content-Range'], 'bytes 1-2/4');
    assert.equal(calls.at(-1)[1].headers.Range, 'bytes=1-2');

    current = new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */4' } });
    assert.deepEqual(await storage.download('x', 1, { range: 'bytes=9-' }), {
        stream: null, status: 416, contentType: null,
        headers: { 'Content-Range': 'bytes */4', 'Accept-Ranges': 'bytes' }
    });
    current = new Response('bad', { status: 502 });
    await assert.rejects(storage.download('x', 1), /S3 Download Error: 502/);

    current = new Response(null, { status: 404 });
    assert.equal(await storage.head('x'), null);
    current = new Response(null, { status: 403 });
    await assert.rejects(storage.head('x'), /S3 Head Error: 403/);
    current = new Response(null, { status: 200, headers: { 'Content-Length': '0' } });
    assert.deepEqual(await storage.head('x'), { size: 0, contentType: null });
});

test('S3 pre-signed URLs clamp expiration and encode optional download response overrides', async () => {
    const { storage } = createStorage();
    const signed = [];
    storage.client.sign = async (url, options) => { signed.push([String(url), options]); return { url: `https://signed.example/${signed.length}` }; };

    assert.equal(await storage.presignDownload('/folder/file.txt', { expires: 0 }), 'https://signed.example/1');
    const downloadUrl = new URL(signed[0][0]);
    assert.equal(downloadUrl.searchParams.get('X-Amz-Expires'), '1');
    assert.equal(signed[0][1].method, 'GET');
    assert.equal(signed[0][1].aws.signQuery, true);

    await storage.presignDownload('file.txt', {
        expires: 99999999, filename: '雪 天.txt', contentType: 'text/plain'
    });
    const overrideUrl = new URL(signed[1][0]);
    assert.equal(overrideUrl.searchParams.get('X-Amz-Expires'), String(7 * 24 * 3600));
    assert.equal(overrideUrl.searchParams.get('response-content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('雪 天.txt')}`);
    assert.equal(overrideUrl.searchParams.get('response-content-type'), 'text/plain');

    await assert.rejects(storage.presignUpload('folder/file.bin', { expires: 60 }), /必须指定有效的 Content-Length/);
    await storage.presignUpload('folder/file.bin', { expires: 60, contentLength: 123 });
    const uploadUrl = new URL(signed[2][0]);
    assert.equal(uploadUrl.searchParams.get('X-Amz-Expires'), '60');
    assert.equal(signed[2][1].method, 'PUT');
    assert.equal(signed[2][1].headers['Content-Length'], '123');
    assert.equal(signed[2][1].aws.signQuery, true);
    assert.equal(signed[2][1].aws.allHeaders, true);

    for (const contentLength of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
        await assert.rejects(storage.presignUpload('folder/file.bin', { contentLength }), /必须指定有效的 Content-Length/);
    }
});

test('S3 connection test and server-side copy report success and sanitized failures', async () => {
    const { storage, calls } = createStorage();
    let current = ok('<ListBucketResult/>');
    storage.client.fetch = async (url, options) => { calls.push([String(url), options]); return current; };
    assert.deepEqual(await storage.test(), { ok: true, message: 'S3 连接成功（存储桶: my bucket）' });
    assert.match(calls.at(-1)[0], /my%20bucket\?list-type=2&max-keys=1/);
    assert.equal(calls.at(-1)[1].method, 'GET');

    current = new Response('x'.repeat(250), { status: 403 });
    await assert.rejects(storage.test(), error => {
        assert.match(error.message, /^S3 连接失败: HTTP 403/);
        assert.ok(error.message.length < 240, 'connection error details are capped');
        return true;
    });
    current = { ok: false, status: 502, async text() { throw new Error('failed to read'); } };
    await assert.rejects(storage.test(), /S3 连接失败: HTTP 502$/);

    current = ok();
    assert.deepEqual(await storage.copy('source folder/a b', 'target/file.txt'), { fileId: 'target/file.txt', thumbId: null });
    assert.equal(calls.at(-1)[1].method, 'PUT');
    assert.equal(calls.at(-1)[1].headers['x-amz-copy-source'], '/my%20bucket/source%20folder/a%20b');
    current = new Response('copy denied', { status: 409 });
    await assert.rejects(storage.copy('a', 'b'), /S3 Copy Failed: 409 copy denied/);
    current = { ok: false, status: 500, async text() { throw new Error('read failed'); } };
    await assert.rejects(storage.copy('a', 'b'), /S3 Copy Failed: 500$/);
});

test('S3 remove is idempotent on 404, batches parallel deletes, cleans empty directories, and reports failures', async () => {
    const { storage, calls } = createStorage();
    let responder = async (url, options) => {
        calls.push([url, options]);
        if (options.method === 'GET') {
            if (url.includes('prefix=occupied%2F')) return ok(xml(item('occupied/file', { size: 1 })));
            if (url.includes('prefix=fail-list%2F')) return new Response('nope', { status: 500 });
            return ok(xml());
        }
        if (url.endsWith('/dir/')) return new Response(null, { status: 204 });
        if (url.endsWith('/occupied/')) return new Response(null, { status: 204 });
        if (url.endsWith('/fail-list/')) return new Response(null, { status: 204 });
        return new Response(null, { status: 404 });
    };
    storage.client.fetch = async (url, options) => responder(String(url), options);
    await storage.remove(null, [], 1);
    await storage.remove([], [], 1);
    await storage.remove([{}], [], 1);

    await storage.remove([{ file_id: 'plain-key' }, { file_id: 'dir/file' }, { file_id: 'occupied/file' }, { file_id: 'fail-list/file' }], [], 1);
    assert.ok(calls.some(([url, options]) => options.method === 'DELETE' && url.endsWith('/dir/')));
    assert.ok(!calls.some(([url, options]) => options.method === 'DELETE' && url.endsWith('/occupied/')),
        'a non-empty directory marker is retained');
    assert.ok(calls.some(([url, options]) => options.method === 'GET' && url.includes('prefix=fail-list%2F')),
        'cleanup errors are swallowed after the object is removed');

    let active = 0;
    let maxActive = 0;
    let completed = 0;
    responder = async (_url, options) => {
        if (options.method === 'DELETE') {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise(resolve => setTimeout(resolve, 1));
            active--;
            completed++;
            return new Response(null, { status: 204 });
        }
        return ok(xml());
    };
    await storage.remove(Array.from({ length: 21 }, (_, i) => ({ file_id: `key-${i}` })), [], 1);
    assert.equal(completed, 21);
    assert.ok(maxActive <= 10, `concurrent deletes capped at ten (observed ${maxActive})`);

    responder = async (url, options) => {
        if (options.method === 'DELETE' && url.endsWith('/bad')) return new Response('no', { status: 500 });
        return new Response(null, { status: 204 });
    };
    await assert.rejects(storage.remove([{ file_id: 'good' }, { file_id: 'bad' }], [], 1), /S3 删除失败：bad: HTTP 500/);
});

test('S3 list parses XML pages, decodes entity variants, rejects HTTP failures, and caps pagination', async () => {
    const { storage, calls } = createStorage();
    let page = 0;
    storage.client.fetch = async (url, options) => {
        calls.push([String(url), options]);
        page++;
        return page === 1
            ? ok(xml(
                item('folder/a&amp;b&#39;c&#x2F;d&#x41;.txt', { size: 9, date: '2026-01-02T03:04:05.000Z' }) +
                item('folder/just-size', { size: 12 }) + '<Contents><Size>999</Size></Contents>' +
                item('folder/no-date') + item('folder/minimal', { size: 0 }),
                '<IsTruncated>true</IsTruncated><NextContinuationToken>token&amp;1</NextContinuationToken>'
            ))
            : ok(xml(item('second/é.txt', { size: 2, date: '2025-04-05T00:00:00Z' })));
    };
    const before = Date.now();
    const listed = await storage.list('folder/');
    assert.equal(listed.length, 5, 'entries without a Key are ignored');
    assert.equal(listed[0].fileId, "folder/a&b'c/dA.txt");
    assert.deepEqual(listed[0], { fileId: "folder/a&b'c/dA.txt", size: 9, updatedAt: Date.parse('2026-01-02T03:04:05.000Z') });
    assert.equal(listed[1].fileId, 'folder/just-size');
    assert.equal(listed[1].size, 12);
    assert.ok(listed[1].updatedAt >= before, 'missing LastModified falls back to current time');
    assert.equal(listed[2].fileId, 'folder/no-date');
    assert.equal(listed[2].size, 0);
    assert.ok(listed[2].updatedAt >= before);
    assert.equal(listed[3].size, 0);
    assert.deepEqual(listed[4], { fileId: 'second/é.txt', size: 2, updatedAt: Date.parse('2025-04-05T00:00:00Z') });
    assert.equal(new URL(calls[0][0]).searchParams.get('prefix'), 'folder/');
    assert.equal(new URL(calls[1][0]).searchParams.get('continuation-token'), 'token&1');

    let invalidPrefixCalls = 0;
    storage.client.fetch = async () => { invalidPrefixCalls++; return new Response('list failed', { status: 502 }); };
    await assert.rejects(storage.list('../../outside'), /S3 对象路径不合法/);
    assert.equal(invalidPrefixCalls, 0, 'an unsafe prefix must not be broadened to a whole-bucket listing');
    await assert.rejects(storage.download('../outside', 1), /S3 对象路径不合法/);
    await assert.rejects(storage.head('../outside'), /S3 对象路径不合法/);
    await assert.rejects(storage.copy('../outside', 'target'), /S3 对象路径不合法/);
    await assert.rejects(storage.copy('source', '../outside'), /S3 对象路径不合法/);
    assert.equal(invalidPrefixCalls, 0, 'invalid object operations must not reach the bucket endpoint');

    storage.client.fetch = async () => ({ ok: false, status: 503, async text() { throw new Error('body failed'); } });
    await assert.rejects(storage.list('x'), /S3 List Error: 503 - $/);

    let callsAtCap = 0;
    storage.client.fetch = async () => {
        callsAtCap++;
        return ok(xml('', '<IsTruncated>true</IsTruncated><NextContinuationToken>again</NextContinuationToken>'));
    };
    await assert.rejects(storage.list(''), /50-page safety limit/);
    assert.equal(callsAtCap, 50);

    storage.client.fetch = async () => ok(xml('', '<IsTruncated>true</IsTruncated>'));
    await assert.rejects(storage.list('prefix'), /missing a continuation token/);
});
