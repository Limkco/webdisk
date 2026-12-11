import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { S3Storage } from '../src/storage/s3.js';
import { createTestApp } from './helpers/test-app.mjs';

const s3 = {
    endpoint: 'https://presign-edges.invalid', bucketName: 'bucket', region: 'auto',
    accessKeyId: 'access-key', secretAccessKey: 'secret-key'
};

const rawJson = (app, path, body) => app.request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body
});

function payload(app, overrides = {}) {
    return {
        folderId: app.encryptId(app.accounts.tester.rootId),
        fileName: 'upload.txt',
        size: 1,
        ...overrides
    };
}

test('upload presign validates payload, destination, limits, quota, names, and S3 signing', async t => {
    const app = await createTestApp({
        config: { storageMode: 's3', s3 },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());

    const malformed = await rawJson(app, '/api/upload/presign', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const badId = await app.json('/api/upload/presign', payload(app, { folderId: 'bad-id' }));
    assert.equal(badId.status, 400);
    assert.equal((await badId.json()).message, '无效的目录 ID');
    const missing = await app.json('/api/upload/presign', payload(app, { folderId: app.encryptId(999999) }));
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).message, '目标目录不存在');

    for (const size of ['not-a-number', '1', -1, null, true, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const invalid = await app.json('/api/upload/presign', payload(app, { size }));
        assert.equal(invalid.status, 400);
        assert.equal((await invalid.json()).message, '文件大小无效');
    }
    const huge = await app.json('/api/upload/presign', payload(app, { size: 5 * 1024 ** 3 + 1 }));
    assert.equal(huge.status, 400);
    assert.equal((await huge.json()).message, '单个文件不能超过 5 GB');

    const invalidName = await app.json('/api/upload/presign', payload(app, { fileName: '   ' }));
    assert.equal(invalidName.status, 400);
    assert.equal((await invalidName.json()).message, '文件名无效');

    const signed = await app.json('/api/upload/presign', payload(app, { conflictMode: 'rename' }));
    assert.equal(signed.status, 200, await signed.clone().text());
    const signedBody = await signed.json();
    assert.equal(signedBody.success, true);
    assert.equal(signedBody.name, 'upload.txt');
    assert.equal(signedBody.size, 1);
    assert.ok(signedBody.url.startsWith('https://presign-edges.invalid/'));
    assert.equal(new URL(signedBody.url).searchParams.get('X-Amz-SignedHeaders'), 'content-length;host');
    assert.ok(signedBody.ticket);
    assert.equal(signedBody.expiresIn, 900);
});

test('upload presign rejects locked folders, unsupported sources, and both user and source quota limits', async t => {
    const locked = await createTestApp({
        config: { storageMode: 's3', s3 },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true } }]
    });
    t.after(() => locked.d1.close());
    const folder = await locked.json('/api/folder/create', {
        name: 'Presign locked', parentId: locked.encryptId(locked.accounts.tester.rootId)
    });
    const folderId = (await folder.json()).folder.id;
    assert.equal((await locked.json('/api/folder/lock', {
        folderId: locked.encryptId(folderId), password: 'secret'
    })).status, 200);
    const lockedResponse = await locked.json('/api/upload/presign', payload(locked, { folderId: locked.encryptId(folderId) }));
    assert.equal(lockedResponse.status, 403);
    assert.equal((await lockedResponse.json()).message, '目标目录已加密且未解锁，禁止上传');

    const unsupported = await createTestApp({ config: {
        storageMode: 'webdav', webdav: { endpoint: 'https://upload-presign-webdav.invalid' }
    } });
    t.after(() => unsupported.d1.close());
    const unsupportedResponse = await unsupported.json('/api/upload/presign', payload(unsupported));
    assert.equal(unsupportedResponse.status, 400);
    assert.equal((await unsupportedResponse.json()).supported, false);

    const userQuota = await createTestApp({
        config: { storageMode: 's3', s3 },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token', quota: 1,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => userQuota.d1.close());
    const userDenied = await userQuota.json('/api/upload/presign', payload(userQuota, { size: 2 }));
    assert.equal(userDenied.status, 413);
    assert.equal((await userDenied.json()).message, '空间不足');

    const sourceQuota = await createTestApp({ config: {
        defaultStorageId: 'tiny-s3',
        storages: [{ id: 'tiny-s3', type: 's3', name: 'Tiny S3', enabled: true, quotaBytes: 1, config: s3 }]
    } });
    t.after(() => sourceQuota.d1.close());
    const sourceDenied = await sourceQuota.json('/api/upload/presign', payload(sourceQuota, { size: 2 }));
    assert.equal(sourceDenied.status, 413);
    assert.match((await sourceDenied.json()).message, /存储源「Tiny S3」空间不足/);
});

test('upload presign refuses an unavailable source and normalizes provider exceptions', async t => {
    const missingSource = await createTestApp({
        config: { defaultStorageId: 'active', storages: [
            { id: 'active', type: 's3', name: 'Active', enabled: true, config: s3 }
        ] }
    });
    t.after(() => missingSource.d1.close());
    await missingSource.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['removed-source', missingSource.accounts.tester.rootId]);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        const response = await missingSource.json('/api/upload/presign', payload(missingSource));
        assert.equal(response.status, 400);
        assert.equal((await response.json()).supported, false);
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.some(args => String(args[0]).includes('removed-source')));

    const signing = await createTestApp({ config: { storageMode: 's3', s3 } });
    t.after(() => signing.d1.close());
    const originalPresign = S3Storage.prototype.presignUpload;
    S3Storage.prototype.presignUpload = async () => { throw new Error('S3 signer unavailable'); };
    try {
        const response = await signing.json('/api/upload/presign', payload(signing));
        assert.equal(response.status, 500);
        assert.equal((await response.json()).message, '生成上传直链失败: S3 signer unavailable');
    } finally {
        S3Storage.prototype.presignUpload = originalPresign;
    }
});

test('upload completion overwrites an indexed S3 file and preserves source identity', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 'primary-s3',
        storages: [{ id: 'primary-s3', type: 's3', name: 'Primary S3', enabled: true, config: s3 }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const folderId = app.accounts.tester.rootId;
    await addFile(app.db, {
        message_id: 'presigned-overwrite', fileName: 'replace.txt', mimetype: 'text/plain',
        file_id: 'old-s3-object', size: 2, date: Date.now()
    }, folderId, userId, 's3', 'primary-s3');

    const presign = await app.json('/api/upload/presign', {
        folderId: app.encryptId(folderId), fileName: 'replace.txt', size: 7, conflictMode: 'overwrite'
    });
    assert.equal(presign.status, 200, await presign.clone().text());
    const upload = await presign.json();
    const key = upload.key;
    const originalHead = S3Storage.prototype.head;
    S3Storage.prototype.head = async requestedKey => {
        assert.equal(requestedKey, key);
        return { size: 7, contentType: 'text/plain; charset=utf-8' };
    };
    try {
        const response = await app.json('/api/upload/complete', {
            key, ticket: upload.ticket, folderId: app.encryptId(folderId), name: upload.name,
            size: upload.size, conflictMode: 'overwrite', contentType: ''
        });
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(await response.json(), { success: true, name: 'replace.txt', size: 7 });
    } finally {
        S3Storage.prototype.head = originalHead;
    }

    const current = await app.db.get('SELECT file_id, size, mimetype, storage_id FROM files WHERE message_id = ?', ['presigned-overwrite']);
    assert.equal(current.file_id, key);
    assert.equal(current.size, 7);
    assert.equal(current.mimetype, 'text/plain; charset=utf-8');
    assert.equal(current.storage_id, 'primary-s3');
    const archived = await app.db.get('SELECT file_id, size, storage_type, storage_id FROM file_versions WHERE message_id = ?', ['presigned-overwrite']);
    assert.deepEqual(archived, { file_id: 'old-s3-object', size: 2, storage_type: 's3', storage_id: 'primary-s3' });
});

test('upload completion enforces source quota using the size confirmed by the storage backend', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 'limited-s3',
        storages: [{ id: 'limited-s3', type: 's3', name: 'Limited S3', enabled: true, quotaBytes: 6, config: s3 }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const folderId = app.accounts.tester.rootId;
    await addFile(app.db, {
        message_id: 'existing-for-quota', fileName: 'quota.txt', mimetype: 'text/plain',
        file_id: 'old-object', size: 2, date: Date.now()
    }, folderId, userId, 's3', 'limited-s3');
    const presign = await app.json('/api/upload/presign', {
        folderId: app.encryptId(folderId), fileName: 'new.txt', size: 2
    });
    assert.equal(presign.status, 200, await presign.clone().text());
    const upload = await presign.json();
    await addFile(app.db, {
        message_id: 'concurrent-quota-growth', fileName: 'concurrent.txt', mimetype: 'text/plain',
        file_id: 'concurrent-object', size: 3, date: Date.now()
    }, folderId, userId, 's3', 'limited-s3');

    const originalHead = S3Storage.prototype.head;
    S3Storage.prototype.head = async requestedKey => {
        assert.equal(requestedKey, upload.key);
        return { size: 2, contentType: 'text/plain' };
    };
    try {
        const response = await app.json('/api/upload/complete', {
            key: upload.key, ticket: upload.ticket, folderId: app.encryptId(folderId),
            name: upload.name, size: upload.size, contentType: ''
        });
        assert.equal(response.status, 413);
        assert.match((await response.json()).message, /存储源「Limited S3」空间不足/);
    } finally {
        S3Storage.prototype.head = originalHead;
    }
    assert.equal(await app.db.get('SELECT 1 FROM files WHERE file_id = ?', [upload.key]), null,
        'an object that exceeds the source quota is not indexed');
});
