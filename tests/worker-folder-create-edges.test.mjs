import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function createFolder(app, body, token = 'test-token') {
    const response = await app.request('/api/folder/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${token}` },
        body: JSON.stringify(body)
    });
    return { response, body: await response.json() };
}

test('folder creation validates input, existence, locks, duplicate names, and mounted WebDAV behavior', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: {
            defaultStorageId: 'dav-main',
            storages: [
                { id: 'dav-main', type: 'webdav', name: 'Main DAV', enabled: true, config: { endpoint: dav.endpoint } },
                { id: 'other-dav', type: 'webdav', name: 'Other DAV', enabled: true, config: { endpoint: 'https://other.invalid' } }
            ]
        },
        users: [
            {
                username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
                permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
            },
            { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' }
        ]
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    const malformed = await app.request('/api/folder/create', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{'
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const noName = await createFolder(app, { name: '  ' });
    assert.equal(noName.response.status, 400);
    assert.equal(noName.body.message, '文件夹名称不能为空');

    const invalidParent = await createFolder(app, { name: 'Invalid parent', parentId: 'not-encrypted' });
    assert.equal(invalidParent.response.status, 400);
    assert.equal(invalidParent.body.message, '无效的父目录');

    const missingParent = await createFolder(app, { name: 'Missing parent', parentId: app.encryptId(999999) });
    assert.equal(missingParent.response.status, 404);
    assert.equal(missingParent.body.message, '父目录不存在');

    const lockedParentResult = await createFolder(app, { name: 'Locked parent', parentId: app.encryptId(rootId) });
    assert.equal(lockedParentResult.body.success, true);
    const lockedParentId = lockedParentResult.body.folder.id;
    const locked = await app.json('/api/folder/lock', {
        folderId: app.encryptId(lockedParentId), password: 'folder-secret'
    });
    assert.equal(locked.status, 200);
    const blocked = await createFolder(app, { name: 'Child', parentId: app.encryptId(lockedParentId) });
    assert.equal(blocked.response.status, 403);
    assert.equal(blocked.body.message, '父目录已加密，请先解锁');

    const duplicateFirst = await createFolder(app, { name: 'Duplicate', parentId: app.encryptId(rootId) });
    assert.equal(duplicateFirst.body.success, true);
    const duplicateAgain = await createFolder(app, { name: 'Duplicate', parentId: app.encryptId(rootId) });
    assert.equal(duplicateAgain.response.status, 409);
    assert.equal(duplicateAgain.body.message, '同名文件夹已存在');

    const adminToken = 'admin-token';
    const adminRootId = app.accounts.admin.rootId;
    const mountResult = await createFolder(app, { name: 'Mount', parentId: app.encryptId(adminRootId) }, adminToken);
    assert.equal(mountResult.body.success, true);
    const mountId = mountResult.body.folder.id;
    const mounted = await app.request('/api/admin/mount', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${adminToken}` },
        body: JSON.stringify({ folderId: mountId, sourceId: 'dav-main', path: '/' })
    });
    assert.equal(mounted.status, 200, await mounted.clone().text());

    const wrongSource = await createFolder(app, {
        name: 'Wrong source', parentId: app.encryptId(mountId), sourceId: 'other-dav'
    }, adminToken);
    assert.equal(wrongSource.response.status, 400);
    assert.equal(wrongSource.body.message, 'WebDAV 挂载目录内不能新建到其他存储源的目录');

    const reserved = await createFolder(app, { name: '.webdisk-trash', parentId: app.encryptId(mountId) }, adminToken);
    assert.equal(reserved.response.status, 400);
    assert.equal(reserved.body.message, '该名称是系统保留名称，不能用于 WebDAV 内容');

    dav.failNext('MKCOL', '/unavailable', 503, 'temporary failure');
    const remoteFailure = await createFolder(app, { name: 'unavailable', parentId: app.encryptId(mountId) }, adminToken);
    assert.equal(remoteFailure.response.status, 400);
    assert.match(remoteFailure.body.message, /WebDAV 创建目录失败/);

    const nested = await createFolder(app, { name: 'nested', parentId: app.encryptId(mountId) }, adminToken);
    assert.equal(nested.response.status, 200, JSON.stringify(nested.body));
    assert.equal(nested.body.success, true);
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [nested.body.folder.id])).mount_path,
        '/nested');
    assert.ok(dav.directories.has('/nested'));
});
