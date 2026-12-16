import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { R2Storage } from '../src/storage/r2.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function addStoredFile(app, { messageId, name, storageId = null, fileId = 'object-key', mimetype = null, size = 0, date = 0 }) {
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    await addFile(app.db, {
        message_id: messageId,
        fileName: name,
        mimetype,
        file_id: fileId,
        thumb_file_id: null,
        tg_message_id: null,
        date,
        size
    }, rootId, userId, 'r2', storageId);
    return { userId, rootId };
}

test('file delivery uses upstream MIME when metadata is absent and handles HEAD, ETag, cache, and 416', async t => {
    const app = await createTestApp({ config: { storageMode: 'r2' }, env: { R2: {} } });
    t.after(() => app.d1.close());
    await addStoredFile(app, { messageId: 'no-mime', name: 'unknown.bin' });

    const originalDownload = R2Storage.prototype.download;
    const calls = [];
    R2Storage.prototype.download = async function (fileId, userId, options) {
        calls.push({ fileId, userId, options });
        if (options?.range === 'bytes=500-') {
            return { stream: null, status: 416, contentType: null, headers: { 'Content-Range': 'bytes */0' } };
        }
        return {
            stream: new Blob(['upstream bytes']).stream(),
            status: 0,
            contentType: 'application/x-upstream',
            headers: null
        };
    };
    try {
        const downloaded = await app.request('/download/proxy/no-mime');
        assert.equal(downloaded.status, 200, 'a missing/zero adapter status falls back to 200');
        assert.equal(downloaded.headers.get('content-type'), 'application/x-upstream');
        assert.equal(downloaded.headers.get('content-disposition'), "attachment; filename*=UTF-8''unknown.bin");
        assert.match(downloaded.headers.get('etag') || '', /^W\/"[0-9a-f]{64}"$/);
        assert.equal(downloaded.headers.get('accept-ranges'), 'bytes');
        assert.equal(await downloaded.text(), 'upstream bytes');
        assert.equal(calls[0].userId, app.accounts.tester.id);

        const countBeforeConditional = calls.length;
        const conditional = await app.request('/download/proxy/no-mime', { headers: { 'If-None-Match': '*' } });
        assert.equal(conditional.status, 304);
        const strongEquivalent = downloaded.headers.get('etag').replace(/^W\//, '');
        const weakComparison = await app.request('/download/proxy/no-mime', {
            headers: { 'If-None-Match': ` ${strongEquivalent} ` }
        });
        assert.equal(weakComparison.status, 304, 'GET If-None-Match uses weak comparison for a weak ETag');
        assert.equal(calls.length, countBeforeConditional, 'matching validators avoid storage I/O');

        const head = await app.request('/download/proxy/no-mime', { method: 'HEAD' });
        assert.equal(head.status, 200);
        assert.equal(await head.text(), '');

        const preview = await app.request('/api/file/preview/no-mime');
        assert.equal(preview.status, 200);
        assert.equal(preview.headers.get('content-disposition'), 'inline');
        assert.equal(preview.headers.get('cache-control'), 'private, max-age=300');
        assert.equal(preview.headers.get('content-type'), 'application/x-upstream');

        const range = await app.request('/download/proxy/no-mime', { headers: { Range: 'bytes=500-' } });
        assert.equal(range.status, 416);
        assert.equal(range.headers.get('content-range'), 'bytes */0');
        assert.equal(await range.text(), '');
    } finally {
        R2Storage.prototype.download = originalDownload;
    }
});

test('mounted WebDAV downloads repair an old mirror key while background sync is pending', async t => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/original.txt', Buffer.from('current remote content'));
    const app = await createTestApp({ config: {
        defaultStorageId: 'dav-current',
        storages: [{ id: 'dav-current', type: 'webdav', name: 'Current', enabled: true,
            config: { endpoint: dav.endpoint } }]
    } });
    let hold = null;
    t.after(async () => {
        hold?.release();
        await app.d1.close();
        await new Promise(resolve => dav.server.close(resolve));
    });

    const userId = app.accounts.tester.id;
    const createdResponse = await app.json('/api/folder/create', {
        name: 'Mounted library', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    const created = await createdResponse.json();
    assert.equal(createdResponse.status, 200);
    assert.equal(created.success, true, JSON.stringify(created));
    const mountResponse = await app.json('/api/admin/mount', {
        folderId: created.folder.id, sourceId: 'dav-current', path: '/library'
    });
    assert.equal(mountResponse.status, 200, await mountResponse.clone().text());

    await addFile(app.db, {
        message_id: 'legacy-mounted-file', fileName: 'original.txt', mimetype: 'text/plain',
        file_id: 'old/legacy-key.txt', thumb_file_id: null, tg_message_id: null,
        date: Date.now() - 1000, size: 12
    }, created.folder.id, userId, 'webdav', 'dav-current');

    hold = dav.holdNext('PROPFIND', '/library');
    const endpoint = `/api/folder/${encodeURIComponent(app.encryptId(created.folder.id))}`;
    const browse = await app.request(endpoint);
    assert.equal(browse.status, 200, await browse.clone().text());
    const firstListing = await browse.json();
    assert.equal(firstListing.sync?.pending, true);
    assert.deepEqual(firstListing.contents.files.map(file => file.name), ['original.txt']);
    const syncStarted = await Promise.race([
        hold.started.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 1000))
    ]);
    assert.equal(syncStarted, true, 'the stale-while-revalidate PROPFIND should be in flight');

    const downloaded = await app.request('/download/proxy/legacy-mounted-file');
    assert.equal(downloaded.status, 200, await downloaded.clone().text());
    assert.equal(await downloaded.text(), 'current remote content');
    assert.ok(dav.requests.some(request => request.method === 'GET' && request.url === '/old/legacy-key.txt'),
        'the original stale key is attempted first');
    assert.ok(dav.requests.some(request => request.method === 'GET' && request.url === '/library/original.txt'),
        'the unique item in the mounted directory is retried');
    const repaired = await app.db.get(
        'SELECT file_id, storage_type, storage_id FROM files WHERE message_id = ?', ['legacy-mounted-file']
    );
    assert.deepEqual(repaired, {
        file_id: 'library/original.txt', storage_type: 'webdav', storage_id: 'dav-current'
    });

    const preview = await app.request('/api/file/preview/legacy-mounted-file');
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.equal(preview.headers.get('content-disposition'), 'inline');
    assert.equal(await preview.text(), 'current remote content');

    hold.release();
    await app.settle();
    const propfindsBeforeRetry = dav.requests.filter(request => request.method === 'PROPFIND'
        && request.url.replace(/\/+$/, '') === '/library').length;
    const secondDownload = await app.request('/download/proxy/legacy-mounted-file');
    assert.equal(secondDownload.status, 200, await secondDownload.clone().text());
    assert.equal(await secondDownload.text(), 'current remote content');
    assert.equal(dav.requests.filter(request => request.method === 'PROPFIND'
        && request.url.replace(/\/+$/, '') === '/library').length, propfindsBeforeRetry,
        'once repaired, future downloads use the updated key without directory enumeration');
});

test('mounted WebDAV recovery never reassigns a file from another or deleted source by name', async t => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/foreign-configured.txt', Buffer.from('must not be served'));
    dav.objects.set('/library/foreign-removed.txt', Buffer.from('must not be served'));
    const app = await createTestApp({ config: {
        defaultStorageId: 'dav-current',
        storages: [
            { id: 'dav-current', type: 'webdav', name: 'Current', enabled: true,
                config: { endpoint: dav.endpoint } },
            { id: 'dav-other', type: 'webdav', name: 'Other', enabled: true,
                config: { endpoint: dav.endpoint } }
        ]
    } });
    t.after(async () => {
        await app.d1.close();
        await new Promise(resolve => dav.server.close(resolve));
    });

    const userId = app.accounts.tester.id;
    const createdResponse = await app.json('/api/folder/create', {
        name: 'Mounted library', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    const created = await createdResponse.json();
    assert.equal(created.success, true, JSON.stringify(created));
    const mountResponse = await app.json('/api/admin/mount', {
        folderId: created.folder.id, sourceId: 'dav-current', path: '/library'
    });
    assert.equal(mountResponse.status, 200, await mountResponse.clone().text());

    for (const file of [
        { messageId: 'foreign-configured', name: 'foreign-configured.txt', storageId: 'dav-other' },
        { messageId: 'foreign-removed', name: 'foreign-removed.txt', storageId: 'removed-dav' }
    ]) {
        await addFile(app.db, {
            message_id: file.messageId, fileName: file.name, mimetype: 'text/plain',
            file_id: `old/${file.name}`, thumb_file_id: null, tg_message_id: null, date: Date.now(), size: 8
        }, created.folder.id, userId, 'webdav', file.storageId);
    }

    const requestsBeforeDelivery = dav.requests.length;
    const originalConsoleError = console.error;
    console.error = () => {};
    try {
        const fromOther = await app.request('/download/proxy/foreign-configured');
        assert.equal(fromOther.status, 500, 'the configured foreign source remains authoritative');
        const fromRemoved = await app.request('/download/proxy/foreign-removed');
        assert.equal(fromRemoved.status, 500, 'a deleted source ID is not rebound to the mounted source');
        assert.equal(await fromRemoved.text(), 'Storage Not Configured');
    } finally {
        console.error = originalConsoleError;
    }

    const deliveryRequests = dav.requests.slice(requestsBeforeDelivery);
    assert.ok(deliveryRequests.some(request => request.method === 'GET'
        && request.url === '/old/foreign-configured.txt'), 'the configured source is tried using its own old key');
    assert.equal(deliveryRequests.some(request => request.method === 'GET'
        && request.url === '/old/foreign-removed.txt'), false);
    assert.equal(deliveryRequests.some(request => request.method === 'GET'
        && request.url.startsWith('/library/')), false, 'neither same-name mounted object is served cross-source');
    assert.equal(deliveryRequests.some(request => request.method === 'PROPFIND'
        && request.url.replace(/\/+$/, '') === '/library'), false,
    'a mismatched explicit source ID must not trigger a mounted-directory lookup');
});

test('disabled file sources do not fall through to the active default storage', async t => {
    const app = await createTestApp({
        config: {
            defaultStorageId: 'active',
            storages: [
                { id: 'active', type: 'r2', name: 'Active', enabled: true, config: {} },
                { id: 'paused', type: 'r2', name: 'Paused', enabled: false, config: {} }
            ]
        },
        env: { R2: {} }
    });
    t.after(() => app.d1.close());
    await addStoredFile(app, { messageId: 'paused-file', name: 'paused.bin', storageId: 'paused' });

    const response = await app.request('/download/proxy/paused-file');
    assert.equal(response.status, 500);
    assert.equal(await response.text(), 'Storage Not Configured');
});

test('file preview and thumbnail deny locked paths and normalize storage download failures', async t => {
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: {} },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const folder = await createFolder(app.db, 'Protected previews', rootId, app.accounts.tester.id);
    await addFile(app.db, {
        message_id: 'protected-preview', fileName: 'protected.png', mimetype: 'image/png',
        file_id: 'protected-object', thumb_file_id: null, date: Date.now(), size: 2
    }, folder.id, app.accounts.tester.id, 'r2');
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-password-hash', folder.id]);

    const lockedPreview = await app.request('/api/file/preview/protected-preview');
    assert.equal(lockedPreview.status, 403);
    assert.match(await lockedPreview.text(), /禁止预览/);
    const lockedThumbnail = await app.request('/api/thumbnail/protected-preview');
    assert.equal(lockedThumbnail.status, 403);

    await app.db.run('UPDATE folders SET password = NULL WHERE id = ?', [folder.id]);
    const originalDownload = R2Storage.prototype.download;
    const originalError = console.error;
    R2Storage.prototype.download = async () => { throw new Error('simulated file read failure'); };
    console.error = () => {};
    try {
        const failedPreview = await app.request('/api/file/preview/protected-preview');
        assert.equal(failedPreview.status, 500);
        assert.equal(await failedPreview.text(), '预览失败');
        const failedThumbnail = await app.request('/api/thumbnail/protected-preview');
        assert.equal(failedThumbnail.status, 404);
        assert.equal(await failedThumbnail.text(), '缩略图不可用');
    } finally {
        R2Storage.prototype.download = originalDownload;
        console.error = originalError;
    }
});
