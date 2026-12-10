import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

import { DEFAULT_USER_PERMISSIONS, USER_PERMISSION_DEFINITIONS } from '../src/permissions.js';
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

test('新旧用户默认拥有所有已实现权限，管理员接口可修改普通用户权限', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'alice', password: 'password123', session: 'alice-token' }
    ] });
    t.after(() => app.d1.close());
    const { jsonAs } = helpers(app);

    const usersResponse = await app.request('/api/admin/users-with-quota', { headers: authHeaders('admin') });
    assert.equal(usersResponse.status, 200);
    const users = (await usersResponse.json()).users;
    const alice = users.find(user => user.username === 'alice');
    assert.deepEqual(alice.permissions, DEFAULT_USER_PERMISSIONS);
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
        webdavRead: false,
        webdavManage: false
    });
    assert.equal((await update.json()).permissions.write, false);

    const forbiddenWrite = await jsonAs('alice', '/api/folder/create', { name: 'should-not-exist', parentId: app.encryptedRootId });
    assert.equal(forbiddenWrite.status, 403);
    const forbiddenRename = await jsonAs('alice', '/api/rename', { type: 'file', id: 'missing', name: 'new' });
    assert.equal(forbiddenRename.status, 403);
    const forbiddenMove = await jsonAs('alice', '/api/move', {});
    assert.equal(forbiddenMove.status, 403);
    const forbiddenDelete = await jsonAs('alice', '/api/delete', {});
    assert.equal(forbiddenDelete.status, 403);
    const forbiddenShare = await jsonAs('alice', '/api/share/create', { itemType: 'file', itemId: 'missing' });
    assert.equal(forbiddenShare.status, 403);

    const davRead = await requestAsWithBasic(app, 'alice', '/dav/', 'PROPFIND');
    assert.equal(davRead.status, 403);
    const davWrite = await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'PUT', 'hello');
    assert.equal(davWrite.status, 403);
    const davGet = await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'GET');
    assert.equal(davGet.status, 403);

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
        webdavRead: true,
        webdavManage: true,
        write: false,
        delete: false,
        move: false,
        rename: false,
        copy: false
    });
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
        webdavManage: false,
        write: true,
        delete: true,
        move: true,
        rename: true,
        copy: true
    });
    assert.equal((await requestAsWithBasic(app, 'alice', '/dav/new.txt', 'PUT', 'hello')).status, 403,
        '细分写入权限不能替代 WebDAV 管理权限');

    await setPermissions(jsonAs, app.accounts.admin, app.accounts.alice, {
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

test('权限规范只公开当前实现的功能项', () => {
    const keys = USER_PERMISSION_DEFINITIONS.map(item => item.key);
    assert.deepEqual(keys, Object.keys(DEFAULT_USER_PERMISSIONS));
    assert.ok(!keys.some(key => /ftp|offline|archive|customShare/i.test(key)));
});
