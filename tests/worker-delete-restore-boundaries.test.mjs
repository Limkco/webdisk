import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const rawJson = (app, path, body, token = 'test-token') => app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${token}` },
    body
});

async function addFileRow(app, {
    id, folderId = app.accounts.tester.rootId, name = `${id}.txt`, fileId = 'object-key',
    size = 1, storageType = null, storageId = null, deleted = false
}) {
    await addFile(app.db, {
        message_id: id, fileName: name, mimetype: 'text/plain', file_id: fileId,
        size, date: Date.now()
    }, folderId, app.accounts.tester.id, storageType, storageId);
    if (deleted) {
        await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), id]);
    }
}

async function makeMountedApp(t) {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const folderResponse = await app.json('/api/folder/create', {
        name: 'Mount root', parentId: app.encryptId(rootId)
    });
    assert.equal(folderResponse.status, 200);
    const mountId = (await folderResponse.json()).folder.id;
    const mounted = await app.json('/api/admin/mount', { folderId: mountId, sourceId: 'remote', path: '/library' });
    assert.equal(mounted.status, 200, await mounted.clone().text());
    return { app, remote, rootId, mountId, userId: app.accounts.tester.id };
}

test('delete route covers malformed requests, missing/active/root/locked folders, mount contents, and ordinary trash', async t => {
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: 'https://delete.invalid' } }, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;

    const malformed = await rawJson(app, '/api/delete', '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '请求格式错误');

    const missingFile = await app.json('/api/delete', { files: ['missing-delete-file'], folders: [] });
    assert.equal(missingFile.status, 404);
    assert.equal((await missingFile.json()).message, '文件不存在或无权删除');
    const missingFolder = await app.json('/api/delete', { files: [], folders: [999999] });
    assert.equal(missingFolder.status, 404);
    assert.equal((await missingFolder.json()).message, '目录不存在或无权删除');
    const rootDelete = await app.json('/api/delete', { files: [], folders: [rootId] });
    assert.equal(rootDelete.status, 403);
    assert.equal((await rootDelete.json()).message, '不能删除用户根目录');

    const active = await createFolder(app.db, 'Active permanent target', rootId, userId);
    const activePermanent = await app.json('/api/delete', { files: [], folders: [active.id], permanent: true });
    assert.equal(activePermanent.status, 400);
    assert.equal((await activePermanent.json()).message, '只能永久删除回收站中的目录');

    const locked = await createFolder(app.db, 'Locked delete target', rootId, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', locked.id]);
    const lockedDelete = await app.json('/api/delete', { files: [], folders: [locked.id] });
    assert.equal(lockedDelete.status, 403);
    assert.equal((await lockedDelete.json()).message, '目录位于已加密路径，禁止删除');

    const parent = await createFolder(app.db, 'Parent with locked descendant', rootId, userId);
    const child = await createFolder(app.db, 'Locked descendant', parent.id, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', child.id]);
    const descendantDelete = await app.json('/api/delete', { files: [], folders: [parent.id] });
    assert.equal(descendantDelete.status, 403);
    assert.equal((await descendantDelete.json()).message, '目录中包含受密码保护的内容，禁止删除');

    const subtree = await createFolder(app.db, 'Parent with mount', rootId, userId);
    const mountChild = await createFolder(app.db, 'Mount placeholder', subtree.id, userId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, storage_id = ? WHERE id = ?', ['removed-source', 'removed-source', mountChild.id]);
    const mountDelete = await app.json('/api/delete', { files: [], folders: [subtree.id] });
    assert.equal(mountDelete.status, 409);
    assert.equal((await mountDelete.json()).message, '目录中仍有挂载点，请先解除挂载后再删除');

    await addFileRow(app, { id: 'soft-delete-file', fileId: '' });
    const softDeleted = await app.json('/api/delete', { files: ['soft-delete-file'], folders: [] });
    assert.equal(softDeleted.status, 200, await softDeleted.clone().text());
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['soft-delete-file'])).is_deleted, 1);
    const permanentlyDeleted = await app.json('/api/delete', { files: ['soft-delete-file'], folders: [], permanent: true });
    assert.equal(permanentlyDeleted.status, 200, await permanentlyDeleted.clone().text());
    assert.equal(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', ['soft-delete-file']), null);
});

test('delete route accepts password-unlocked file and folder paths', async t => {
    const app = await createTestApp({ config: {
        storageMode: 'telegram', telegram: { botToken: '123456:TEST', chatId: '789' }
    }, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const lockedFolder = await createFolder(app.db, 'Delete after unlock', rootId, userId);
    const lock = await app.json('/api/folder/lock', {
        folderId: app.encryptId(lockedFolder.id), password: 'folder-secret'
    });
    assert.equal(lock.status, 200, await lock.clone().text());
    await addFileRow(app, { id: 'delete-after-unlock', folderId: lockedFolder.id, fileId: '' });

    const denied = await app.json('/api/delete', {
        files: ['delete-after-unlock'], folders: [], permanent: false
    });
    assert.equal(denied.status, 403, 'a locked path still rejects deletion without an unlock credential');

    const auth = await app.json('/api/folder/auth', {
        folderId: app.encryptId(lockedFolder.id), password: 'folder-secret'
    });
    assert.equal(auth.status, 200, await auth.clone().text());
    const authCookie = (auth.headers.get('set-cookie') || '').split(';')[0];
    assert.match(authCookie, new RegExp(`^folder_auth_${lockedFolder.id}=`));
    const deleteWithAuth = (body) => app.request('/api/delete', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: `remember_me=test-token; ${authCookie}`
        },
        body: JSON.stringify(body)
    });

    const softDelete = await deleteWithAuth({
        files: ['delete-after-unlock'], folders: [], permanent: false
    });
    assert.equal(softDelete.status, 200, await softDelete.clone().text());
    assert.equal((await app.db.get(
        'SELECT is_deleted FROM files WHERE message_id = ?', ['delete-after-unlock']
    )).is_deleted, 1);

    const permanentDelete = await deleteWithAuth({
        files: ['delete-after-unlock'], folders: [], permanent: true
    });
    assert.equal(permanentDelete.status, 200, await permanentDelete.clone().text());
    assert.equal(await app.db.get(
        'SELECT message_id FROM files WHERE message_id = ?', ['delete-after-unlock']
    ), null);

    const folderDeleteTarget = await createFolder(app.db, 'Delete locked folder after unlock', rootId, userId);
    const folderLock = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderDeleteTarget.id), password: 'another-secret'
    });
    assert.equal(folderLock.status, 200, await folderLock.clone().text());
    const folderAuth = await app.json('/api/folder/auth', {
        folderId: app.encryptId(folderDeleteTarget.id), password: 'another-secret'
    });
    assert.equal(folderAuth.status, 200, await folderAuth.clone().text());
    const folderAuthCookie = (folderAuth.headers.get('set-cookie') || '').split(';')[0];
    const folderDelete = await app.request('/api/delete', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: `remember_me=test-token; ${folderAuthCookie}`
        },
        body: JSON.stringify({ files: [], folders: [folderDeleteTarget.id], permanent: false })
    });
    assert.equal(folderDelete.status, 200, await folderDelete.clone().text());
    assert.equal((await app.db.get(
        'SELECT is_deleted FROM folders WHERE id = ?', [folderDeleteTarget.id]
    )).is_deleted, 1);
});

test('trash restore refuses locked file paths and folders containing locked descendants', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;

    const lockedFolder = await createFolder(app.db, 'Locked trashed file parent', rootId, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', lockedFolder.id]);
    await addFileRow(app, { id: 'locked-trashed-file', folderId: lockedFolder.id, deleted: true });
    const lockedFileRestore = await app.json('/api/trash/restore', {
        files: ['locked-trashed-file'], folders: [], conflictMode: 'rename'
    });
    assert.equal(lockedFileRestore.status, 403);
    assert.equal((await lockedFileRestore.json()).message, '已加密路径中的项目不能在未解锁时恢复');

    const parent = await createFolder(app.db, 'Trashed parent with locked child', rootId, userId);
    const child = await createFolder(app.db, 'Locked child in trash', parent.id, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['locked-hash', child.id]);
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?)', [Date.now(), parent.id, child.id]);
    const lockedTreeRestore = await app.json('/api/trash/restore', {
        files: [], folders: [parent.id], conflictMode: 'rename'
    });
    assert.equal(lockedTreeRestore.status, 403);
    assert.equal((await lockedTreeRestore.json()).message, '受密码保护的目录不能在未授权时恢复');
});

test('mounted WebDAV trash restores via folder selection or root fallback and rejects a source mismatch', async t => {
    const { app, remote, rootId, mountId, userId } = await makeMountedApp(t);
    const globalMountDelete = await app.json('/api/delete', { files: [], folders: [mountId] });
    assert.equal(globalMountDelete.status, 409);
    assert.equal((await globalMountDelete.json()).message, '目录中仍有挂载点，请先解除挂载后再删除');
    const nested = await createFolder(app.db, 'Trash parent', mountId, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/Trash parent', nested.id]);
    await addFileRow(app, {
        id: 'restore-by-folder', folderId: nested.id, name: 'in-folder.txt',
        fileId: '.webdisk-trash/in-folder', size: 10, storageType: 'webdav', storageId: 'remote', deleted: true
    });
    remote.objects.set('/.webdisk-trash/in-folder', Buffer.from('folder content'));
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), nested.id]);

    const byFolder = await app.json('/api/trash/restore', { files: [], folders: [nested.id], conflictMode: 'rename' });
    assert.equal(byFolder.status, 200, await byFolder.clone().text());
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['restore-by-folder'])).is_deleted, 0);
    assert.ok(remote.objects.has('/library/Trash%20parent/in-folder.txt'), `remote keys: ${JSON.stringify([...remote.objects.keys()])}; row: ${JSON.stringify(await app.db.get('SELECT file_id, folder_id, is_deleted FROM files WHERE message_id = ?', ['restore-by-folder']))}`);
    assert.equal(remote.objects.get('/library/Trash%20parent/in-folder.txt').toString(), 'folder content');

    const deletedParent = await createFolder(app.db, 'Deleted destination', mountId, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/Deleted destination', deletedParent.id]);
    await addFileRow(app, {
        id: 'restore-to-root', folderId: deletedParent.id, name: 'root-fallback.txt',
        fileId: '.webdisk-trash/root-fallback', size: 7, storageType: 'webdav', storageId: 'remote', deleted: true
    });
    remote.objects.set('/.webdisk-trash/root-fallback', Buffer.from('root content'));
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), deletedParent.id]);

    const rootFallback = await app.json('/api/trash/restore', {
        files: ['restore-to-root'], folders: [], conflictMode: 'rename'
    });
    assert.equal(rootFallback.status, 200, await rootFallback.clone().text());
    const restoredAtRoot = await app.db.get('SELECT folder_id, is_deleted, file_id FROM files WHERE message_id = ?', ['restore-to-root']);
    assert.equal(restoredAtRoot.folder_id, rootId);
    assert.equal(restoredAtRoot.is_deleted, 0);
    assert.ok(remote.objects.has(`/${restoredAtRoot.file_id}`));
    assert.equal(remote.objects.get(`/${restoredAtRoot.file_id}`).toString(), 'root content');

    await addFileRow(app, {
        id: 'restore-cross-source', name: 'cross-source.txt', fileId: '.webdisk-trash/cross-source',
        size: 1, storageType: 'webdav', storageId: 'removed-source', deleted: true
    });
    const crossSource = await app.json('/api/trash/restore', {
        files: ['restore-cross-source'], folders: [], conflictMode: 'rename'
    });
    assert.equal(crossSource.status, 400);
    assert.equal((await crossSource.json()).message, '不能跨存储源恢复 WebDAV 文件');

    const moveMount = await app.json('/api/move', {
        files: [], folders: [mountId], targetFolderId: app.encryptId(rootId)
    });
    assert.equal(moveMount.status, 403);
    assert.equal((await moveMount.json()).message, '不能移动全局挂载入口');

    await addFileRow(app, {
        id: 'permanent-mounted-delete', folderId: mountId, name: 'remote-delete.txt',
        fileId: 'library/remote-delete.txt', size: 4, storageType: 'webdav', storageId: 'remote'
    });
    remote.objects.set('/library/remote-delete.txt', Buffer.from('remove me'));
    const permanentDelete = await app.json('/api/delete', {
        files: ['permanent-mounted-delete'], folders: [], permanent: true
    });
    assert.equal(permanentDelete.status, 200, await permanentDelete.clone().text());
    assert.equal(remote.objects.has('/library/remote-delete.txt'), false);
    assert.equal(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', ['permanent-mounted-delete']), null);
});

test('users without password bypass can restore ordinary trash from an unlocked path', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    await addFileRow(app, { id: 'ordinary-trash-without-bypass', fileId: 'object-key', deleted: true });
    const restored = await app.json('/api/trash/restore', {
        files: ['ordinary-trash-without-bypass'], folders: [], conflictMode: 'rename'
    });
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['ordinary-trash-without-bypass'])).is_deleted, 0);
});

test('hidden mount aliases cannot be restored, and mounted routes fail safely when adapter methods are missing', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'remote', storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }] },
        users: [
            { username: 'owner', password: 'password123', isAdmin: true, session: 'owner-token' },
            { username: 'viewer', password: 'password123', isAdmin: false, session: 'viewer-token',
                permissions: { ...DEFAULT_USER_PERMISSIONS, viewHidden: false, passwordBypass: false, storageManage: true } }
        ]
    });
    t.after(() => app.d1.close());
    const ownerId = app.accounts.owner.id;
    const ownerRoot = app.accounts.owner.rootId;
    const warm = await app.request('/api/user/me', { headers: { Cookie: 'remember_me=owner-token' } });
    assert.equal(warm.status, 200);
    const mount = await createFolder(app.db, 'Shared mount', ownerRoot, ownerId, 'remote');
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', mount.id]);
    const { ensureGlobalMountAliasesForAllUsers } = await import('../src/data.js');
    await ensureGlobalMountAliasesForAllUsers(app.db);
    const viewerId = app.accounts.viewer.id;
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, viewerId]);
    assert.ok(alias);
    await app.db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [mount.id, viewerId, ownerId, Date.now()]
    );
    const hiddenDelete = await rawJson(app, '/api/delete', JSON.stringify({ files: [], folders: [alias.alias_folder_id] }), 'viewer-token');
    assert.equal(hiddenDelete.status, 404);
    assert.equal((await hiddenDelete.json()).message, '目录不存在或无权删除');
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), alias.alias_folder_id]);
    const hidden = await rawJson(app, '/api/trash/restore', JSON.stringify({ files: [], folders: [alias.alias_folder_id] }), 'viewer-token');
    assert.equal(hidden.status, 404, await hidden.clone().text());
    assert.equal((await hidden.json()).message, '目录不存在或无权恢复');

    const mountedApp = await makeMountedApp(t);
    const fileId = 'missing-adapter-method-file';
    await addFileRow(mountedApp.app, {
        id: fileId, folderId: mountedApp.mountId, name: 'existing.txt',
        fileId: 'library/existing.txt', size: 1, storageType: 'webdav', storageId: 'remote'
    });
    const originalPutObject = WebDAVStorage.prototype.putObject;
    const originalCreateDirectory = WebDAVStorage.prototype.createDirectory;
    WebDAVStorage.prototype.putObject = undefined;
    WebDAVStorage.prototype.createDirectory = undefined;
    try {
        const save = await mountedApp.app.json('/api/file/save', { id: fileId, content: 'new content' });
        assert.equal(save.status, 400);
        assert.equal((await save.json()).message, '当前 WebDAV 存储源不支持在线写入');

        const upload = await mountedApp.app.upload([{ name: 'missing-put-object.txt', content: 'x' }], 'rename', { folderId: mountedApp.mountId });
        assert.equal(upload.status, 400);
        assert.equal((await upload.json()).message, 'WebDAV 挂载目录必须使用对应的 WebDAV 存储源');

        const folder = await mountedApp.app.json('/api/folder/create', {
            name: 'missing-create-directory', parentId: mountedApp.app.encryptId(mountedApp.mountId)
        });
        assert.equal(folder.status, 400);
        assert.equal((await folder.json()).message, '当前 WebDAV 存储源不支持新建目录');
    } finally {
        WebDAVStorage.prototype.putObject = originalPutObject;
        WebDAVStorage.prototype.createDirectory = originalCreateDirectory;
    }
});
