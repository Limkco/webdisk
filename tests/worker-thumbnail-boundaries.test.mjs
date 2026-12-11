import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { R2Storage } from '../src/storage/r2.js';
import { createTestApp } from './helpers/test-app.mjs';

async function seed(app, { messageId, name, fileId, thumbFileId = null, mimetype = 'image/png', storageId = null, folderId = app.accounts.tester.rootId }) {
    await addFile(app.db, {
        message_id: messageId, fileName: name, mimetype, file_id: fileId,
        thumb_file_id: thumbFileId, size: 10, date: Date.now()
    }, folderId, app.accounts.tester.id, 'r2', storageId);
}

test('thumbnail route handles missing/empty/disabled objects and falls back from broken thumbnail keys', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 'active',
        storages: [
            { id: 'active', type: 'r2', name: 'Active', enabled: true, config: {} },
            { id: 'paused', type: 'r2', name: 'Paused', enabled: false, config: {} }
        ]
    }, env: { R2: {} }, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    await seed(app, { messageId: 'thumb-original', name: 'original.png', fileId: 'original-key', thumbFileId: null });
    await seed(app, { messageId: 'thumb-broken', name: 'broken.png', fileId: 'fallback-key', thumbFileId: 'broken-thumb' });
    await seed(app, { messageId: 'thumb-broken-both', name: 'broken-both.png', fileId: 'fallback-fails', thumbFileId: 'broken-thumb-both' });
    await seed(app, { messageId: 'thumb-empty', name: 'empty.png', fileId: '', thumbFileId: null });
    await seed(app, { messageId: 'thumb-paused', name: 'paused.png', fileId: 'paused-key', thumbFileId: null, storageId: 'paused' });
    const lockedFolderResponse = await app.json('/api/folder/create', {
        name: 'Thumbnail locked', parentId: app.encryptId(rootId)
    });
    assert.equal(lockedFolderResponse.status, 200);
    const lockedFolderId = (await lockedFolderResponse.json()).folder.id;
    await seed(app, { messageId: 'thumb-locked', name: 'locked.png', fileId: 'locked-key', folderId: lockedFolderId });
    await app.json('/api/folder/lock', { folderId: app.encryptId(lockedFolderId), password: 'secret' });

    const originalDownload = R2Storage.prototype.download;
    const calls = [];
    R2Storage.prototype.download = async function (fileId) {
        calls.push(fileId);
        if (fileId === 'broken-thumb') throw new Error('thumbnail is missing');
        if (fileId === 'broken-thumb-both' || fileId === 'fallback-fails') throw new Error(`object missing: ${fileId}`);
        if (fileId === 'opaque-thumb') {
            return { stream: new Blob(['thumbnail']).stream(), contentType: 'application/octet-stream', headers: null };
        }
        if (fileId === 'image-thumb') {
            return { stream: new Blob(['image']).stream(), contentType: 'image/webp', headers: { 'X-Source': 'thumbnail' } };
        }
        return { stream: new Blob([`body:${fileId}`]).stream(), contentType: 'image/png', headers: null };
    };
    const originalError = console.error;
    console.error = () => {};
    try {
        const missing = await app.request('/api/thumbnail/not-found');
        assert.equal(missing.status, 404);
        const empty = await app.request('/api/thumbnail/thumb-empty');
        assert.equal(empty.status, 404);
        const paused = await app.request('/api/thumbnail/thumb-paused');
        assert.equal(paused.status, 500);
        const locked = await app.request('/api/thumbnail/thumb-locked');
        assert.equal(locked.status, 403);

        const original = await app.request('/api/thumbnail/thumb-original');
        assert.equal(original.status, 200);
        assert.equal(original.headers.get('content-type'), 'image/png');
        assert.equal(await original.text(), 'body:original-key');

        await seed(app, { messageId: 'thumb-opaque', name: 'opaque.png', fileId: 'opaque-original', thumbFileId: 'opaque-thumb' });
        const opaque = await app.request('/api/thumbnail/thumb-opaque');
        assert.equal(opaque.status, 200);
        assert.equal(opaque.headers.get('content-type'), 'image/jpeg');
        assert.equal(opaque.headers.get('cache-control'), 'private, max-age=3600');

        await seed(app, { messageId: 'thumb-image', name: 'image.png', fileId: 'image-original', thumbFileId: 'image-thumb' });
        const image = await app.request('/api/thumbnail/thumb-image');
        assert.equal(image.status, 200);
        assert.equal(image.headers.get('content-type'), 'image/webp');
        assert.equal(image.headers.get('x-source'), 'thumbnail');

        const fallback = await app.request('/api/thumbnail/thumb-broken');
        assert.equal(fallback.status, 200);
        assert.equal(await fallback.text(), 'body:fallback-key');

        const failedFallback = await app.request('/api/thumbnail/thumb-broken-both');
        assert.equal(failedFallback.status, 404);
        assert.deepEqual(calls.slice(-2), ['broken-thumb-both', 'fallback-fails']);
    } finally {
        R2Storage.prototype.download = originalDownload;
        console.error = originalError;
    }
});
