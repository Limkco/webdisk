import test from 'node:test';
import assert from 'node:assert/strict';
import { createSignedToken } from '../src/crypto.js';
import { createFolder } from '../src/data.js';
import { S3Storage } from '../src/storage/s3.js';
import { createTestApp } from './helpers/test-app.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';

function s3Config(endpoint) {
    return {
        storageMode: 's3',
        s3: { endpoint, bucketName: 'test-bucket', accessKeyId: 'test-key', secretAccessKey: 'test-secret', region: 'us-east-1' }
    };
}

function uploadTicketScope(userId, folderId, key, size, name, conflictMode = 'rename') {
    return `upload:${JSON.stringify([String(userId), String(folderId), key, size, name, conflictMode])}`;
}

async function prepareUpload(app, { folderId = app.accounts.tester.rootId, fileName = 'complete.txt', size = 1 } = {}) {
    const response = await app.json('/api/upload/presign', {
        folderId: app.encryptId(folderId), fileName, size
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    return body;
}

async function complete(app, upload, overrides = {}) {
    return app.json('/api/upload/complete', {
        folderId: app.encryptId(app.accounts.tester.rootId),
        key: upload.key,
        ticket: upload.ticket,
        name: upload.name,
        size: upload.size,
        ...overrides
    });
}

async function rawComplete(app, body) {
    return app.request('/api/upload/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

test('upload completion validates JSON, ticket, destination, key namespace, and safe filename', async t => {
    const s3 = await startFakeS3();
    t.after(() => s3.server.close());
    const app = await createTestApp({ config: s3Config(s3.endpoint) });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const signed = await prepareUpload(app);

    const malformed = await rawComplete(app, '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const noTicket = await app.json('/api/upload/complete', { folderId: app.encryptedRootId, key: signed.key, name: signed.name });
    assert.equal(noTicket.status, 403);
    assert.equal((await noTicket.json()).message, '上传票据无效或已过期');

    for (const overrides of [
        { size: signed.size + 1 },
        { name: 'tampered-name.txt' },
        { conflictMode: 'overwrite' }
    ]) {
        const tampered = await complete(app, signed, overrides);
        assert.equal(tampered.status, 403, JSON.stringify(overrides));
        assert.equal((await tampered.json()).message, '上传票据无效或已过期');
    }

    const invalidFolderId = await complete(app, signed, { folderId: 'not-encrypted' });
    assert.equal(invalidFolderId.status, 400);
    assert.equal((await invalidFolderId.json()).message, '无效的目录 ID');

    const missingFolderData = await app.json('/api/folder/create', {
        name: 'Will disappear', parentId: app.encryptId(rootId)
    });
    const missingFolderId = (await missingFolderData.json()).folder.id;
    const missingFolderUpload = await prepareUpload(app, { folderId: missingFolderId, fileName: 'gone.txt' });
    await app.db.run('DELETE FROM folders WHERE id = ?', [missingFolderId]);
    const missingFolder = await complete(app, missingFolderUpload, { folderId: app.encryptId(missingFolderId) });
    assert.equal(missingFolder.status, 404);
    assert.equal((await missingFolder.json()).message, '目标目录不存在');

    const invalidName = await complete(app, signed, { name: '  ' });
    assert.equal(invalidName.status, 400);
    assert.equal((await invalidName.json()).message, '文件名无效');

    const otherFolderResponse = await app.json('/api/folder/create', {
        name: 'Other', parentId: app.encryptId(rootId)
    });
    const otherFolder = await otherFolderResponse.json();
    assert.equal(otherFolder.success, true);
    const scoped = await prepareUpload(app, { folderId: otherFolder.folder.id, fileName: 'other.txt' });
    const scopedToRootTicket = createSignedToken(uploadTicketScope(
        app.accounts.tester.id, rootId, scoped.key, scoped.size, scoped.name
    ), 30 * 60 * 1000);
    const wrongNamespace = await complete(app, scoped, { ticket: scopedToRootTicket, name: scoped.name });
    assert.equal(wrongNamespace.status, 403);
    assert.equal((await wrongNamespace.json()).message, '对象路径与目标目录不匹配');
});

test('upload completion handles missing storage, missing remote objects, and HEAD network failures', async t => {
    const noStorage = await createTestApp();
    t.after(() => noStorage.d1.close());
    const noStorageKey = `${noStorage.accounts.tester.id}/${noStorage.accounts.tester.rootId}/file.txt`;
    const noStorageTicket = createSignedToken(uploadTicketScope(
        noStorage.accounts.tester.id, noStorage.accounts.tester.rootId, noStorageKey, 1, 'file.txt'
    ));
    const unavailable = await noStorage.json('/api/upload/complete', {
        folderId: noStorage.encryptedRootId, key: noStorageKey, ticket: noStorageTicket, name: 'file.txt', size: 1
    });
    assert.equal(unavailable.status, 500);
    assert.equal((await unavailable.json()).message, '目标目录所在的存储源不可用');

    const absentS3 = await startFakeS3();
    const absent = await createTestApp({ config: s3Config(absentS3.endpoint) });
    t.after(() => absent.d1.close());
    t.after(() => absentS3.server.close());
    const absentUpload = await prepareUpload(absent, { fileName: 'not-uploaded.txt' });
    const missingObject = await complete(absent, absentUpload);
    assert.equal(missingObject.status, 400);
    assert.equal((await missingObject.json()).message, '存储后端未找到已上传的对象');

    const disconnectedS3 = await startFakeS3();
    const disconnected = await createTestApp({ config: s3Config(disconnectedS3.endpoint) });
    t.after(() => disconnected.d1.close());
    const disconnectedUpload = await prepareUpload(disconnected, { fileName: 'offline.txt' });
    await new Promise(resolve => disconnectedS3.server.close(resolve));
    const headFailure = await complete(disconnected, disconnectedUpload);
    assert.equal(headFailure.status, 500);
    assert.match((await headFailure.json()).message, /^无法确认上传结果:/);
});

test('replaying a completed presigned upload does not create another file reference', async t => {
    const s3 = await startFakeS3();
    t.after(() => s3.server.close());
    const app = await createTestApp({ config: s3Config(s3.endpoint) });
    t.after(() => app.d1.close());

    const upload = await prepareUpload(app, { fileName: 'retry-safe.txt', size: 4 });
    const stored = await fetch(upload.url, {
        method: 'PUT', body: 'data', headers: { 'Content-Type': 'text/plain' }
    });
    assert.equal(stored.status, 200);

    const first = await complete(app, upload);
    assert.equal(first.status, 200, await first.clone().text());
    const replay = await complete(app, upload);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal((await replay.json()).alreadyCompleted, true);
    assert.equal(await app.db.get('SELECT COUNT(*) AS count FROM files WHERE file_id = ?', [upload.key]).then(row => row.count), 1);

    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE file_id = ?', [Date.now(), upload.key]);
    const trashedReplay = await complete(app, upload);
    assert.equal(trashedReplay.status, 409, 'a still-valid ticket cannot resurrect a trashed object');

    const concurrent = await prepareUpload(app, { fileName: 'concurrent.txt', size: 3 });
    assert.equal((await fetch(concurrent.url, { method: 'PUT', body: 'new' })).status, 200);
    const concurrentResults = await Promise.all([complete(app, concurrent), complete(app, concurrent)]);
    assert.deepEqual(concurrentResults.map(response => response.status).sort(), [200, 200]);
    assert.equal(await app.db.get('SELECT COUNT(*) AS count FROM files WHERE file_id = ?', [concurrent.key]).then(row => row.count), 1,
        'simultaneous retries of the same ticket must not duplicate the object index');

    const archived = await prepareUpload(app, { fileName: 'archived.txt', size: 3 });
    assert.equal((await fetch(archived.url, { method: 'PUT', body: 'old' })).status, 200);
    assert.equal((await complete(app, archived)).status, 200);
    await app.db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, storage_type, size, created_at)
         VALUES (?, ?, ?, 's3', 3, ?)`,
        ['archived-version', app.accounts.tester.id, archived.key, Date.now()]
    );
    await app.db.run('DELETE FROM files WHERE file_id = ?', [archived.key]);
    const versionReplay = await complete(app, archived);
    assert.equal(versionReplay.status, 409, 'a still-valid ticket cannot re-index a private historical version');
    assert.equal(await app.db.get('SELECT 1 FROM files WHERE file_id = ?', [archived.key]), null);
});

test('completion rejects a backend size mismatch and preserves a failed database insert as a retryable response', async t => {
    const s3 = await startFakeS3();
    t.after(() => s3.server.close());
    const app = await createTestApp({ config: s3Config(s3.endpoint), users: [
        { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token', quota: 10 }
    ] });
    t.after(() => app.d1.close());

    const tooLargeTicket = await prepareUpload(app, { fileName: 'over-quota.txt', size: 1 });
    const uploadedLarge = await fetch(tooLargeTicket.url, {
        method: 'PUT', body: '0123456789-more-than-quota', headers: { 'Content-Type': 'text/plain' }
    });
    assert.equal(uploadedLarge.status, 200);
    const overQuota = await complete(app, tooLargeTicket);
    assert.equal(overQuota.status, 400);
    assert.equal((await overQuota.json()).message, '上传对象大小与预签名请求不一致');
    assert.equal(await app.db.get('SELECT 1 FROM files WHERE file_id = ?', [tooLargeTicket.key]), null,
        'a mismatched remote object is not indexed');

    const dbFailureTicket = await prepareUpload(app, { fileName: 'db-failure.txt', size: 1 });
    const uploaded = await fetch(dbFailureTicket.url, {
        method: 'PUT', body: 'x', headers: { 'Content-Type': 'text/plain' }
    });
    assert.equal(uploaded.status, 200);

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    app.env.DB.prepare = sql => {
        if (/INSERT INTO files/i.test(String(sql))) throw new Error('index temporarily unavailable');
        return originalPrepare(sql);
    };
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    let failed;
    try {
        failed = await complete(app, dbFailureTicket);
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).message, '保存文件记录失败');
    assert.ok(errors.some(args => args[0] === 'Complete presigned upload failed:'));
});

test('completion rejects invalid and over-limit backend size metadata without indexing', async t => {
    const app = await createTestApp({ config: s3Config('https://backend-size.invalid') });
    t.after(() => app.d1.close());
    const originalHead = S3Storage.prototype.head;
    try {
        for (const [reportedSize, status, message] of [
            [Number.NaN, 502, '存储后端返回的文件大小无效'],
            [5 * 1024 ** 3 + 1, 413, '单个文件不能超过 5 GB']
        ]) {
            const upload = await prepareUpload(app, { fileName: `backend-${status}.bin`, size: 1 });
            S3Storage.prototype.head = async () => ({ size: reportedSize, contentType: 'application/octet-stream' });
            const response = await complete(app, upload);
            assert.equal(response.status, status);
            assert.equal((await response.json()).message, message);
            assert.equal(await app.db.get('SELECT 1 FROM files WHERE file_id = ?', [upload.key]), null);
        }
    } finally {
        S3Storage.prototype.head = originalHead;
    }
});

test('presign falls back from folder-source lookup errors and reports unavailable sources or signing failures', async t => {
    const app = await createTestApp({ config: s3Config('https://s3.invalid') });
    t.after(() => app.d1.close());

    const missingSourceFolder = await createFolder(app.db, 'Missing source', app.accounts.tester.rootId,
        app.accounts.tester.id, 'removed-source');
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        const unavailable = await app.json('/api/upload/presign', {
            folderId: app.encryptId(missingSourceFolder.id), fileName: 'unavailable.txt', size: 1
        });
        assert.equal(unavailable.status, 400);
        assert.equal((await unavailable.json()).supported, false);
        assert.ok(warnings.some(args => String(args[0]).includes('removed-source')));
    } finally {
        console.warn = originalWarn;
    }

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    app.env.DB.prepare = sql => {
        if (/^SELECT id, parent_id, storage_id, mount_source_id FROM folders WHERE id = \?$/i.test(String(sql).trim())) {
            throw new Error('folder source lookup unavailable');
        }
        return originalPrepare(sql);
    };
    console.error = () => {};
    try {
        const fallback = await app.json('/api/upload/presign', {
            folderId: app.encryptedRootId, fileName: 'fallback-source.txt', size: 1
        });
        assert.equal(fallback.status, 200, await fallback.clone().text());
        assert.equal((await fallback.json()).supported, true);
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }

    const originalPresign = S3Storage.prototype.presignUpload;
    S3Storage.prototype.presignUpload = async () => { throw new Error('signing unavailable'); };
    try {
        const failure = await app.json('/api/upload/presign', {
            folderId: app.encryptedRootId, fileName: 'signing-error.txt', size: 1
        });
        assert.equal(failure.status, 500);
        assert.equal((await failure.json()).message, '生成上传直链失败: signing unavailable');
    } finally {
        S3Storage.prototype.presignUpload = originalPresign;
    }
});
