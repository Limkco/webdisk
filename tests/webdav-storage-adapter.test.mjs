import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDAVStorage } from '../src/storage/webdav.js';

const makeResponse = (status = 200, body = '', headers = {}) => new Response(status === 204 || status === 304 ? null : body, { status, headers });
const fetchRestores = new WeakSet();
const withFetch = (t, handler) => {
    if (!fetchRestores.has(t)) {
        fetchRestores.add(t);
        const original = globalThis.fetch;
        t.after(() => { globalThis.fetch = original; fetchRestores.delete(t); });
    }
    globalThis.fetch = handler;
};
const xmlItem = (href, { collection = false, size = null, type = null, date = null } = {}) => `
  <d:response><d:href>${href}</d:href><d:propstat><d:prop>
    ${collection ? '<d:resourcetype><d:collection/></d:resourcetype>' : ''}
    ${size === null ? '' : `<d:getcontentlength>${size}</d:getcontentlength>`}
    ${type === null ? '' : `<d:getcontenttype>${type}</d:getcontenttype>`}
    ${date === null ? '' : `<d:getlastmodified>${date}</d:getlastmodified>`}
  </d:prop></d:propstat></d:response>`;

function createDav(config = {}) {
    return new WebDAVStorage({ endpoint: 'https://dav.example.test/dav/', ...config });
}

test('WebDAV constructor, auth, URL encoding, endpoint prefix matching, and malformed paths are safe', () => {
    assert.throws(() => new WebDAVStorage(), /配置对象为空/);
    assert.throws(() => new WebDAVStorage({}), /Endpoint 未填写/);
    const dav = createDav({ username: 'alice', password: 's3cret' });
    assert.equal(dav.endpoint, 'https://dav.example.test/dav');
    assert.equal(dav.authHeader, `Basic ${btoa('alice:s3cret')}`);
    assert.deepEqual(dav.authHeaders({ Depth: '1', Authorization: 'old' }), {
        Depth: '1', Authorization: `Basic ${btoa('alice:s3cret')}`
    });
    assert.deepEqual(createDav().authHeaders({ Depth: '0' }), { Depth: '0' });
    assert.equal(dav.urlFor('space name/a&b.txt'), 'https://dav.example.test/dav/space%20name/a%26b.txt');
    assert.equal(dav.dirUrl('/folder/sub'), 'https://dav.example.test/dav/folder/sub/');
    assert.equal(dav.dirUrl(''), 'https://dav.example.test/dav/');
    assert.throws(() => dav.dirUrl('../../escape'), /目录路径不合法/);
    assert.throws(() => dav.dirUrl('/%2e%2e%2fescape'), /目录路径不合法/);
    assert.throws(() => dav.urlFor('../../escape'), /对象路径无效/);
    assert.equal(dav.hrefToKey('/dav/folder/a%20b.txt'), 'folder/a b.txt');
    assert.equal(dav.hrefToKey('https://dav.example.test/dav2/not-an-object'), 'dav2/not-an-object', 'prefix is matched on path segment boundaries');
    assert.equal(dav.hrefToKey('/dav/%E0%A4%A'), '%E0%A4%A', 'malformed percent escapes stay undecoded');

    const invalidEndpoint = new WebDAVStorage({ endpoint: 'not a URL' });
    assert.equal(invalidEndpoint.endpointPath, '');
    assert.equal(invalidEndpoint.hrefToKey('/remote/a'), 'remote/a', 'invalid endpoint parsing keeps the response href');
});

test('ensureDir caches existing/created segments and handles MKCOL compatibility plus failures', async t => {
    const calls = [];
    withFetch(t, async (url, options) => {
        calls.push({ url: String(url), ...options });
        if (options.method === 'PROPFIND' && String(url).endsWith('/alpha/')) return makeResponse(404);
        if (options.method === 'MKCOL' && String(url).endsWith('/alpha/')) return makeResponse(201);
        if (options.method === 'PROPFIND' && String(url).endsWith('/alpha/beta/')) return makeResponse(207);
        throw new Error(`unexpected ${options.method} ${url}`);
    });
    const dav = createDav({ username: 'user', password: 'pass' });
    await dav.ensureDir('/alpha/beta/');
    assert.deepEqual(calls.map(({ method }) => method), ['PROPFIND', 'MKCOL', 'PROPFIND']);
    assert.equal(calls[0].headers.Depth, '0');
    assert.equal(calls[0].headers.Authorization, `Basic ${btoa('user:pass')}`);
    await dav.ensureDir('alpha/beta');
    assert.equal(calls.length, 3, 'cached directory checks are skipped');

    const tolerated = createDav();
    withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(404) : makeResponse(405));
    await tolerated.ensureDir('already-exists');
    assert.ok(tolerated.ensuredDirs.has('already-exists'), 'MKCOL 405 means the collection already exists');

    const createFailure = createDav();
    withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(404) : makeResponse(403, '', {},));
    await assert.rejects(createFailure.ensureDir('cannot-create'), /创建目录失败: 403/);
    assert.equal(createFailure.ensuredDirs.has('cannot-create'), false, 'failed directory creation is retryable');

    const checkFailure = createDav();
    withFetch(t, async () => makeResponse(500, 'failure'));
    await assert.rejects(checkFailure.ensureDir('cannot-check'), /检查目录失败: 500/);
});

test('directory creation, object PUT/upload, and conditional overwrite responses are explicit', async t => {
    const calls = [];
    withFetch(t, async (url, options) => {
        calls.push({ url: String(url), method: options.method, headers: options.headers });
        if (options.method === 'PROPFIND') return makeResponse(207);
        if (options.method === 'MKCOL') return makeResponse(201);
        if (options.method === 'PUT') return makeResponse(201);
        throw new Error('unexpected request');
    });
    const dav = createDav({ username: 'u', password: 'p' });
    const beforeInvalidCreate = calls.length;
    await assert.rejects(dav.createDirectory('../unsafe'), /目录路径不合法/);
    assert.equal(calls.length, beforeInvalidCreate, 'invalid path is rejected before any remote request');
    assert.deepEqual(await dav.createDirectory('/a/b/'), undefined);
    const put = await dav.putObject('/a/b/file.txt', 'payload', '', { overwrite: false });
    assert.deepEqual(put, { fileId: 'a/b/file.txt', thumbId: null });
    const request = calls.find(call => call.method === 'PUT');
    assert.equal(request.headers['Content-Type'], 'application/octet-stream');
    assert.equal(request.headers['If-None-Match'], '*');
    assert.equal(request.headers.Authorization, `Basic ${btoa('u:p')}`);

    const uploaded = await dav.upload('body', 'report.txt', 'text/plain', 5, 9);
    assert.match(uploaded.fileId, /^5\/9\/[0-9a-f-]+\.txt$/);
    assert.equal(uploaded.thumbId, null);
    assert.ok(calls.some(call => call.url.includes(`/${uploaded.fileId}`) && call.method === 'PUT'));

    const rejected = createDav();
    withFetch(t, async () => makeResponse(412));
    await assert.rejects(rejected.putObject('x', 'data', 'text/plain'), /远端已存在同名项目/);
    const rejectedUpload = createDav();
    rejectedUpload.ensureDir = async () => {};
    await assert.rejects(rejectedUpload.upload('body', 'x.txt', 'text/plain', 1, 1), /Upload Failed: 412/);

    const unavailable = createDav();
    withFetch(t, async (url, options) => options.method === 'PROPFIND' ? makeResponse(207) : makeResponse(500, 'oops'));
    await assert.rejects(unavailable.putObject('folder/object', 'data'), /上传失败: 500/);
    await assert.rejects(unavailable.upload('body', 'x.txt', 'text/plain', 1, 1), /Upload Failed: 500/);
    await assert.rejects(dav.putObject('../invalid', 'data'), /对象路径无效/);
});

test('object and directory MOVE handle destination setup, conflicts, unsupported servers, and invalid keys', async t => {
    const calls = [];
    withFetch(t, async (url, options) => {
        calls.push({ url: String(url), method: options.method, headers: options.headers });
        if (options.method === 'PROPFIND') return makeResponse(207);
        return makeResponse(201);
    });
    const dav = createDav();
    assert.deepEqual(await dav.moveObject('old/file.txt', 'new/file.txt'), { fileId: 'new/file.txt' });
    const fileMove = calls.find(call => call.method === 'MOVE');
    assert.equal(fileMove.url, 'https://dav.example.test/dav/old/file.txt');
    assert.equal(fileMove.headers.Destination, 'https://dav.example.test/dav/new/file.txt');
    assert.equal(fileMove.headers.Overwrite, 'F');
    await dav.moveDirectory('old-dir', 'new-parent/new-dir', { overwrite: true });
    const dirMove = calls.filter(call => call.method === 'MOVE').at(-1);
    assert.equal(dirMove.url, 'https://dav.example.test/dav/old-dir/');
    assert.equal(dirMove.headers.Destination, 'https://dav.example.test/dav/new-parent/new-dir/');
    assert.equal(dirMove.headers.Overwrite, 'T');

    for (const method of ['moveObject', 'moveDirectory']) {
        for (const status of [409, 412]) {
            const conflict = createDav();
            withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(207) : makeResponse(status));
            await assert.rejects(conflict[method]('source', 'target'), /远端已存在同名项目/);
        }
        for (const status of [405, 501]) {
            const unsupported = createDav();
            withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(207) : makeResponse(status));
            await assert.rejects(unsupported[method]('source', 'target'), /不支持 MOVE/);
        }
        const failed = createDav();
        withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(207) : makeResponse(500));
        await assert.rejects(failed[method]('source', 'target'), method === 'moveDirectory' ? /移动目录失败: 500/ : /移动失败: 500/);
        await assert.rejects(dav[method]('../bad', 'target'), /路径无效/);
        await assert.rejects(dav[method]('source', '../bad'), /路径无效/);
    }
});

test('download, HEAD, connectivity test, and COPY preserve status and useful headers', async t => {
    const seen = [];
    withFetch(t, async (url, options) => {
        seen.push({ url: String(url), ...options });
        if (options.method === 'GET') return makeResponse(206, 'part', {
            'Content-Type': 'text/plain', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/10',
            'Accept-Ranges': 'bytes', ETag: '"tag"', 'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
        });
        if (options.method === 'HEAD') return makeResponse(200, null, { 'Content-Length': '19', 'Content-Type': 'image/png' });
        if (options.method === 'PROPFIND') return makeResponse(207);
        if (options.method === 'COPY') return makeResponse(201);
        throw new Error('unexpected request');
    });
    const dav = createDav({ username: 'u', password: 'p' });
    const downloaded = await dav.download('a/file', 99, { range: 'bytes=0-3' });
    assert.equal(downloaded.status, 206);
    assert.equal(downloaded.contentType, 'text/plain');
    assert.equal(downloaded.headers['Content-Length'], '4');
    assert.equal(downloaded.headers['Content-Range'], 'bytes 0-3/10');
    assert.equal(downloaded.headers.ETag, '"tag"');
    assert.equal(seen.find(call => call.method === 'GET').headers.Range, 'bytes=0-3');
    assert.equal((await dav.head('a/file')).size, 19);
    assert.deepEqual(await dav.test(), { ok: true, message: 'WebDAV 连接成功' });
    assert.deepEqual(await dav.copy('a/file', 'nested/copy'), { fileId: 'nested/copy', thumbId: null });
    const copy = seen.find(call => call.method === 'COPY');
    assert.equal(copy.headers.Destination, 'https://dav.example.test/dav/nested/copy');
    assert.equal(copy.headers.Overwrite, 'T');
    assert.equal(copy.headers.Authorization, `Basic ${btoa('u:p')}`);

    const range416 = createDav();
    withFetch(t, async () => makeResponse(416, '', { 'Content-Range': 'bytes */10' }));
    assert.deepEqual(await range416.download('bad-range'), {
        stream: null, status: 416, contentType: null,
        headers: { 'Content-Range': 'bytes */10', 'Accept-Ranges': 'bytes' }
    });

    const defaults = createDav();
    withFetch(t, async () => makeResponse(200, null, { 'Content-Length': '', ETag: '' }));
    const plain = await defaults.download('file');
    assert.equal(plain.contentType, 'application/octet-stream');
    assert.deepEqual(plain.headers, { 'Accept-Ranges': 'bytes' });
    const missingHead = createDav();
    withFetch(t, async () => makeResponse(404));
    assert.equal(await missingHead.head('missing'), null);
    await assert.rejects(defaults.download('missing'), /Download Failed: 404/);
    const deniedHead = createDav();
    withFetch(t, async () => makeResponse(403));
    await assert.rejects(deniedHead.head('protected'), /WebDAV HEAD failed: 403/);
    await assert.rejects(defaults.copy('file', '../target'), /复制路径无效/);
    const copyFailure = createDav();
    withFetch(t, async (_url, options) => options.method === 'PROPFIND' ? makeResponse(207) : makeResponse(500));
    await assert.rejects(copyFailure.copy('file', 'nested/target'), /Copy Failed: 500/);

    for (const status of [401, 403]) {
        const auth = createDav();
        withFetch(t, async () => makeResponse(status));
        await assert.rejects(auth.test(), new RegExp(`认证失败: HTTP ${status}`));
    }
    const failedTest = createDav();
    withFetch(t, async () => makeResponse(500));
    await assert.rejects(failedTest.test(), /连接失败: HTTP 500/);
});

test('object/directory deletion distinguish missing items and interpret WebDAV 207 statuses', async t => {
    const dav = createDav();
    let response = makeResponse(204);
    withFetch(t, async (_url, options) => options.method === 'DELETE' ? response : makeResponse(500));
    assert.deepEqual(await dav.deleteObject('file'), { removed: true });
    response = makeResponse(404);
    assert.deepEqual(await dav.deleteObject('missing'), { removed: false });
    await assert.rejects(dav.deleteObject('../bad'), /对象路径无效/);
    response = makeResponse(207);
    await assert.rejects(dav.deleteObject('multi'), /未完全成功的多状态响应/);
    response = makeResponse(500, '', { statusText: 'Server Error' });
    await assert.rejects(dav.deleteObject('broken'), /删除对象失败: 500/);

    response = makeResponse(404);
    assert.deepEqual(await dav.deleteDirectory('missing'), { removed: false });
    response = makeResponse(204);
    assert.deepEqual(await dav.deleteDirectory('folder'), { removed: true });
    response = makeResponse(207, '<d:multistatus><d:status>HTTP/1.1 200 OK</d:status><d:status>HTTP/1.1 404 Not Found</d:status></d:multistatus>');
    assert.deepEqual(await dav.deleteDirectory('partially-missing'), { removed: true });
    response = makeResponse(207, '<d:multistatus><d:status>HTTP/1.1 403 Forbidden</d:status></d:multistatus>');
    await assert.rejects(dav.deleteDirectory('forbidden'), /未完全成功的多状态响应/);
    response = makeResponse(207, '<d:multistatus/>');
    await assert.rejects(dav.deleteDirectory('empty-multistatus'), /未完全成功的多状态响应/);
    response = makeResponse(500, 'error');
    await assert.rejects(dav.deleteDirectory('failed'), /删除目录失败: 500/);
    await assert.rejects(dav.deleteDirectory('/.webdisk-trash'), /目录路径无效/);
    await assert.rejects(dav.deleteDirectory('../escape'), /目录路径无效/);
});

test('remove deletes top-level mapped folders once, skips covered objects, batches files, and reports failures', async t => {
    const requests = [];
    withFetch(t, async (url, options) => {
        requests.push({ url: String(url), method: options.method });
        return makeResponse(204);
    });
    const dav = createDav();
    await dav.remove([], [], 1);
    assert.equal(requests.length, 0);
    await dav.remove([
        { file_id: 'one' }, {}, { file_id: 'remote/inside.txt' },
        ...Array.from({ length: 6 }, (_, i) => ({ file_id: `loose-${i}` }))
    ], [
        { id: 1 },
        { id: 2, mount_path: 'remote' },
        { id: 3, remotePath: 'remote/nested' },
        { id: 4, mount_path: 'another' }
    ], 1);
    const deletes = requests.filter(request => request.method === 'DELETE');
    assert.equal(deletes.filter(request => request.url.endsWith('/remote/')).length, 1);
    assert.equal(deletes.filter(request => request.url.endsWith('/remote/nested/')).length, 0, 'nested mapped folders collapse to the parent');
    assert.equal(deletes.filter(request => request.url.endsWith('/another/')).length, 1);
    assert.equal(deletes.filter(request => request.url.endsWith('/remote/inside.txt')).length, 0, 'objects covered by removed folders are not double-deleted');
    assert.equal(deletes.filter(request => /loose-/.test(request.url)).length, 6);

    const failedCalls = [];
    const broken = createDav();
    withFetch(t, async (url, options) => {
        failedCalls.push({ url: String(url), method: options.method });
        if (String(url).endsWith('/folder/')) return makeResponse(500, '', { statusText: 'folder error' });
        if (String(url).endsWith('/file')) return makeResponse(500, '', { statusText: 'file error' });
        return makeResponse(204);
    });
    await assert.rejects(broken.remove([{ file_id: 'file' }], [{ mount_path: 'folder' }], 7), error => {
        assert.match(error.message, /目录删除失败（folder）/);
        assert.match(error.message, /对象删除失败（file）/);
        return true;
    });
    assert.equal(failedCalls.length, 2, 'file removal continues after a mapped folder failure');
    await assert.rejects(broken.remove([], [{ mount_path: '../unsafe' }], 1), /目录路径无效/);
    await assert.rejects(broken.remove([], [{ mount_path: '/.webdisk-versions' }], 1), /目录路径无效/);
    await assert.rejects(broken.remove([{ file_id: '../unsafe' }], [], 1), /对象路径无效/);
});

test('deleteDirIfEmpty removes only empty directories and logs unexpected failures without throwing', async t => {
    const calls = [];
    const dav = createDav();
    let propfindBody = `${xmlItem('/dav/empty', { collection: true })}`;
    withFetch(t, async (_url, options) => {
        calls.push(options.method);
        if (options.method === 'PROPFIND') return makeResponse(207, propfindBody);
        return makeResponse(204);
    });
    await dav.deleteDirIfEmpty('empty');
    assert.deepEqual(calls, ['PROPFIND', 'DELETE']);
    calls.length = 0;
    propfindBody = `${xmlItem('/dav/nonempty', { collection: true })}${xmlItem('/dav/nonempty/file')}`;
    await dav.deleteDirIfEmpty('nonempty');
    assert.deepEqual(calls, ['PROPFIND']);
    calls.length = 0;
    await dav.deleteDirIfEmpty('bad-response');
    assert.deepEqual(calls, ['PROPFIND']);

    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        withFetch(t, async () => { throw new Error('network down'); });
        await assert.doesNotReject(dav.deleteDirIfEmpty('network-error'));
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
});

test('PROPFIND parser and directory listing handle XML entities, malformed hrefs, sorting, and filtering', async t => {
    const dav = createDav();
    const parsed = dav.parsePropfindResponse([
        xmlItem('/dav/folder/a&amp;b%20x.txt', { size: 12, type: 'text/plain&amp; charset=utf-8', date: 'Tue, 02 Jan 2024 00:00:00 GMT' }),
        xmlItem('/dav/folder/sub/', { collection: true }),
        xmlItem('/dav/folder/bad-date', { date: 'not a date', type: '&#x110000;' }),
        '<d:response><d:propstat><d:prop/></d:propstat></d:response>',
        xmlItem('/dav/')
    ].join(''));
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].key, 'folder/a&b x.txt');
    assert.equal(parsed[0].size, 12);
    assert.equal(parsed[0].contentType, 'text/plain& charset=utf-8');
    assert.equal(parsed[1].isCollection, true);
    assert.equal(Number.isNaN(parsed[2].updatedAt), true);
    assert.equal(parsed[2].contentType, '&#x110000;', 'invalid XML code points remain intact');

    const body = [
        xmlItem('/dav/library/', { collection: true }),
        xmlItem('/dav/library/z-folder/', { collection: true, date: 'Tue, 02 Jan 2024 00:00:00 GMT' }),
        xmlItem('/dav/library/a%20file.txt', { size: 7, type: 'text/plain' }),
        xmlItem('/dav/library/nested/deep.txt', { size: 1 }),
        xmlItem('/dav/other/outside.txt', { size: 1 }),
        xmlItem('/dav/library/.webdisk-versions/', { collection: true }),
        xmlItem('/dav/library/.webdisk-trash/item', { size: 2 }),
        xmlItem('/dav/library/../escape', { size: 3 })
    ].join('');
    withFetch(t, async (_url, options) => {
        assert.equal(options.method, 'PROPFIND');
        assert.equal(options.headers.Depth, '1');
        return makeResponse(207, body);
    });
    const listing = await dav.listDirectory('/library/');
    assert.deepEqual(listing.folders.map(folder => folder.name), ['.webdisk-versions', 'z-folder']);
    assert.deepEqual(listing.files.map(file => file.name), ['a file.txt']);
    assert.equal(listing.files[0].fileId, 'library/a file.txt');

    await assert.rejects(dav.listDirectory('/../../secret'), /路径不合法/);
    await assert.rejects(dav.listDirectory('/.webdisk-trash'), /系统保留目录不可浏览/);
    const missing = createDav();
    withFetch(t, async () => makeResponse(404));
    await assert.rejects(missing.listDirectory('/missing'), /目录不存在/);
    const fileInstead = createDav();
    withFetch(t, async () => makeResponse(207, xmlItem('/dav/library', { size: 2 })));
    await assert.rejects(fileInstead.listDirectory('/library'), /路径不是目录/);
});

test('list uses Depth infinity first, falls back only for unsupported Depth and skips invalid/internal keys', async t => {
    const direct = createDav();
    const requests = [];
    withFetch(t, async (_url, options) => {
        requests.push(options.headers.Depth);
        return makeResponse(207, [
            xmlItem('/dav/base/file.txt', { size: 5 }),
            xmlItem('/dav/base/sub/', { collection: true }),
            xmlItem('/dav/base-other/outside.txt', { size: 1 }),
            xmlItem('/dav/.webdisk-trash/hidden', { size: 1 })
        ].join(''));
    });
    const directFiles = await direct.list('base/');
    assert.deepEqual(directFiles.map(({ fileId, size }) => ({ fileId, size })), [{ fileId: 'base/file.txt', size: 5 }]);
    assert.ok(Number.isFinite(directFiles[0].updatedAt));
    assert.deepEqual(requests, ['infinity']);

    const rootListing = createDav();
    withFetch(t, async () => makeResponse(207, [
        xmlItem('/dav/', { collection: true }),
        xmlItem('/dav/visible.txt', { size: 2 }),
        xmlItem('/dav/.webdisk-trash/private', { size: 3 }),
        xmlItem('/dav/.webdisk-versions/old', { size: 4 })
    ].join('')));
    assert.deepEqual((await rootListing.list('')).map(item => item.fileId), ['visible.txt']);

    const fallback = createDav();
    const fallbackRequests = [];
    withFetch(t, async (url, options) => {
        fallbackRequests.push({ path: new URL(url).pathname, depth: options.headers.Depth });
        if (options.headers.Depth === 'infinity') return makeResponse(403);
        if (new URL(url).pathname.endsWith('/root/')) return makeResponse(207, [
            xmlItem('/dav/root/', { collection: true }),
            xmlItem('/dav/root/sub/', { collection: true }),
            xmlItem('/dav/root/one.txt', { size: 4 })
        ].join(''));
        return makeResponse(207, [
            xmlItem('/dav/root/sub/', { collection: true }),
            xmlItem('/dav/root/sub/two.txt', { size: 8 })
        ].join(''));
    });
    const result = await fallback.list('/root/');
    assert.deepEqual(result.map(file => file.fileId).sort(), ['root/one.txt', 'root/sub/two.txt']);
    assert.deepEqual(fallbackRequests.map(request => request.depth), ['infinity', '1', '1']);

    for (const status of [400, 405, 501]) {
        const compatible = createDav();
        let calls = 0;
        withFetch(t, async (_url, options) => {
            calls++;
            if (options.headers.Depth === 'infinity') return makeResponse(status);
            return makeResponse(207, xmlItem('/dav/a.txt', { size: 1 }));
        });
        assert.equal((await compatible.list('')).length, 1);
        assert.equal(calls, 2);
    }
    const notFallback = createDav();
    withFetch(t, async () => makeResponse(500));
    await assert.rejects(notFallback.list(''), /PROPFIND failed: 500/);
});

test('listRecursive handles missing folders, request errors, repeated directory entries, and filters internal objects', async t => {
    const dav = createDav();
    const visited = [];
    withFetch(t, async (url, options) => {
        const key = new URL(url).pathname;
        visited.push(key);
        if (key.endsWith('/gone/')) return makeResponse(404);
        if (key === '/dav/') return makeResponse(207, [
            xmlItem('/dav/', { collection: true }),
            xmlItem('/dav/gone/', { collection: true }),
            xmlItem('/dav/a/', { collection: true }),
            xmlItem('/dav/a.txt', { size: 3 }),
            xmlItem('/dav/a/', { collection: true }),
            xmlItem('/dav/.webdisk-trash/private', { size: 2 })
        ].join(''));
        if (key.endsWith('/a/')) return makeResponse(207, [
            xmlItem('/dav/a/', { collection: true }),
            xmlItem('/dav/a/deep.txt', { size: 4 }),
            xmlItem('/dav/a/repeat/', { collection: true })
        ].join(''));
        if (key.endsWith('/a/repeat/')) return makeResponse(207, xmlItem('/dav/a/repeat/', { collection: true }));
        throw new Error(`unexpected path ${key}`);
    });
    const files = await dav.listRecursive('');
    assert.deepEqual(files.map(file => file.fileId).sort(), ['a.txt', 'a/deep.txt']);
    assert.equal(new Set(visited).size, visited.length);

    const request404 = createDav();
    withFetch(t, async () => { const error = new Error('gone'); error.status = 404; throw error; });
    assert.deepEqual(await request404.listRecursive('gone'), []);
    const requestFailure = createDav();
    withFetch(t, async () => { const error = new Error('offline'); error.status = 503; throw error; });
    await assert.rejects(requestFailure.listRecursive('root'), /offline/);

    const resultLimit = createDav();
    withFetch(t, async () => makeResponse(207));
    resultLimit.parsePropfindResponse = () => Array.from({ length: 50001 }, (_, index) => ({
        key: `item-${index}`, isCollection: false, size: index, updatedAt: 0
    }));
    await assert.rejects(resultLimit.listRecursive(''), /50000 个对象的安全上限/,
        'refuse to present a truncated listing as complete');

    const requestLimit = createDav();
    let requestCount = 0;
    withFetch(t, async (_url, options) => makeResponse(207, String(requestCount++)));
    requestLimit.parsePropfindResponse = text => [{
        key: `chain/dir-${Number(text) + 1}`, isCollection: true, size: 0, updatedAt: 0
    }];
    await assert.rejects(requestLimit.listRecursive('chain'), /5000 个目录请求的安全上限/);
    assert.equal(requestCount, 5000, 'recursive traversal reports the safety cap instead of silently truncating');
});
