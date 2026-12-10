import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { getSingleSourceUsage } from '../src/data.js';

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    webdav.objects.set('/seed.txt', Buffer.from('seed'));

    const app = await createTestApp({
        config: {},
        users: [
            { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
            { username: 'alice', password: 'password123', session: 'alice-token' },
            { username: 'bob', password: 'password123', session: 'bob-token' }
        ]
    });
    t.after(() => app.d1.close());

    const requestAs = (username, path, init = {}) => app.request(path, {
        ...init,
        headers: { ...(init.headers || {}), cookie: `remember_me=${app.accounts[username].token}` }
    });
    const jsonAs = (username, path, body, init = {}) => requestAs(username, path, {
        ...init,
        method: init.method || 'POST',
        headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        body: JSON.stringify(body)
    });

    const created = await jsonAs('admin', '/api/admin/storages', {
        type: 'webdav',
        name: 'Team WebDAV',
        config: { endpoint: webdav.endpoint },
        mountFolder: 'Team',
        mountPath: '/'
    });
    assert.equal(created.status, 200);
    const source = await created.json();
    assert.equal(source.success, true);
    const mount = app.d1.query(
        'SELECT id, name, mount_source_id, mount_path FROM folders WHERE user_id = ? AND mount_source_id = ?',
        [app.accounts.admin.id, source.id]
    )[0];
    assert.ok(mount);

    return { app, webdav, requestAs, jsonAs, sourceId: source.id, mount };
}

async function shareWith(app, jsonAs, mountId, username) {
    const settingsResponse = await app.request(`/api/admin/mount-shares?folderId=${mountId}`, {
        headers: { cookie: `remember_me=${app.accounts.admin.token}` }
    });
    assert.equal(settingsResponse.status, 200);
    const settings = await settingsResponse.json();
    const target = settings.users.find(user => user.username === username);
    assert.ok(target, `expected ${username} in share target list`);
    const response = await jsonAs('admin', '/api/admin/mount-shares', { folderId: mountId, userId: target.id });
    assert.equal(response.status, 200);
    return response.json();
}

test('挂载目录可按用户授权完全读写，撤销只移除别名不删除远端文件', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);

    const createdShare = await shareWith(app, jsonAs, mount.id, 'alice');
    assert.equal(createdShare.success, true);
    const aliceSharesResponse = await requestAs('alice', '/api/mount-shares/received');
    assert.equal(aliceSharesResponse.status, 200);
    const aliceShares = await aliceSharesResponse.json();
    assert.equal(aliceShares.folders.length, 1);
    assert.equal(aliceShares.folders[0].sharedBy, 'admin');
    const aliasId = aliceShares.folders[0].id;

    const normalRoot = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(app.accounts.alice.rootId))}`);
    assert.equal(normalRoot.status, 200);
    assert.ok(!normalRoot.headers.get('content-type')?.includes('text/html'));
    assert.equal((await normalRoot.json()).contents.folders.some(folder => folder.id === aliasId), false,
        '共享挂载别名只出现在“共享给我”，不应重复显示在个人目录树');

    const bobShares = await (await requestAs('bob', '/api/mount-shares/received')).json();
    assert.deepEqual(bobShares.folders, [], '未获授权的用户看不到共享目录');
    const forbiddenFolder = await requestAs('bob', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`);
    assert.equal(forbiddenFolder.status, 404, '共享目录别名属于 Alice，Bob 不能直接猜 ID 访问');

    // 访问共享目录时，从同一 WebDAV 路径同步内容到接收者的个人镜像记录。
    const adminListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.equal(adminListing.status, 200);
    const aliceListing = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`);
    assert.equal(aliceListing.status, 200);
    const aliceContents = (await aliceListing.json()).contents;
    const seed = aliceContents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed, '共享用户应看到远端已有文件');

    const quota = await (await requestAs('alice', '/api/user/quota')).json();
    assert.equal(quota.used, 0, '共享镜像内容不重复计入接收者的个人配额');
    const sourceUsage = await getSingleSourceUsage(app.db, sourceId, sourceId);
    assert.equal(sourceUsage.files, 1, '同一物理 WebDAV 对象不能因多个用户的镜像记录而重复计入源用量');
    assert.equal(sourceUsage.bytes, 4);

    const seedRow = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ?',
        [app.accounts.alice.id, aliasId, 'seed.txt']
    )[0];
    const savedSeed = await jsonAs('alice', '/api/file/save', { id: seedRow.message_id, content: 'edited by Alice' });
    assert.equal(savedSeed.status, 200);
    const seedVersion = app.d1.query(
        'SELECT file_id FROM file_versions WHERE user_id = ? AND message_id = ?',
        [app.accounts.alice.id, seedRow.message_id]
    )[0];
    assert.ok(seedVersion);
    const remoteVersionKey = `/${String(seedVersion.file_id).replace(/^\/+/, '')}`;
    assert.ok(webdav.objects.has(remoteVersionKey), '共享挂载上的在线编辑会将旧版本保存在同一 WebDAV 源');

    // 完全读写：上传文件、新建子目录、重命名和删除都落在共享的同一路径。
    const form = new FormData();
    form.append('files', new File(['from alice'], 'alice.txt', { type: 'text/plain' }), 'alice.txt');
    const uploaded = await requestAs('alice', `/upload?folderId=${encodeURIComponent(app.encryptId(aliasId))}&conflictMode=rename`, {
        method: 'POST', body: form
    });
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).results[0].success, true);
    assert.ok([...webdav.objects.keys()].some(key => key.endsWith('/alice.txt')));
    const ownerAfterUpload = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.ok((await ownerAfterUpload.json()).contents.files.some(file => file.name === 'alice.txt'),
        '拥有者能看到共享者上传的文件');

    const createdFolder = await jsonAs('alice', '/api/folder/create', {
        name: 'docs', parentId: app.encryptId(aliasId)
    });
    assert.equal(createdFolder.status, 200);
    assert.equal((await createdFolder.json()).success, true);
    assert.ok([...webdav.directories].some(path => path.endsWith('/docs')));

    const aliceFile = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ?',
        [app.accounts.alice.id, aliasId, 'alice.txt']
    )[0];
    assert.ok(aliceFile);
    const renamed = await jsonAs('alice', '/api/rename', {
        type: 'file', id: aliceFile.message_id, name: 'renamed.txt'
    });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).success, true);
    assert.ok([...webdav.objects.keys()].some(key => key.endsWith('/renamed.txt')));

    const moveOut = await jsonAs('alice', '/api/move', {
        files: [aliceFile.message_id], folders: [], targetFolderId: app.encryptId(app.accounts.alice.rootId)
    });
    assert.equal(moveOut.status, 403, '共享内容不能通过移动逃离授权的远端目录');

    const aliceDocs = app.d1.query(
        'SELECT id FROM folders WHERE user_id = ? AND parent_id = ? AND name = ?',
        [app.accounts.alice.id, aliasId, 'docs']
    )[0];
    const moveWithinShare = await jsonAs('alice', '/api/move', {
        files: [aliceFile.message_id], folders: [], targetFolderId: app.encryptId(aliceDocs.id)
    });
    assert.equal(moveWithinShare.status, 200, '完全读写允许在同一授权挂载目录内移动内容');
    assert.ok([...webdav.objects.keys()].some(key => key.endsWith('/docs/renamed.txt')));

    const ownerAfterRename = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.equal(ownerAfterRename.status, 200);
    const ownerAfterRenameBody = await ownerAfterRename.json();
    assert.ok(!ownerAfterRenameBody.contents.files.some(file => file.name === 'alice.txt'), '旧文件名不会在拥有者视图中继续保留');
    const ownerDocsFolder = ownerAfterRenameBody.contents.folders.find(folder => folder.name === 'docs');
    assert.ok(ownerDocsFolder, '拥有者能看到共享者新建的子目录');
    const ownerDocsListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(ownerDocsFolder.id))}`);
    assert.equal(ownerDocsListing.status, 200);
    assert.ok((await ownerDocsListing.json()).contents.files.some(file => file.name === 'renamed.txt'), '拥有者能看到共享者的重命名和目录内移动');
    const staleRenameRows = app.d1.query(
        'SELECT user_id, folder_id, file_id, fileName FROM files WHERE fileName = ? AND user_id IN (?, ?)',
        ['alice.txt', app.accounts.admin.id, app.accounts.alice.id]
    );
    assert.equal(staleRenameRows.length, 0, `远端重命名后，各用户镜像不能继续保留旧路径记录：${JSON.stringify(staleRenameRows)}`);

    const publicShare = await jsonAs('alice', '/api/share/create', {
        itemType: 'file', itemId: aliceFile.message_id
    });
    assert.equal(publicShare.status, 403, '指定用户的共享授权不能被接收者升级为公开链接');

    const deleteAliasRoot = await jsonAs('alice', '/api/delete', {
        files: [], folders: [aliasId], permanent: true
    });
    assert.equal(deleteAliasRoot.status, 403, '共享根目录只能退出共享，不能误删远端挂载目录');
    assert.ok([...webdav.objects.keys()].some(key => key.endsWith('/renamed.txt')));

    const deleted = await jsonAs('alice', '/api/delete', {
        files: [aliceFile.message_id], folders: [], permanent: false
    });
    assert.equal(deleted.status, 200);
    assert.ok(![...webdav.objects.keys()].some(key => key.endsWith('/renamed.txt')),
        '共享内容使用普通“删除”操作也应立即作用于真实远端对象');
    const trash = await (await requestAs('alice', '/api/trash')).json();
    assert.ok(!trash.files.some(file => file.name === 'renamed.txt'), '全局共享删除不应只留下当前用户可见的回收站副本');
    const ownerAfterDelete = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.ok(!(await ownerAfterDelete.json()).contents.files.some(file => file.name === 'renamed.txt'),
        '共享者删除文件后，拥有者也不再看到该远端对象');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS count FROM files WHERE fileName = ? AND user_id IN (?, ?)',
        ['renamed.txt', app.accounts.admin.id, app.accounts.alice.id]
    )[0].count, 0, '共享删除应立即清除各用户的陈旧镜像记录');

    const shareRow = app.d1.query(
        'SELECT id FROM mount_shares WHERE owner_folder_id = ? AND shared_user_id = ?',
        [mount.id, app.accounts.alice.id]
    )[0];
    assert.ok(shareRow);
    const revoked = await requestAs('admin', `/api/admin/mount-shares/${shareRow.id}`, { method: 'DELETE' });
    assert.equal(revoked.status, 200);
    assert.ok(webdav.objects.has('/seed.txt'), '撤销授权不会删除远端原文件');
    assert.ok(webdav.objects.has(remoteVersionKey), '撤销授权不会删除共享源上的历史版本对象');
    assert.equal((await (await requestAs('alice', '/api/mount-shares/received')).json()).folders.length, 0);
    const noLongerAccessible = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`);
    assert.equal(noLongerAccessible.status, 404);
    await app.settle();
});

test('用户离开共享或账号被删除时，不会删除共享源上的数据', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    await shareWith(app, jsonAs, mount.id, 'alice');
    const received = await (await requestAs('alice', '/api/mount-shares/received')).json();
    const aliasId = received.folders[0].id;
    const listing = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`);
    assert.equal(listing.status, 200);
    assert.ok((await listing.json()).contents.files.some(file => file.name === 'seed.txt'));

    const leave = await jsonAs('alice', '/api/mount-shares/leave', { sharedFolderId: aliasId });
    assert.equal(leave.status, 200);
    assert.ok(webdav.objects.has('/seed.txt'));

    await shareWith(app, jsonAs, mount.id, 'bob');
    const bobFolder = (await (await requestAs('bob', '/api/mount-shares/received')).json()).folders[0];
    const bobListing = await requestAs('bob', `/api/folder/${encodeURIComponent(app.encryptId(bobFolder.id))}`);
    assert.equal(bobListing.status, 200);
    const bobFile = (await bobListing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(bobFile);
    const bobSave = await jsonAs('bob', '/api/file/save', { id: String(bobFile.message_id), content: 'edited by Bob' });
    assert.equal(bobSave.status, 200);
    const bobVersion = app.d1.query(
        'SELECT file_id FROM file_versions WHERE user_id = ? AND message_id = ?',
        [app.accounts.bob.id, String(bobFile.message_id)]
    )[0];
    assert.ok(bobVersion);
    const bobRemoteVersionKey = `/${String(bobVersion.file_id).replace(/^\/+/, '')}`;
    assert.ok(webdav.objects.has(bobRemoteVersionKey));

    const deletedUser = await jsonAs('admin', '/api/admin/delete-user', { userId: app.accounts.bob.id });
    assert.equal(deletedUser.status, 200);
    assert.ok(webdav.objects.has('/seed.txt'), '删除接收者账号不能把共享挂载中的远端对象一起删除');
    assert.ok(webdav.objects.has(bobRemoteVersionKey), '删除接收者账号不能删除共享 WebDAV 源上的历史版本对象');
    assert.equal(app.d1.query('SELECT COUNT(*) AS count FROM mount_shares WHERE shared_user_id = ?', [app.accounts.bob.id])[0].count, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS count FROM folders WHERE id = ? AND user_id = ?', [bobFolder.id, app.accounts.bob.id])[0].count, 0,
        '删除接收者账号要清除其共享挂载别名，避免留下失去授权记录的目录');
    const deletedAliasAccess = await requestAs('bob', `/api/folder/${encodeURIComponent(app.encryptId(bobFolder.id))}`);
    assert.notEqual(deletedAliasAccess.status, 200, '删除后的用户会话不能继续访问该别名');
    await app.settle();
});

test('挂载目录拥有者删除共享内容时，远端对象和所有接收者镜像都会同步失效', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    await shareWith(app, jsonAs, mount.id, 'alice');
    const alias = (await (await requestAs('alice', '/api/mount-shares/received')).json()).folders[0];

    const ownerListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.equal(ownerListing.status, 200);
    const aliceListing = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(alias.id))}`);
    assert.equal(aliceListing.status, 200);
    const ownerFile = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ?',
        [app.accounts.admin.id, mount.id, 'seed.txt']
    )[0];
    assert.ok(ownerFile);
    const aliceFile = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ?',
        [app.accounts.alice.id, alias.id, 'seed.txt']
    )[0];
    const edited = await jsonAs('alice', '/api/file/save', { id: aliceFile.message_id, content: 'shared edit' });
    assert.equal(edited.status, 200);
    const version = app.d1.query(
        'SELECT file_id FROM file_versions WHERE user_id = ? AND message_id = ?',
        [app.accounts.alice.id, aliceFile.message_id]
    )[0];
    const versionKey = `/${String(version.file_id).replace(/^\/+/, '')}`;
    assert.ok(webdav.objects.has(versionKey));

    const moveOut = await jsonAs('admin', '/api/move', {
        files: [ownerFile.message_id], folders: [], targetFolderId: app.encryptId(app.accounts.admin.rootId)
    });
    assert.equal(moveOut.status, 403, '拥有者也不能把共享内容移出授权挂载范围');

    const deleted = await jsonAs('admin', '/api/delete', {
        files: [ownerFile.message_id], folders: [], permanent: false
    });
    assert.equal(deleted.status, 200);
    assert.equal(webdav.objects.has('/seed.txt'), false, '拥有者在共享挂载内删除也要删除唯一远端对象');
    assert.equal(webdav.objects.has(versionKey), false, '全局永久删除共享文件时，其他用户的历史版本也应同步清除');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS count FROM files WHERE fileName = ? AND user_id IN (?, ?)',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id]
    )[0].count, 0, '拥有者删除后，接收者不能残留指向旧对象的镜像');
    const aliceAfterDelete = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(alias.id))}`);
    assert.equal(aliceAfterDelete.status, 200);
    assert.equal((await aliceAfterDelete.json()).contents.files.length, 0);
    await app.settle();
});

test('删除共享子目录会递归清理其他用户及重叠别名的镜像', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    await shareWith(app, jsonAs, mount.id, 'alice');
    const alias = (await (await requestAs('alice', '/api/mount-shares/received')).json()).folders[0];

    const createdFolder = await jsonAs('admin', '/api/folder/create', {
        name: 'docs', parentId: app.encryptId(mount.id)
    });
    assert.equal(createdFolder.status, 200);
    const ownerDocs = (await createdFolder.json()).folder;
    const ownerListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.equal(ownerListing.status, 200);
    const aliceListing = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(alias.id))}`);
    assert.equal(aliceListing.status, 200);
    const aliceDocs = (await aliceListing.json()).contents.folders.find(folder => folder.name === 'docs');
    assert.ok(aliceDocs);

    const form = new FormData();
    form.append('files', new File(['nested'], 'nested.txt', { type: 'text/plain' }), 'nested.txt');
    const upload = await requestAs('alice', `/upload?folderId=${encodeURIComponent(app.encryptId(aliceDocs.id))}&conflictMode=rename`, {
        method: 'POST', body: form
    });
    assert.equal(upload.status, 200);
    assert.equal((await upload.json()).results[0].success, true);
    await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(ownerDocs.id))}`);

    const deleted = await jsonAs('alice', '/api/delete', {
        files: [], folders: [aliceDocs.id], permanent: false
    });
    assert.equal(deleted.status, 200);
    assert.ok(![...webdav.objects.keys()].some(key => key.includes('/docs/nested.txt')));
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS count FROM folders WHERE name = ? AND user_id IN (?, ?)',
        ['docs', app.accounts.admin.id, app.accounts.alice.id]
    )[0].count, 0, '共享子目录及其各别名镜像应同时移除');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS count FROM files WHERE fileName = ? AND user_id IN (?, ?)',
        ['nested.txt', app.accounts.admin.id, app.accounts.alice.id]
    )[0].count, 0, '递归删除共享子目录后不得留下嵌套文件镜像');
    await app.settle();
});

test('共享授权范围内可移动子目录，且不能移出或跨到另一个授权别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);
    await shareWith(app, jsonAs, mount.id, 'alice');
    const alias = (await (await requestAs('alice', '/api/mount-shares/received')).json()).folders[0];

    const workspaceResponse = await jsonAs('alice', '/api/folder/create', {
        name: 'workspace', parentId: app.encryptId(alias.id)
    });
    assert.equal(workspaceResponse.status, 200);
    const workspaceId = (await workspaceResponse.json()).folder.id;
    const archiveResponse = await jsonAs('alice', '/api/folder/create', {
        name: 'archive', parentId: app.encryptId(alias.id)
    });
    assert.equal(archiveResponse.status, 200);
    const archiveId = (await archiveResponse.json()).folder.id;

    const form = new FormData();
    form.append('files', new File(['nested'], 'nested.txt', { type: 'text/plain' }), 'nested.txt');
    const uploaded = await requestAs('alice', `/upload?folderId=${encodeURIComponent(app.encryptId(workspaceId))}&conflictMode=rename`, {
        method: 'POST', body: form
    });
    assert.equal(uploaded.status, 200);
    assert.equal((await uploaded.json()).results[0].success, true);

    const moveFolder = await jsonAs('alice', '/api/move', {
        files: [], folders: [workspaceId], targetFolderId: app.encryptId(archiveId)
    });
    assert.equal(moveFolder.status, 200, '授权用户可以在同一共享根内移动子目录');
    assert.ok(webdav.directories.has('/archive/workspace'));
    assert.ok(webdav.objects.has('/archive/workspace/nested.txt'));

    const moveFolderOut = await jsonAs('alice', '/api/move', {
        files: [], folders: [workspaceId], targetFolderId: app.encryptId(app.accounts.alice.rootId)
    });
    assert.equal(moveFolderOut.status, 403, '共享子目录不能移动到个人目录');

    const secondFolder = await jsonAs('admin', '/api/folder/create', {
        name: 'Second alias', parentId: app.encryptId(app.accounts.admin.rootId)
    });
    assert.equal(secondFolder.status, 200);
    const secondOwnerFolderId = (await secondFolder.json()).folder.id;
    const mounted = await jsonAs('admin', '/api/admin/mount', {
        folderId: secondOwnerFolderId, sourceId, path: '/'
    });
    assert.equal(mounted.status, 200);
    await shareWith(app, jsonAs, secondOwnerFolderId, 'alice');
    const received = (await (await requestAs('alice', '/api/mount-shares/received')).json()).folders;
    const secondAlias = received.find(folder => folder.id !== alias.id);
    assert.ok(secondAlias);

    const nestedFile = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ?',
        [app.accounts.alice.id, workspaceId, 'nested.txt']
    )[0];
    const moveAcrossShares = await jsonAs('alice', '/api/move', {
        files: [nestedFile.message_id], folders: [], targetFolderId: app.encryptId(secondAlias.id)
    });
    assert.equal(moveAcrossShares.status, 403, '即使两个别名映射到同一源路径，也不能跨授权根移动');

    const ownerRoot = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(mount.id))}`);
    assert.equal(ownerRoot.status, 200);
    const ownerArchive = (await ownerRoot.json()).contents.folders.find(folder => folder.name === 'archive');
    assert.ok(ownerArchive, '拥有者应看到共享者新建的目标目录');
    const ownerArchiveListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(ownerArchive.id))}`);
    assert.equal(ownerArchiveListing.status, 200);
    const ownerWorkspace = (await ownerArchiveListing.json()).contents.folders.find(folder => folder.name === 'workspace');
    assert.ok(ownerWorkspace, '拥有者应看到共享者移动后的目录结构');
    const ownerWorkspaceListing = await requestAs('admin', `/api/folder/${encodeURIComponent(app.encryptId(ownerWorkspace.id))}`);
    assert.equal(ownerWorkspaceListing.status, 200);
    assert.ok((await ownerWorkspaceListing.json()).contents.files.some(file => file.name === 'nested.txt'),
        '拥有者应看到移动后目录中的共享文件');

    await app.settle();
});

test('同一用户收到两个重叠的 WebDAV 共享别名时，各自保留镜像且源用量只计一次', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);
    await shareWith(app, jsonAs, mount.id, 'alice');

    const created = await jsonAs('admin', '/api/folder/create', {
        name: 'Team second alias', parentId: app.encryptId(app.accounts.admin.rootId)
    });
    assert.equal(created.status, 200);
    const secondOwnerFolderId = (await created.json()).folder.id;
    const mounted = await jsonAs('admin', '/api/admin/mount', {
        folderId: secondOwnerFolderId, sourceId, path: '/'
    });
    assert.equal(mounted.status, 200);

    await shareWith(app, jsonAs, secondOwnerFolderId, 'alice');
    const received = (await (await requestAs('alice', '/api/mount-shares/received')).json()).folders;
    assert.equal(received.length, 2);
    for (const sharedFolder of received) {
        const listing = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(sharedFolder.id))}`);
        assert.equal(listing.status, 200);
        assert.ok((await listing.json()).contents.files.some(file => file.name === 'seed.txt'));
    }

    const mirroredRows = app.d1.query(
        'SELECT id FROM files WHERE user_id = ? AND fileName = ? AND folder_id IN (?, ?)',
        [app.accounts.alice.id, 'seed.txt', received[0].id, received[1].id]
    );
    assert.equal(mirroredRows.length, 2, '同步第二个别名不能把第一个别名中的文件记录搬走');
    const sourceUsage = await getSingleSourceUsage(app.db, sourceId, sourceId);
    assert.equal(sourceUsage.files, 1, '相同 WebDAV 路径只按一个物理对象统计');
    assert.equal(sourceUsage.bytes, 4);
    assert.equal((await (await requestAs('alice', '/api/user/quota')).json()).used, 0);

    const seedMirror = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND fileName = ? AND folder_id = ? LIMIT 1',
        [app.accounts.alice.id, 'seed.txt', received[0].id]
    )[0];
    const deleted = await jsonAs('alice', '/api/delete', {
        files: [seedMirror.message_id], folders: [], permanent: false
    });
    assert.equal(deleted.status, 200);
    assert.equal(webdav.objects.has('/seed.txt'), false);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS count FROM files WHERE user_id = ? AND fileName = ?',
        [app.accounts.alice.id, 'seed.txt']
    )[0].count, 0, '同一用户的重叠别名不能在共享对象删除后留下失效镜像');
    assert.deepEqual(await getSingleSourceUsage(app.db, sourceId, sourceId), { bytes: 0, files: 0 });
    await app.settle();
});
