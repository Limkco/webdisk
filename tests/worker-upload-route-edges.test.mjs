import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

function userSpec({ quota = 1_000_000, passwordBypass = true } = {}) {
    return {
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token', quota,
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass, storageManage: true }
    };
}

async function uploadRaw(app, path, body, headers = {}) {
    return app.request(path, { method: 'POST', body, headers });
}

test('proxy uploads reject invalid/missing/locked destinations, malformed forms, and missing storage', async t => {
    const noStorage = await createTestApp({ users: [userSpec()] });
    t.after(() => noStorage.d1.close());
    const noStorageResponse = await noStorage.upload([{ name: 'no-storage.txt', content: 'x' }]);
    assert.equal(noStorageResponse.status, 503);
    assert.match((await noStorageResponse.json()).message, /存储源|存储/);

    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } },
        users: [userSpec({ passwordBypass: false })]
    });
    t.after(() => app.d1.close());

    const invalid = await uploadRaw(app, '/upload?folderId=invalid', new FormData());
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).message, '无效的目录 ID');

    const missing = await uploadRaw(
        app, `/upload?folderId=${encodeURIComponent(app.encryptId(999999))}`, new FormData()
    );
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).message, '目标目录不存在');

    const malformedForm = await uploadRaw(
        app,
        `/upload?folderId=${app.folderId}`,
        'not multipart data',
        { 'Content-Type': 'multipart/form-data' }
    );
    assert.equal(malformedForm.status, 400);
    assert.equal((await malformedForm.json()).message, '上传数据解析失败');

    const empty = await app.upload([]);
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).message, '未接收到文件');

    const created = await app.json('/api/folder/create', {
        name: 'Locked Upload', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    const folder = await created.json();
    assert.equal(folder.success, true);
    const locked = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folder.folder.id), password: 'secret'
    });
    assert.equal(locked.status, 200);
    const denied = await app.upload([{ name: 'blocked.txt', content: 'x' }], 'rename', { folderId: folder.folder.id });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).message, '目标目录已加密且未解锁，禁止上传');
});

test('proxy uploads enforce personal and source quotas before writing any file', async t => {
    const personalDav = await startFakeWebDAV();
    t.after(() => personalDav.server.close());
    const personal = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: personalDav.endpoint } },
        users: [userSpec({ quota: 1 })]
    });
    t.after(() => personal.d1.close());
    const personalLimit = await personal.upload([{ name: 'over-user.txt', content: '12' }]);
    assert.equal(personalLimit.status, 413);
    assert.equal((await personalLimit.json()).message, '空间不足');
    assert.equal((await personal.db.get('SELECT COUNT(*) AS n FROM files')).n, 0);

    const sourceDav = await startFakeWebDAV();
    t.after(() => sourceDav.server.close());
    const sourceLimited = await createTestApp({
        config: {
            storages: [{
                id: 'tiny-dav', type: 'webdav', name: 'Tiny DAV', quotaBytes: 2,
                config: { endpoint: sourceDav.endpoint }, enabled: true
            }],
            defaultStorageId: 'tiny-dav'
        },
        users: [userSpec({ quota: 100 })]
    });
    t.after(() => sourceLimited.d1.close());

    const within = await sourceLimited.upload([{ name: 'two-bytes.txt', content: '12' }]);
    assert.equal(within.status, 200);
    assert.equal((await within.json()).success, true);
    const overSource = await sourceLimited.upload([{ name: 'one-more.txt', content: 'x' }]);
    assert.equal(overSource.status, 413);
    assert.match((await overSource.json()).message, /存储源「Tiny DAV」空间不足/);
    assert.equal((await sourceLimited.db.get('SELECT COUNT(*) AS n FROM files')).n, 1);
});

test('thumbnail upload failure is logged but does not fail the primary WebDAV upload', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());
    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const warnings = [];
    globalThis.fetch = async (url, options = {}) => {
        if (options.method === 'PUT' && options.headers?.['Content-Type'] === 'image/jpeg') {
            return new Response('thumbnail failure', { status: 503 });
        }
        return originalFetch(url, options);
    };
    console.warn = (...args) => warnings.push(args);
    let response;
    try {
        response = await app.upload([{ name: 'picture.png', content: 'image-bytes', type: 'image/png', thumb: 'thumb' }]);
    } finally {
        globalThis.fetch = originalFetch;
        console.warn = originalWarn;
    }

    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
    const row = await app.db.get('SELECT file_id, thumb_file_id FROM files WHERE fileName = ?', ['picture.png']);
    assert.ok(row.file_id);
    assert.equal(row.thumb_file_id, null);
    assert.ok(warnings.some(args => args[0] === '缩略图上传失败（不影响文件本身）:'));
});
