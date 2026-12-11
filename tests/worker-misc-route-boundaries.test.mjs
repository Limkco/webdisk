import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile } from '../src/data.js';
import { addVersion } from '../src/versions.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { S3Storage } from '../src/storage/s3.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const formPost = (app, path, body, ip) => app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip },
    body
});

async function addLocalFile(app, {
    id, name = `${id}.txt`, folderId = app.accounts.tester.rootId,
    fileId = 'stored-object', size = 1, storageType = null, storageId = null
}) {
    await addFile(app.db, {
        message_id: id, fileName: name, mimetype: 'text/plain', file_id: fileId,
        date: Date.now(), size
    }, folderId, app.accounts.tester.id, storageType, storageId);
}

test('setup throttles invalid setup tokens and unproven password resets', async t => {
    const tokenApp = await createTestApp({ config: {}, env: { SETUP_TOKEN: 'valid-setup-token' } });
    t.after(() => tokenApp.d1.close());
    const tokenResponses = [];
    for (let i = 0; i < 11; i++) {
        tokenResponses.push(await formPost(tokenApp, '/setup', 'token=wrong&password=initial-password', '192.0.2.211'));
    }
    assert.ok(tokenResponses.slice(0, 10).every(response => response.status === 403));
    assert.equal(tokenResponses[10].status, 429);
    assert.equal(await tokenResponses[10].text(), '尝试次数过多，请稍后再试');

    const resetApp = await createTestApp({ config: {} });
    t.after(() => resetApp.d1.close());
    const resetResponses = [];
    for (let i = 0; i < 11; i++) {
        resetResponses.push(await formPost(resetApp, '/setup', 'currentPassword=wrong', '192.0.2.212'));
    }
    assert.ok(resetResponses.slice(0, 10).every(response => response.status === 403));
    assert.equal(resetResponses[10].status, 429);
    assert.equal(await resetResponses[10].text(), '尝试次数过多，请稍后再试');
});

test('setup limits successful credential-proven password resets separately', async t => {
    const app = await createTestApp({ config: {}, env: { INITIAL_ADMIN_PASSWORD: 'reset-password-123' } });
    t.after(() => app.d1.close());
    const responses = [];
    for (let i = 0; i < 6; i++) {
        const currentPassword = i === 0 ? 'password123' : 'reset-password-123';
        responses.push(await formPost(app, '/setup', `currentPassword=${currentPassword}`, '192.0.2.213'));
    }
    assert.ok(responses.slice(0, 5).every(response => response.status === 200));
    assert.ok((await responses[0].text()).includes('reset-password-123'));
    assert.equal(responses[5].status, 429);
    assert.equal(await responses[5].text(), '尝试次数过多，请稍后再试');
});

test('search, tag, item metadata, and version routes cover blank, locked, and storage-error paths', async t => {
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://versions.invalid' } },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true } }]
    });
    t.after(() => app.d1.close());

    const rootId = app.accounts.tester.rootId;
    const blankSearch = await app.request('/api/search?q=%20%20');
    assert.deepEqual(await blankSearch.json(), { files: [], folders: [] });
    const nonblankSearch = await app.request('/api/search?q=missing-term');
    assert.deepEqual(await nonblankSearch.json(), { files: [], folders: [] });
    const longSearch = await app.request(`/api/search?q=${'x'.repeat(101)}`);
    assert.equal(longSearch.status, 400);
    assert.equal((await longSearch.json()).message, '搜索关键词过长');
    const emptyTag = await app.request('/api/items/tag?tag=%20');
    assert.deepEqual(await emptyTag.json(), { folders: [], files: [] });

    const folderResponse = await app.json('/api/folder/create', {
        name: 'Locked route item', parentId: app.encryptId(rootId)
    });
    const folderBody = await folderResponse.json();
    assert.equal(folderBody.success, true);
    const folderId = folderBody.folder.id;
    await addLocalFile(app, { id: 'locked-route-version', folderId, fileId: 'locked-key', size: 1, storageType: 'webdav' });
    const lock = await app.json('/api/folder/lock', { folderId: app.encryptId(folderId), password: 'secret' });
    assert.equal(lock.status, 200);

    const lockedMeta = await app.json('/api/item/meta', { itemType: 'file', itemId: 'locked-route-version', starred: true });
    assert.equal(lockedMeta.status, 403);
    assert.match((await lockedMeta.json()).message, /已加密/);
    const lockedVersions = await app.request('/api/file/versions?messageId=locked-route-version');
    assert.equal(lockedVersions.status, 403);
    assert.match((await lockedVersions.json()).message, /已加密/);

    await app.db.run('UPDATE folders SET password = NULL WHERE id = ?', [folderId]);
    await addLocalFile(app, { id: 'version-download-error', fileId: 'current-key', size: 3, storageType: 'webdav' });
    const version = await addVersion(app.db, {
        messageId: 'version-download-error', userId: app.accounts.tester.id,
        fileId: 'history-key', size: 2, storageType: 'webdav'
    });
    const originalDownload = WebDAVStorage.prototype.download;
    const originalError = console.error;
    WebDAVStorage.prototype.download = async () => { throw new Error('history object unavailable'); };
    console.error = () => {};
    try {
        const failedDownload = await app.request(
            `/api/file/version/download?messageId=version-download-error&versionId=${version.id}`
        );
        assert.equal(failedDownload.status, 500);
        assert.equal(await failedDownload.text(), '下载失败');
    } finally {
        WebDAVStorage.prototype.download = originalDownload;
        console.error = originalError;
    }
});

test('version restore rejects insufficient user/source quotas and mismatched mounted history', async t => {
    const userQuotaApp = await createTestApp({
        config: {},
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token', quota: 1,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => userQuotaApp.d1.close());
    await addLocalFile(userQuotaApp, { id: 'user-quota-current', fileId: 'current', size: 1 });
    const userVersion = await addVersion(userQuotaApp.db, {
        messageId: 'user-quota-current', userId: userQuotaApp.accounts.tester.id, fileId: 'history', size: 2
    });
    const userDenied = await userQuotaApp.json('/api/file/version/restore', {
        messageId: 'user-quota-current', versionId: userVersion.id
    });
    assert.equal(userDenied.status, 413);
    assert.equal((await userDenied.json()).message, '存储空间不足');

    const sourceQuotaApp = await createTestApp({
        config: {
            defaultStorageId: 'tiny-source',
            storages: [{ id: 'tiny-source', type: 'webdav', name: 'Tiny', enabled: true, quotaBytes: 1,
                config: { endpoint: 'https://tiny.invalid' } }]
        }
    });
    t.after(() => sourceQuotaApp.d1.close());
    await addLocalFile(sourceQuotaApp, {
        id: 'source-quota-current', fileId: 'current', size: 1, storageType: 'webdav', storageId: 'tiny-source'
    });
    const sourceVersion = await addVersion(sourceQuotaApp.db, {
        messageId: 'source-quota-current', userId: sourceQuotaApp.accounts.tester.id,
        fileId: 'history', size: 2, storageType: 'webdav'
    });
    const sourceDenied = await sourceQuotaApp.json('/api/file/version/restore', {
        messageId: 'source-quota-current', versionId: sourceVersion.id
    });
    assert.equal(sourceDenied.status, 413);
    assert.match((await sourceDenied.json()).message, /存储源「Tiny」空间不足/);

    const mismatchApp = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://history.invalid' } }
    });
    t.after(() => mismatchApp.d1.close());
    await addLocalFile(mismatchApp, {
        id: 'mounted-version-current', fileId: 'current', size: 1, storageType: 'webdav'
    });
    const mismatchedVersion = await addVersion(mismatchApp.db, {
        messageId: 'mounted-version-current', userId: mismatchApp.accounts.tester.id,
        fileId: '.webdisk-versions/other-source/old', size: 1, storageType: 'webdav', storageId: 'removed-source'
    });
    const mismatch = await mismatchApp.json('/api/file/version/restore', {
        messageId: 'mounted-version-current', versionId: mismatchedVersion.id
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).message, '该版本不属于当前 WebDAV 存储源，无法原位恢复');
});

test('mounted save and version restore reject unsafe keys before archiving or touching WebDAV', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'remote', storages: [{
            id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint }
        }] }
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const created = await app.json('/api/folder/create', { name: 'Mounted', parentId: app.encryptId(rootId) });
    assert.equal(created.status, 200);
    const mountId = (await created.json()).folder.id;
    const mounted = await app.json('/api/admin/mount', { folderId: mountId, sourceId: 'remote', path: '/library' });
    assert.equal(mounted.status, 200, await mounted.clone().text());
    await app.settle();
    const requestsBefore = remote.requests.length;

    await addFile(app.db, {
        message_id: 'unsafe-mounted-save', fileName: 'unsafe.txt', mimetype: 'text/plain',
        file_id: '../outside', date: Date.now(), size: 1
    }, mountId, app.accounts.tester.id, 'webdav', 'remote');
    const save = await app.json('/api/file/save', { id: 'unsafe-mounted-save', content: 'replacement' });
    assert.equal(save.status, 400);
    assert.equal((await save.json()).message, 'WebDAV 文件对象路径无效');
    assert.equal(remote.requests.length, requestsBefore, 'invalid mounted object keys must be rejected before remote copy/PUT');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', ['unsafe-mounted-save'])).n, 0);

    await addFile(app.db, {
        message_id: 'unsafe-mounted-restore', fileName: 'restore.txt', mimetype: 'text/plain',
        file_id: 'library/restore.txt', date: Date.now(), size: 1
    }, mountId, app.accounts.tester.id, 'webdav', 'remote');
    const version = await addVersion(app.db, {
        messageId: 'unsafe-mounted-restore', userId: app.accounts.tester.id,
        fileId: '.webdisk-versions/../outside', storageType: 'webdav', storageId: 'remote', size: 2
    });
    const restore = await app.json('/api/file/version/restore', {
        messageId: 'unsafe-mounted-restore', versionId: version.id
    });
    assert.equal(restore.status, 400);
    assert.equal((await restore.json()).message, 'WebDAV 版本对象路径无效');
    assert.equal(remote.requests.length, requestsBefore, 'invalid history keys must be rejected before archiving the current object');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['unsafe-mounted-restore'])).file_id,
        'library/restore.txt');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', ['unsafe-mounted-restore'])).n, 1);
});

test('presign handles empty/unsupported files, KV outages, and adapter failures', async t => {
    const webdavApp = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://presign.invalid' } }
    });
    t.after(() => webdavApp.d1.close());
    await addLocalFile(webdavApp, { id: 'empty-presign', fileId: '', size: 0 });
    await addLocalFile(webdavApp, { id: 'webdav-presign', fileId: 'object-key', size: 2, storageType: 'webdav' });
    const empty = await webdavApp.request('/api/file/presign/empty-presign');
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).message, '空文件没有可直链下载的对象');
    const unsupported = await webdavApp.request('/api/file/presign/webdav-presign');
    assert.equal(unsupported.status, 400);
    assert.equal((await unsupported.json()).supported, false);

    const app = await createTestApp({
        config: {
            storageMode: 's3', metricsEnabled: true,
            s3: { endpoint: 'https://s3.invalid', bucketName: 'bucket', accessKeyId: 'ak', secretAccessKey: 'sk', region: 'auto' }
        }
    });
    t.after(() => app.d1.close());
    await addLocalFile(app, { id: 's3-presign-outage', fileId: 'object-key', size: 4, storageType: 's3' });
    const originalPresign = S3Storage.prototype.presignDownload;
    S3Storage.prototype.presignDownload = async () => 'https://signed.invalid/object';
    const originalGet = app.kv.get.bind(app.kv);
    const originalPut = app.kv.put.bind(app.kv);
    app.kv.get = async (key, options) => {
        if (String(key).startsWith('presign_counted:')) throw new Error('KV read outage');
        return originalGet(key, options);
    };
    app.kv.put = async (key, value, options) => {
        if (String(key).startsWith('presign_counted:')) throw new Error('KV write outage');
        return originalPut(key, value, options);
    };
    try {
        const response = await app.request('/api/file/presign/s3-presign-outage');
        assert.equal(response.status, 200);
        assert.equal((await response.json()).url, 'https://signed.invalid/object');
        await app.settle();
    } finally {
        app.kv.get = originalGet;
        app.kv.put = originalPut;
        S3Storage.prototype.presignDownload = originalPresign;
    }

    S3Storage.prototype.presignDownload = async () => { throw new Error('signing unavailable'); };
    try {
        const failure = await app.request('/api/file/presign/s3-presign-outage');
        assert.equal(failure.status, 500);
        assert.equal((await failure.json()).message, '生成直链失败: signing unavailable');
    } finally {
        S3Storage.prototype.presignDownload = originalPresign;
    }
});
