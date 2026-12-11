import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { R2Storage } from '../src/storage/r2.js';
import { createTestApp } from './helpers/test-app.mjs';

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
        assert.equal(downloaded.headers.get('etag'), 'W/"no-mime-0-0"');
        assert.equal(downloaded.headers.get('accept-ranges'), 'bytes');
        assert.equal(await downloaded.text(), 'upstream bytes');
        assert.equal(calls[0].userId, app.accounts.tester.id);

        const countBeforeConditional = calls.length;
        const conditional = await app.request('/download/proxy/no-mime', { headers: { 'If-None-Match': '*' } });
        assert.equal(conditional.status, 304);
        assert.equal(calls.length, countBeforeConditional, 'a matching validator avoids storage I/O');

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
