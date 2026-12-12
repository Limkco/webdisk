import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

import { DEFAULT_USER_PERMISSIONS, USER_PERMISSION_DEFINITIONS, normalizeUserPermissions } from '../src/permissions.js';
import * as data from '../src/data.js';
import { createTestApp } from './helpers/test-app.mjs';

function authHeaders(username) {
    return { cookie: `remember_me=${username}-token` };
}

function basicHeaders(username, password = 'password123') {
    return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
}

function helpers(app) {
    const requestAs = (username, path, init = {}) => app.request(path, {
        ...init,
        headers: { ...authHeaders(username), ...(init.headers || {}) }
    });
    const jsonAs = (username, path, body, init = {}) => requestAs(username, path, {
        ...init,
        method: init.method || 'POST',
        headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        body: JSON.stringify(body)
    });
    return { requestAs, jsonAs };
}

async function setPermissions(jsonAs, admin, target, permissions, isDisabled = false) {
    const response = await jsonAs('admin', '/api/admin/user-permissions', {
        userId: target.id,
        permissions,
        isDisabled
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response;
}

test('未获存储源管理权的普通账号仍可用细分写入权限管理目录密码', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        {
            username: 'alice', password: 'password123', session: 'alice-token',
            permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false }
        }
    ] });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);
    const folder = await data.createFolder(app.db, 'private', app.accounts.alice.rootId, app.accounts.alice.id);
    const encryptedId = app.encryptId(folder.id);

    const me = await requestAs('alice', '/api/user/me');
    const permissions = (await me.json()).permissions;
    assert.equal(permissions.write, true);
    assert.equal(permissions.storageManage, false, '普通用户仍未获存储源管理权');

    const lock = await jsonAs('alice', '/api/folder/lock', { folderId: encryptedId, password: 'folder-secret' });
    assert.equal(lock.status, 200, await lock.clone().text());
    const locked = await requestAs('alice', `/api/folder/${encryptedId}`);
    assert.equal(locked.status, 403);
    assert.equal((await locked.json()).error, 'LOCKED');

    const auth = await jsonAs('alice', '/api/folder/auth', { folderId: encryptedId, password: 'folder-secret' });
    assert.equal(auth.status, 200, await auth.clone().text());
    const folderCookie = (auth.headers.get('set-cookie') || '').split(';')[0];
    assert.match(folderCookie, /^folder_auth_/);
    assert.equal((await requestAs('alice', `/api/folder/${encryptedId}`, {
        headers: { cookie: `${authHeaders('alice').cookie}; ${folderCookie}` }
    })).status, 200, '输入目录密码后仍可访问');

    const unlock = await jsonAs('alice', '/api/folder/lock', {
        folderId: encryptedId, oldPassword: 'folder-secret', password: ''
    });
    assert.equal(unlock.status, 200, await unlock.clone().text());
});

test('普通用户默认可读取但无存储源管理权，管理员接口可修改权限', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'alice', password: 'password123', session: 'alice-token', permissions: DEFAULT_USER_PERMISSIONS }
    ] });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);

    const usersResponse = await app.request('/api/admin/users-with-quota', { headers: authHeaders('admin') });
    assert.equal(usersResponse.status, 200);
    const users = (await usersResponse.json()).users;
    const alice = users.find(user => user.username === 'alice');
    assert.deepEqual(alice.permissions, DEFAULT_USER_PERMISSIONS);
    assert.equal(alice.permissions.storageRead, true, '默认允许读取存储源文件');
    assert.equal(alice.permissions.storageManage, false, '默认禁止普通用户管理全局存储源');
    assert.equal(alice.is_disabled, false);

    const added = await jsonAs('admin', '/api/admin/add-user', { username: 'charlie', password: 'password123' });
    assert.equal(added.status, 200);
    const newUser = await app.db.get('SELECT permissions, is_disabled FROM users WHERE username = ?', ['charlie']);
    assert.deepEqual(JSON.parse(newUser.permissions), DEFAULT_USER_PERMISSIONS);
    assert.equal(newUser.is_disabled, 0);

    const update = await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        write: false,
        rename: false,
        move: false,
        copy: false,
        delete: false,
        share: false,
        storageRead: false,
        storageManage: false
    });
    const updatedPermissions = (await update.json()).permissions;
    assert.equal(updatedPermissions.write, false);
    assert.equal(updatedPermissions.storageRead, false);
    assert.equal(updatedPermissions.storageManage, false);

    const forbiddenRead = await requestAs('alice', `/api/folder/${app.encryptId(app.accounts.alice.rootId)}`);
    assert.equal(forbiddenRead.status, 403, 'storageRead 关闭后禁止网页 API 读取目录');
    const readRoutes = [
        ['POST', '/api/folder/auth'],
        ['GET', '/api/folders'],
        ['POST', '/api/file/check'],
        ['GET', '/download/proxy/missing'],
        ['GET', '/api/file/preview/missing'],
        ['GET', '/api/thumbnail/missing'],
        ['HEAD', '/download/proxy/missing'],
        ['GET', '/api/trash'],
        ['POST', '/api/trash/check'],
        ['GET', '/api/search'],
        ['GET', '/api/shares'],
        ['POST', '/api/share/create'],
        ['POST', '/api/item/meta'],
        ['GET', '/api/items/starred'],
        ['GET', '/api/items/recent'],
        ['GET', '/api/items/tag?tag=work'],
        ['GET', '/api/tags'],
        ['GET', '/api/file/versions'],
        ['GET', '/api/file/version/download'],
        ['GET', '/api/file/presign/missing']
    ];
    for (const [method, path] of readRoutes) {
        const response = await requestAs('alice', path, { method });
        assert.equal(response.status, 403, `${method} ${path} 必须受到 storageRead 控制`);
    }
    const forbiddenSourceList = await requestAs('alice', '/api/admin/storages');
    assert.equal(forbiddenSourceList.status, 403, 'storageManage 关闭后不能读取全局存储源配置');

    const forbiddenWrite = await jsonAs('alice', '/api/folder/create', { name: 'should-not-exist', parentId: app.encryptedRootId });
    assert.equal(forbiddenWrite.status, 403);
    const forbiddenRename = await jsonAs('alice', '/api/rename', { type: 'file', id: 'missing', name: 'new' });
    assert.equal(forbiddenRename.status, 403);
    const forbiddenMove = await jsonAs('alice', '/api/move', {});
    assert.equal(forbiddenMove.status, 403);
    const forbiddenDelete = await jsonAs('alice', '/api/delete', {});
    assert.equal(forbiddenDelete.status, 403);
    assert.equal((await forbiddenDelete.json()).message, '当前账号没有删除权限',
        'delete denial reports the fine-grained delete permission, not storage-management permission');
    const forbiddenShare = await jsonAs('alice', '/api/share/create', { itemType: 'file', itemId: 'missing' });
    assert.equal(forbiddenShare.status, 403);

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, { storageRead: false, share: true });
    const shareWithoutRead = await jsonAs('alice', '/api/share/create', { itemType: 'file', itemId: 'missing' });
    assert.equal(shareWithoutRead.status, 403);
    assert.equal((await shareWithoutRead.json()).message, '当前账号没有存储源读取权限',
        'share creation also requires storageRead so share permission cannot bypass a read restriction');

    const davRead = await requestAsWithBasic(app, 'alice', '/dav/', 'PROPFIND');
    assert.equal(davRead.status, 403);
    const davWrite = await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'PUT', 'hello');
    assert.equal(davWrite.status, 403);
    const davGet = await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'GET');
    assert.equal(davGet.status, 403);

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        storageRead: false,
        storageManage: true
    });
    assert.equal((await requestAs('alice', '/api/admin/storages')).status, 200,
        '存储管理接口不依赖存储源读取权限');
    assert.equal((await requestAs('alice', `/api/folder/${app.encryptId(app.accounts.alice.rootId)}`)).status, 403,
        '存储管理权不会隐式授予文件读取权限');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/', 'PROPFIND')).status, 403,
        'WebDAV 目录枚举仍需要 storageRead');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        storageRead: true,
        storageManage: true,
        write: false,
        delete: false,
        move: false,
        rename: false,
        copy: false
    });
    assert.equal((await requestAs('alice', `/api/folder/${app.encryptId(app.accounts.alice.rootId)}`)).status, 200,
        'storageRead 开启后可通过网页 API 读取文件目录');
    assert.equal((await requestAs('alice', '/api/admin/storages')).status, 200,
        'storageManage 开启后可读取存储源配置');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'PUT', 'hello')).status, 403,
        'WebDAV 上传还需要 write 权限');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new-folder', 'MKCOL')).status, 403,
        'WebDAV 创建目录还需要 write 权限');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'DELETE')).status, 403,
        'WebDAV DELETE 还需要 delete 权限');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'MOVE', undefined)).status, 403,
        'WebDAV MOVE 还需要 move 或 rename 权限');
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'COPY', undefined)).status, 403,
        'WebDAV COPY 还需要 copy 权限');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        storageManage: false,
        write: true,
        delete: true,
        move: true,
        rename: true,
        copy: true
    });
    const createdWithoutSourceManagement = await jsonAs('alice', '/api/folder/create', {
        name: 'fine-grained-write', parentId: app.encryptId(app.accounts.alice.rootId)
    });
    assert.equal(createdWithoutSourceManagement.status, 200,
        `fine-grained write access works without global storage-source management: ${await createdWithoutSourceManagement.clone().text()}`);
    await data.addFile(app.db, {
        message_id: 'alice-delete-without-manage', fileName: 'delete-without-manage.txt',
        mimetype: 'text/plain', file_id: '', date: Date.now(), size: 0
    }, app.accounts.alice.rootId, app.accounts.alice.id);
    const deletedWithoutSourceManagement = await jsonAs('alice', '/api/delete', {
        files: ['alice-delete-without-manage'], folders: []
    });
    assert.equal(deletedWithoutSourceManagement.status, 200,
        `the delete permission allows ordinary file deletion without source-management permission: ${await deletedWithoutSourceManagement.clone().text()}`);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['alice-delete-without-manage'])).is_deleted, 1);
    assert.equal((await requestAs('alice', '/api/admin/storages')).status, 403,
        'file deletion permission does not grant access to global storage configuration');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        storageManage: true,
        write: true,
        move: true,
        delete: false
    });
    assert.equal((await jsonAs('alice', '/api/move', {
        files: [], folders: [], targetFolderId: app.encryptedRootId, conflictMode: 'overwrite'
    })).status, 403, '移动时以覆盖模式替换项目需要 delete 权限');
    assert.equal((await jsonAs('alice', '/api/trash/restore', {
        files: [], folders: [], conflictMode: 'overwrite'
    })).status, 403, '还原时以覆盖模式替换项目需要 delete 权限');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, { write: false, delete: true });
    const restoreWithoutWrite = await jsonAs('alice', '/api/trash/restore', {
        files: ['alice-delete-without-manage']
    });
    assert.equal(restoreWithoutWrite.status, 403);
    assert.equal((await restoreWithoutWrite.json()).message, '当前账号没有写入权限',
        '普通还原本身由 write 控制，即使用户拥有 delete 权限');

    const adminPermissionUpdate = await jsonAs('admin', '/api/admin/user-permissions', {
        userId: app.accounts.admin.id,
        permissions: { write: false },
        isDisabled: true
    });
    assert.equal(adminPermissionUpdate.status, 400, '管理员账号不能套用普通用户权限或停用');

    await app.settle();
});

async function requestAsWithBasic(app, username, path, method, body) {
    return app.request(path, {
        method,
        headers: basicHeaders(username),
        ...(body === undefined ? {} : { body })
    });
}

test('隐藏可见与无需密码访问权限在目录 API 上生效', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'alice', password: 'password123', session: 'alice-token' }
    ] });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);
    const alice = app.accounts.alice;
    const admin = app.accounts.admin;

    await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, is_deleted, mount_source_id, mount_path)
         VALUES ('Hidden mount', ?, ?, 0, 'hidden-source', '/')`,
        [admin.rootId, admin.id]
    );
    const mountId = (await app.db.get(
        'SELECT id FROM folders WHERE user_id = ? AND mount_source_id = ?', [admin.id, 'hidden-source']
    )).id;
    await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES ('Hidden mount', ?, ?, 0)`,
        [alice.rootId, alice.id]
    );
    const aliasId = (await app.db.get(
        'SELECT id FROM folders WHERE user_id = ? AND parent_id = ? AND name = ?', [alice.id, alice.rootId, 'Hidden mount']
    )).id;
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [mountId, admin.id, alice.id, aliasId, Date.now()]
    );
    await app.db.run(
        `INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)`,
        [mountId, alice.id, admin.id, Date.now()]
    );

    await setPermissions(jsonAs, admin, alice, { viewHidden: false });
    let root = await (await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(alice.rootId))}`)).json();
    assert.equal(root.contents.folders.some(folder => folder.id === aliasId), false);
    assert.equal((await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`)).status, 404);

    await setPermissions(jsonAs, admin, alice, { viewHidden: true });
    root = await (await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(alice.rootId))}`)).json();
    assert.equal(root.contents.folders.some(folder => folder.id === aliasId), true);
    assert.equal((await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(aliasId))}`)).status, 200);

    const secretId = (await (await jsonAs('alice', '/api/folder/create', {
        name: 'Password folder',
        parentId: app.encryptId(alice.rootId)
    })).json()).folder.id;
    await app.db.run('UPDATE folders SET password = ? WHERE id = ? AND user_id = ?', ['not-checked-when-bypassed', secretId, alice.id]);
    assert.equal((await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(secretId))}`)).status, 200,
        '默认的无需密码访问允许直接打开受保护目录');

    await setPermissions(jsonAs, admin, alice, { passwordBypass: false });
    const allFolders = await (await requestAs('alice', '/api/folders')).json();
    assert.equal(allFolders.some(folder => folder.id === secretId), false,
        '不应通过全量文件夹接口枚举受密码保护路径');
    const locked = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(secretId))}`);
    assert.equal(locked.status, 403);
    assert.equal((await locked.json()).error, 'LOCKED');

    const protectedParentResponse = await jsonAs('alice', '/api/folder/create', {
        name: 'Parent with locked child', parentId: app.encryptId(alice.rootId)
    });
    const protectedParentId = (await protectedParentResponse.json()).folder.id;
    const protectedChildResponse = await jsonAs('alice', '/api/folder/create', {
        name: 'Locked child', parentId: app.encryptId(protectedParentId)
    });
    const protectedChildId = (await protectedChildResponse.json()).folder.id;
    const moveTargetResponse = await jsonAs('alice', '/api/folder/create', {
        name: 'Move target', parentId: app.encryptId(alice.rootId)
    });
    const moveTargetId = (await moveTargetResponse.json()).folder.id;
    await app.db.run('UPDATE folders SET password = ? WHERE id = ? AND user_id = ?', ['locked', protectedChildId, alice.id]);
    assert.equal((await jsonAs('alice', '/api/move', {
        folders: [protectedParentId], targetFolderId: app.encryptId(moveTargetId)
    })).status, 403, '不能通过移动父目录间接修改受保护子目录路径');
    assert.equal((await jsonAs('alice', '/api/delete', { folders: [protectedParentId] })).status, 403,
        '不能通过删除父目录间接删除受保护子目录');

    const trashedFileId = 'secret-file-in-trash';
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, is_deleted, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [trashedFileId, 'private.txt', 'text/plain', '', Date.now(), 10, secretId, alice.id, 'local', Date.now()]
    );
    const trash = await (await requestAs('alice', '/api/trash')).json();
    assert.equal(trash.files.some(file => file.message_id === trashedFileId), false,
        '没有免密权限时，回收站也不应泄露受保护目录的项目');
    assert.equal((await jsonAs('alice', '/api/delete', { files: [trashedFileId], permanent: true })).status, 403,
        '直接永久删除受保护路径中的文件必须拒绝');
    assert.equal((await jsonAs('alice', '/api/delete', { folders: [secretId] })).status, 403,
        '直接删除受保护目录必须拒绝');
    assert.equal((await jsonAs('alice', '/api/trash/restore', { files: [trashedFileId] })).status, 403,
        '直接恢复受保护路径中的文件必须拒绝');
    assert.equal((await jsonAs('alice', '/api/trash/empty', {})).status, 400,
        '清空回收站不能间接删除受保护目录中的项目');

    await app.settle();
});

test('锁定祖先在目录深度超过 100 时仍阻止访问和枚举', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'alice', password: 'password123', session: 'alice-token' }
    ] });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);
    const alice = app.accounts.alice;

    await setPermissions(jsonAs, app.accounts.admin, alice, { passwordBypass: false });
    await app.db.run(
        'UPDATE folders SET password = ? WHERE id = ? AND user_id = ?',
        [bcrypt.hashSync('root-pass', 4), alice.rootId, alice.id]
    );

    let parentId = alice.rootId;
    let depth1Id = null;
    let depth100Id = null;
    let depth101Id = null;
    let depth102Id = null;
    for (let depth = 1; depth <= 102; depth++) {
        const result = await app.db.run(
            'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
            [`Depth ${depth}`, parentId, alice.id]
        );
        parentId = result.meta.last_row_id;
        if (depth === 1) depth1Id = parentId;
        if (depth === 100) depth100Id = parentId;
        if (depth === 101) depth101Id = parentId;
        if (depth === 102) depth102Id = parentId;
    }
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['deeper-lock', depth102Id]);

    assert.equal((await data.findLockedAncestor(app.db, depth100Id, alice.id))?.id, alice.rootId,
        '100 层边界内仍能找到锁定祖先');
    assert.equal(await data.isFolderPathLocked(app.db, depth101Id, alice.id), true,
        '超过旧递归上限仍应识别锁定路径');
    assert.equal((await data.findLockedAncestor(app.db, depth101Id, alice.id))?.id, alice.rootId,
        '目录 API 的锁定祖先查询不能在 100 层处截断');
    assert.equal(await data.isDescendant(app.db, alice.rootId, depth101Id, alice.id), true,
        '深层子目录关系不能在 100 层处截断');
    assert.equal(await data.findLockedDescendantName(app.db, [depth1Id], alice.id), 'Depth 102',
        '深层受保护子目录仍须阻止父目录移动或删除');
    const deletion = await data.getFolderDeletionData(app.db, alice.rootId, alice.id);
    assert.equal(deletion.folders.some(folder => Number(folder.id) === Number(depth102Id)), true,
        '永久删除递归不能遗漏 100 层以外的后代');

    const allFolders = await data.getAllFolders(app.db, alice.id);
    assert.equal(allFolders.some(folder => Number(folder.id) === Number(depth101Id)), false,
        '全量目录 API 不得枚举深层加密目录');
    for (const id of [depth100Id, depth101Id]) {
        const response = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(id))}`);
        assert.equal(response.status, 403, `深度 ${id === depth100Id ? 100 : 101} 的加密目录必须拒绝未解锁访问`);
        assert.equal((await response.json()).error, 'LOCKED');
    }

    const unlock = await jsonAs('alice', '/api/folder/auth', {
        folderId: app.encryptId(depth101Id),
        password: 'root-pass'
    });
    assert.equal(unlock.status, 200, '深层目录的解锁校验应找到真正的锁定祖先');
    const folderCookie = (unlock.headers.get('set-cookie') || '').match(/folder_auth_\d+=[^;]+/)?.[0];
    assert.ok(folderCookie, '解锁后应设置锁定祖先对应的 Cookie');
    const unlocked = await requestAs('alice', `/api/folder/${encodeURIComponent(app.encryptId(depth101Id))}`, {
        headers: { cookie: `remember_me=alice-token; ${folderCookie}` }
    });
    assert.equal(unlocked.status, 200, '提供正确祖先密码后应能访问深层目录');

    await app.db.run(
        'UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE user_id = ? AND parent_id IS NOT NULL',
        [Date.now(), alice.id]
    );
    await data.restoreItems(app.db, null, [], [depth1Id], alice.id);
    const restoredDeepFolder = await app.db.get('SELECT is_deleted, deleted_at FROM folders WHERE id = ?', [depth102Id]);
    assert.equal(restoredDeepFolder.is_deleted, 0, '递归还原不能遗漏 100 层以外的子目录');
    assert.equal(restoredDeepFolder.deleted_at, null);

    await app.settle();
});

test('停用用户会注销现有会话并阻止网页登录与 WebDAV Basic 登录', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'alice', password: 'password123', session: 'alice-token' }
    ] });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {}, true);
    assert.equal(await app.db.get('SELECT id FROM auth_tokens WHERE token = ?', ['alice-token']), null);
    const oldSession = await requestAs('alice', '/api/user/me');
    assert.equal(oldSession.status, 401);

    const dav = await requestAsWithBasic(app, 'alice', '/dav/', 'PROPFIND');
    assert.equal(dav.status, 401);
    assert.match(dav.headers.get('www-authenticate') || '', /^Basic/);

    const login = await app.anonymous('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'alice', password: 'password123' })
    });
    assert.equal(login.status, 403);
    assert.match(await login.text(), /账号已停用/);

    const disabled = await app.db.get('SELECT is_disabled FROM users WHERE id = ?', [app.accounts.alice.id]);
    assert.equal(disabled.is_disabled, 1);
    await app.settle();
});

test('存储源管理授权可配置所有后端类型，未授权用户不能读取或修改配置', async (t) => {
    const r2 = { put: async () => {}, get: async () => null, head: async () => null, delete: async () => {}, list: async () => ({ objects: [] }) };
    const app = await createTestApp({
        config: {},
        env: { R2: r2 },
        users: [
            { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
            { username: 'operator', password: 'password123', session: 'operator-token', permissions: DEFAULT_USER_PERMISSIONS }
        ]
    });
    t.after(() => app.d1.close());
    const { requestAs, jsonAs } = helpers(app);

    const manageRoutes = [
        ['GET', '/api/admin/storages'],
        ['POST', '/api/admin/storages'],
        ['POST', '/api/admin/storages/update'],
        ['DELETE', '/api/admin/storages/source'],
        ['POST', '/api/admin/mount/rename'],
        ['POST', '/api/admin/mount'],
        ['GET', '/api/admin/storage-mode'],
        ['POST', '/api/admin/storage-mode'],
        ['POST', '/api/admin/storage-test'],
        ['GET', '/api/admin/webdav'],
        ['POST', '/api/admin/webdav'],
        ['GET', '/api/admin/s3'],
        ['POST', '/api/admin/s3'],
        ['GET', '/api/admin/telegram'],
        ['POST', '/api/admin/telegram']
    ];
    for (const [method, path] of manageRoutes) {
        const response = await requestAs('operator', path, { method });
        assert.equal(response.status, 403, `${method} ${path} 必须受到 storageManage 控制`);
    }
    assert.equal((await jsonAs('operator', '/api/admin/storages', {
        type: 's3', name: '未经授权', config: { endpoint: 'https://s3.example.test', bucketName: 'bucket' }
    })).status, 403, '普通用户默认不能新增存储源');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.operator, {
        storageRead: true,
        storageManage: true
    });

    const sources = [
        { type: 's3', name: 'S3', config: {
            endpoint: 'https://s3.example.test', region: 'auto', bucketName: 'bucket',
            accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key'
        } },
        { type: 'webdav', name: 'WebDAV', config: { endpoint: 'https://dav.example.test' } },
        { type: 'telegram', name: 'Telegram', config: { botToken: '123:test-token', chatId: '-100' } },
        { type: 'r2', name: 'R2', config: {} }
    ];
    for (const source of sources) {
        const response = await jsonAs('operator', '/api/admin/storages', source);
        assert.equal(response.status, 200, `${source.type} 配置应可由授权用户管理：${await response.clone().text()}`);
    }
    const localOnWorker = await jsonAs('operator', '/api/admin/storages', {
        type: 'local', name: 'Local', config: { directory: 'files' }
    });
    assert.equal(localOnWorker.status, 400, 'Cloudflare Worker storage modules must reject host-local paths');
    assert.match((await localOnWorker.json()).message, /Cloudflare Workers\/Pages 无法访问主机磁盘/);

    const listResponse = await requestAs('operator', '/api/admin/storages');
    assert.equal(listResponse.status, 200, await listResponse.clone().text());
    const listedSources = (await listResponse.json()).storages;
    const listedTypes = listedSources.map(source => source.type).sort();
    assert.deepEqual(listedTypes, ['r2', 's3', 'telegram', 'webdav'],
        'Cloudflare 存储源管理包含 S3、WebDAV、Telegram Bot 与 R2；本地源仅在 Node 自托管中开放');

    const s3 = listedSources.find(source => source.type === 's3');
    const updated = await jsonAs('operator', '/api/admin/storages', {
        id: s3.id,
        type: 's3',
        name: 'S3 已更新',
        config: { accessKeyId: 'updated-access-key', secretAccessKey: 'updated-secret-key' }
    });
    assert.equal(updated.status, 200, '存储管理者可更新含凭证的后端配置');
    const r2Source = listedSources.find(source => source.type === 'r2');
    const deleted = await requestAs('operator', `/api/admin/storages/${r2Source.id}`, { method: 'DELETE' });
    assert.equal(deleted.status, 200, '存储管理者可删除全局存储源');
});

test('权限规范只公开当前实现的功能项，旧 WebDAV 专属设置不会自动授予全局管理权', () => {
    const keys = USER_PERMISSION_DEFINITIONS.map(item => item.key);
    assert.deepEqual(keys, Object.keys(DEFAULT_USER_PERMISSIONS));
    assert.ok(!keys.some(key => /ftp|offline|archive|customShare/i.test(key)));
    assert.equal(DEFAULT_USER_PERMISSIONS.storageRead, true);
    assert.equal(DEFAULT_USER_PERMISSIONS.storageManage, false);
    const legacy = normalizeUserPermissions({ webdavRead: false, webdavManage: true });
    assert.equal(legacy.storageRead, true, '旧 WebDAV 限制不会意外变成全站文件读取限制');
    assert.equal(legacy.storageManage, false, '旧 WebDAV 写入权限不会升级为全局源配置管理权');
});
