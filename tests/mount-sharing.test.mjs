import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV, FileCtor } from './helpers/test-app.mjs';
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

function folderUrl(app, id) {
    return `/api/folder/${encodeURIComponent(app.encryptId(id))}`;
}

function aliasFor(app, userId, mountFolderId) {
    return app.d1.query(
        `SELECT f.id, f.name, f.parent_id, f.mount_source_id, f.mount_path
         FROM mount_aliases ma JOIN folders f ON f.id = ma.alias_folder_id AND f.user_id = ma.user_id
         WHERE ma.mount_folder_id = ? AND ma.user_id = ?`,
        [mountFolderId, userId]
    )[0];
}

async function uploadAs(requestAs, username, app, folderId, name, content) {
    const form = new FormData();
    form.append('files', new FileCtor([content], name, { type: 'text/plain' }), name);
    return requestAs(username, `/upload?folderId=${encodeURIComponent(app.encryptId(folderId))}&conflictMode=rename`, {
        method: 'POST', body: form
    });
}

function fileRow(app, userId, folderId, name) {
    return app.d1.query(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id, fileName, size
         FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ? AND is_deleted = 0 AND deleted_at IS NULL
         ORDER BY id LIMIT 1`,
        [userId, folderId, name]
    )[0];
}

test('全局挂载默认向所有用户开放完整读写，并保留公开分享与远端删除清理', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);

    const aliases = app.d1.query(
        'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id',
        [mount.id]
    );
    assert.equal(aliases.length, 3, '挂载创建时应为现有每个用户建立别名');
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(aliceAlias && bobAlias);
    assert.equal(bobAlias.mount_source_id, sourceId);
    assert.equal(bobAlias.mount_path, '/');

    const bobRoot = await (await requestAs('bob', folderUrl(app, app.accounts.bob.rootId))).json();
    assert.ok(bobRoot.contents.folders.some(folder => String(folder.id) === String(bobAlias.id)),
        '全局挂载别名直接显示在普通目录树中，无需逐用户授权');
    const bobListingResponse = await requestAs('bob', folderUrl(app, bobAlias.id));
    assert.equal(bobListingResponse.status, 200);
    const bobListing = await bobListingResponse.json();
    const seed = bobListing.contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed, '所有未隐藏用户都能浏览同一份远端内容');
    const download = await requestAs('bob', `/download/proxy/${encodeURIComponent(seed.message_id)}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'seed');

    // 挂载内容属于共享源，不占用每个用户的个人配额；源级配额仍然由系统检查。
    await app.db.run('UPDATE users SET max_storage_bytes = 1 WHERE id = ?', [app.accounts.bob.id]);
    assert.equal((await (await requestAs('bob', '/api/user/quota')).json()).used, 0);
    const edit = await jsonAs('bob', '/api/file/save', { id: seed.message_id, content: 'edited by Bob' });
    assert.equal(edit.status, 200, '超过个人配额不应阻断对全局挂载文件的写入');
    const version = app.d1.query(
        'SELECT file_id FROM file_versions WHERE user_id = ? AND message_id = ?',
        [app.accounts.bob.id, seed.message_id]
    )[0];
    assert.ok(version);
    const versionKey = `/${String(version.file_id).replace(/^\/+/, '')}`;
    assert.ok(webdav.objects.has(versionKey), '挂载文件在线编辑保留 WebDAV 版本历史');

    const upload = await uploadAs(requestAs, 'bob', app, bobAlias.id, 'shared.txt', 'shared content');
    assert.equal(upload.status, 200);
    assert.equal((await upload.json()).results[0].success, true);
    assert.equal(webdav.objects.get('/shared.txt').toString(), 'shared content');

    const createdFolder = await jsonAs('bob', '/api/folder/create', {
        name: 'docs', parentId: app.encryptId(bobAlias.id)
    });
    assert.equal(createdFolder.status, 200);
    const docsId = (await createdFolder.json()).folder.id;
    assert.ok(webdav.directories.has('/docs'));

    const uploadedRow = fileRow(app, app.accounts.bob.id, bobAlias.id, 'shared.txt');
    assert.ok(uploadedRow);
    const renamed = await jsonAs('bob', '/api/rename', {
        type: 'file', id: uploadedRow.message_id, name: 'renamed.txt'
    });
    assert.equal(renamed.status, 200);
    assert.equal(webdav.objects.has('/shared.txt'), false);
    assert.equal(webdav.objects.get('/renamed.txt').toString(), 'shared content');

    const movedOut = await jsonAs('bob', '/api/move', {
        files: [uploadedRow.message_id], folders: [], targetFolderId: app.encryptId(app.accounts.bob.rootId)
    });
    assert.equal(movedOut.status, 400, '不能把远端内容移出全局挂载边界');
    const moveWithinMount = await jsonAs('bob', '/api/move', {
        files: [uploadedRow.message_id], folders: [], targetFolderId: app.encryptId(docsId)
    });
    assert.equal(moveWithinMount.status, 200, '同一挂载别名内可完整移动远端内容');
    assert.equal(webdav.objects.get('/docs/renamed.txt').toString(), 'shared content');

    const publicShare = await jsonAs('bob', '/api/share/create', {
        itemType: 'file', itemId: uploadedRow.message_id, expiresIn: '7d'
    });
    assert.equal(publicShare.status, 200, '全局挂载内容保留既有公开分享功能');
    const publicShareBody = await publicShare.json();
    const publicInfo = await app.anonymous(`/api/public/share/${publicShareBody.token}`);
    assert.equal(publicInfo.status, 200);
    assert.equal((await publicInfo.json()).name, 'renamed.txt');

    // 另一用户看到与自己独立的镜像，但远端名称与路径完全同步。
    const ownerListing = await (await requestAs('admin', folderUrl(app, mount.id))).json();
    const ownerDocs = ownerListing.contents.folders.find(folder => folder.name === 'docs');
    assert.ok(ownerDocs);
    const ownerDocsListing = await (await requestAs('admin', folderUrl(app, ownerDocs.id))).json();
    assert.ok(ownerDocsListing.contents.files.some(file => file.name === 'renamed.txt'));

    const sourceUsage = await getSingleSourceUsage(app.db, sourceId, sourceId);
    assert.equal(sourceUsage.files, 2, '同一路径的多个用户镜像只按物理对象计一次');

    // 普通删除在全局挂载中直接删除远端对象，清除所有用户的镜像、版本和分享记录。
    await requestAs('alice', folderUrl(app, aliceAlias.id));
    const deleteSeed = fileRow(app, app.accounts.alice.id, aliceAlias.id, 'seed.txt');
    assert.ok(deleteSeed);
    const deletedSeed = await jsonAs('alice', '/api/delete', { files: [deleteSeed.message_id] });
    assert.equal(deletedSeed.status, 200);
    assert.equal(webdav.objects.has('/seed.txt'), false);
    assert.equal(webdav.objects.has(versionKey), false);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND user_id IN (?, ?, ?)',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 0);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?',
        [seed.message_id]
    )[0].n, 0);

    const deleteDocs = await jsonAs('bob', '/api/delete', { folders: [docsId] });
    assert.equal(deleteDocs.status, 200);
    assert.equal(webdav.objects.has('/docs/renamed.txt'), false);
    assert.equal(webdav.directories.has('/docs'), false);
    assert.equal((await app.anonymous(`/api/public/share/${publicShareBody.token}`)).status, 404,
        '公开链接在其目标远端对象删除后自然失效');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM folders WHERE name = ? AND user_id IN (?, ?, ?)',
        ['docs', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 0, '目录删除同步清理所有别名的目录镜像');
});

test('解除全局挂载前回收所有别名私有版本；失败时保持挂载可重试', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(bobAlias);
    await requestAs('bob', folderUrl(app, bobAlias.id));
    const bobFile = fileRow(app, app.accounts.bob.id, bobAlias.id, 'seed.txt');
    assert.ok(bobFile);
    const edit = await jsonAs('bob', '/api/file/save', { id: bobFile.message_id, content: 'versioned by Bob' });
    assert.equal(edit.status, 200);
    const version = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE message_id = ? AND user_id = ?',
        [bobFile.message_id, app.accounts.bob.id]
    )[0];
    assert.ok(version);
    const versionKey = `/${version.file_id}`;

    webdav.failNext('DELETE', versionKey, 503);
    const failedUnmount = await jsonAs('admin', '/api/admin/mount', { folderId: mount.id, unmount: true });
    assert.equal(failedUnmount.status, 500);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 3,
        '远端版本清理失败时不能先删除别名映射');
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [version.id]).length);
    assert.ok(webdav.objects.has('/seed.txt'));

    const retry = await jsonAs('admin', '/api/admin/mount', { folderId: mount.id, unmount: true });
    assert.equal(retry.status, 200);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 0);
    assert.equal(webdav.objects.has(versionKey), false);
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'versioned by Bob', '解除挂载只清理镜像与私有版本，不删除共享源内容');
});

test('跨别名镜像清理遇到用户版本删除失败时保留整组行并可重试', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const aliases = Object.fromEntries(['admin', 'alice', 'bob'].map(username => [
        username, aliasFor(app, app.accounts[username].id, mount.id)
    ]));
    for (const [username, alias] of Object.entries(aliases)) {
        assert.ok(alias);
        assert.equal((await requestAs(username, folderUrl(app, alias.id))).status, 200);
    }

    const bobFile = fileRow(app, app.accounts.bob.id, aliases.bob.id, 'seed.txt');
    assert.ok(bobFile);
    const edit = await jsonAs('bob', '/api/file/save', { id: bobFile.message_id, content: 'new shared text' });
    assert.equal(edit.status, 200);
    const bobVersion = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE message_id = ? AND user_id = ?',
        [bobFile.message_id, app.accounts.bob.id]
    )[0];
    assert.ok(bobVersion);
    const versionKey = `/${bobVersion.file_id}`;

    const aliceFile = fileRow(app, app.accounts.alice.id, aliases.alice.id, 'seed.txt');
    assert.ok(aliceFile);
    webdav.failNext('DELETE', versionKey, 503);
    const failed = await jsonAs('alice', '/api/delete', { files: [aliceFile.message_id] });
    assert.equal(failed.status, 400);
    assert.equal(webdav.objects.has('/seed.txt'), false, '远端 DELETE 已完成，但版本清理未完成');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND user_id IN (?, ?, ?)',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 3, '任何别名行都不应在其他用户版本对象删除失败时提前清除');
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [bobVersion.id]).length);

    const retried = await jsonAs('alice', '/api/delete', { files: [aliceFile.message_id] });
    assert.equal(retried.status, 200);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND user_id IN (?, ?, ?)',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [bobVersion.id])[0].n, 0);
    assert.equal(webdav.objects.has(versionKey), false);
});

test('管理员可按用户隐藏全局挂载并重新开放；新用户也自动获得默认别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(aliceAlias && bobAlias);

    const settings = await requestAs('admin', `/api/admin/mount-hides?mountFolderId=${mount.id}`);
    assert.equal(settings.status, 200);
    const initial = await settings.json();
    assert.equal(initial.users.length, 2);
    assert.ok(initial.users.every(user => !user.hidden));
    assert.equal(initial.mount.ownerUserId, app.accounts.admin.id);

    const ownerHide = await jsonAs('admin', '/api/admin/mount-hides', {
        mountFolderId: mount.id, userId: app.accounts.admin.id, hidden: true
    });
    assert.equal(ownerHide.status, 400, '挂载所属用户始终可见');
    const denied = await requestAs('bob', `/api/admin/mount-hides?mountFolderId=${mount.id}`);
    assert.equal(denied.status, 403, '隐藏例外只能由管理员管理');

    const hidden = await jsonAs('admin', '/api/admin/mount-hides', {
        mountFolderId: mount.id, userId: app.accounts.bob.id, hidden: true
    });
    assert.equal(hidden.status, 200);
    assert.equal((await hidden.json()).hidden, true);
    const bobRoot = await (await requestAs('bob', folderUrl(app, app.accounts.bob.rootId))).json();
    assert.ok(!bobRoot.contents.folders.some(folder => String(folder.id) === String(bobAlias.id)));
    assert.equal((await requestAs('bob', folderUrl(app, bobAlias.id))).status, 404);

    const auth = `Basic ${Buffer.from('bob:password123').toString('base64')}`;
    const davHidden = await app.anonymous(`/dav/${encodeURIComponent(bobAlias.name)}/`, {
        method: 'PROPFIND',
        headers: { Authorization: auth, Depth: '1' }
    });
    assert.equal(davHidden.status, 404, '隐藏例外也应阻止 WebDAV 协议访问');

    const aliceListing = await requestAs('alice', folderUrl(app, aliceAlias.id));
    assert.equal(aliceListing.status, 200, '隐藏一个用户不影响其他用户');
    const settingsAfterHide = await (await requestAs('admin', `/api/admin/mount-hides?mountFolderId=${mount.id}`)).json();
    assert.equal(settingsAfterHide.users.find(user => user.id === app.accounts.bob.id).hidden, true);

    const reopened = await jsonAs('admin', '/api/admin/mount-hides', {
        mountFolderId: mount.id, userId: app.accounts.bob.id, hidden: false
    });
    assert.equal(reopened.status, 200);
    const bobAfterReopen = await (await requestAs('bob', folderUrl(app, app.accounts.bob.rootId))).json();
    assert.ok(bobAfterReopen.contents.folders.some(folder => String(folder.id) === String(bobAlias.id)));

    const added = await jsonAs('admin', '/api/admin/add-user', { username: 'charlie', password: 'password123' });
    assert.equal(added.status, 200);
    const charlie = await app.db.get('SELECT id FROM users WHERE username = ?', ['charlie']);
    const charlieRoot = await app.db.get('SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL', [charlie.id]);
    const charlieAlias = aliasFor(app, charlie.id, mount.id);
    assert.ok(charlieAlias, '新建用户时应自动建立所有全局挂载别名');
    assert.equal(charlieAlias.parent_id, charlieRoot.id);
    assert.ok(webdav.directories.has('/'));
});

test('删除接收用户只移除其别名与镜像，不删除其他用户使用的远端对象', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(bobAlias);
    const upload = await uploadAs(requestAs, 'bob', app, bobAlias.id, 'keep-on-source.txt', 'remote stays');
    assert.equal(upload.status, 200);
    assert.equal(webdav.objects.get('/keep-on-source.txt').toString(), 'remote stays');

    const adminListing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(adminListing.status, 200);
    const ownerMirror = fileRow(app, app.accounts.admin.id, mount.id, 'keep-on-source.txt');
    assert.ok(ownerMirror, '其他用户浏览后会有自己的镜像行');

    const privateUpload = await uploadAs(requestAs, 'bob', app, app.accounts.bob.rootId, 'bob-private.txt', 'private data');
    assert.equal(privateUpload.status, 200);
    const privateFile = fileRow(app, app.accounts.bob.id, app.accounts.bob.rootId, 'bob-private.txt');
    assert.ok(privateFile);
    const privateKey = `/${privateFile.file_id}`;
    webdav.failNext('DELETE', privateKey, 503);

    const failedRemoval = await jsonAs('admin', '/api/admin/delete-user', { userId: app.accounts.bob.id });
    assert.equal(failedRemoval.status, 400, '个人对象删除失败时应中止账号清理');
    assert.ok(await app.db.get('SELECT id FROM users WHERE id = ?', [app.accounts.bob.id]), '失败后用户记录应保留');
    assert.ok(await app.db.get('SELECT id FROM files WHERE message_id = ? AND user_id = ?', [privateFile.message_id, app.accounts.bob.id]),
        '失败后个人文件记录应保留供重试');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE user_id = ?', [app.accounts.bob.id])[0].n, 1,
        '存储失败时不应提前移除用户的全局挂载别名');
    assert.ok(webdav.objects.has(privateKey));

    const removed = await jsonAs('admin', '/api/admin/delete-user', { userId: app.accounts.bob.id });
    assert.equal(removed.status, 200);
    assert.equal(webdav.objects.get('/keep-on-source.txt').toString(), 'remote stays');
    assert.equal(webdav.objects.has(privateKey), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE user_id = ?', [app.accounts.bob.id])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE user_id = ?', [app.accounts.bob.id])[0].n, 0);
    assert.ok(app.d1.query('SELECT id FROM files WHERE message_id = ? AND user_id = ?', [ownerMirror.message_id, app.accounts.admin.id]).length,
        '删除一个用户不会移除其他别名仍在使用的镜像');
});

test('同一用户的重叠别名分别保留镜像，但不能跨别名移动内容', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);
    const secondFolder = await jsonAs('admin', '/api/folder/create', {
        name: 'Second alias', parentId: app.encryptId(app.accounts.admin.rootId)
    });
    assert.equal(secondFolder.status, 200);
    const secondOwnerFolderId = (await secondFolder.json()).folder.id;
    const mounted = await jsonAs('admin', '/api/admin/mount', {
        folderId: secondOwnerFolderId, sourceId, path: '/'
    });
    assert.equal(mounted.status, 200);

    const firstAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const secondAlias = aliasFor(app, app.accounts.alice.id, secondOwnerFolderId);
    assert.ok(firstAlias && secondAlias);
    const firstListing = await requestAs('alice', folderUrl(app, firstAlias.id));
    const secondListing = await requestAs('alice', folderUrl(app, secondAlias.id));
    assert.equal(firstListing.status, 200);
    assert.equal(secondListing.status, 200);
    assert.ok((await firstListing.json()).contents.files.some(file => file.name === 'seed.txt'));
    assert.ok((await secondListing.json()).contents.files.some(file => file.name === 'seed.txt'));

    const mirrors = app.d1.query(
        'SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE user_id = ? AND fileName = ? AND folder_id IN (?, ?)',
        [app.accounts.alice.id, 'seed.txt', firstAlias.id, secondAlias.id]
    );
    assert.equal(mirrors.length, 2, '两个别名各自维持目录树镜像');
    assert.equal((await getSingleSourceUsage(app.db, sourceId, sourceId)).files, 1,
        '同一个 WebDAV 对象仍然只计一次源用量');

    const crossAliasMove = await jsonAs('alice', '/api/move', {
        files: [mirrors[0].message_id], folders: [], targetFolderId: app.encryptId(secondAlias.id)
    });
    assert.equal(crossAliasMove.status, 400, '禁止跨全局挂载别名移动，即使它们指向同一远端路径');
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed');
});
