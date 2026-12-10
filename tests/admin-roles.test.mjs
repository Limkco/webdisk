import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

test('管理员可提升普通用户、浏览全站挂载目录，且默认管理员不可删除', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    webdav.objects.set('/admin-secret.txt', Buffer.from('admin file'));
    webdav.directories.add('/docs');
    webdav.objects.set('/docs/guide.txt', Buffer.from('guide'));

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

    const storageResponse = await jsonAs('admin', '/api/admin/storages', {
        type: 'webdav',
        name: 'Admin WebDAV',
        config: { endpoint: webdav.endpoint },
        mountFolder: 'Admin mount',
        mountPath: '/'
    });
    assert.equal(storageResponse.status, 200);
    const storage = await storageResponse.json();
    const mount = app.d1.query(
        'SELECT id FROM folders WHERE user_id = ? AND mount_source_id = ?',
        [app.accounts.admin.id, storage.id]
    )[0];
    assert.ok(mount);

    assert.equal((await requestAs('alice', '/api/admin/users')).status, 403, '普通用户不能访问管理员接口');
    assert.equal((await requestAs('alice', '/api/admin/mount-browser')).status, 403, '全站挂载浏览必须受管理员鉴权保护');
    assert.equal((await jsonAs('bob', '/api/admin/promote-user', { userId: app.accounts.alice.id })).status, 403,
        '普通用户不能自行授予管理员权限');

    const promoted = await jsonAs('admin', '/api/admin/promote-user', { userId: app.accounts.alice.id });
    assert.equal(promoted.status, 200);
    assert.equal((await promoted.json()).isAdmin, true);
    assert.equal(app.d1.query('SELECT is_admin FROM users WHERE id = ?', [app.accounts.alice.id])[0].is_admin, 1);
    assert.equal((await requestAs('alice', '/api/admin/users')).status, 200,
        '现有会话应立即获得与默认管理员相同的管理员接口权限');

    const mountsResponse = await requestAs('alice', '/api/admin/mount-browser');
    assert.equal(mountsResponse.status, 200);
    const mounts = (await mountsResponse.json()).mounts;
    assert.ok(mounts.some(item => item.folderId === mount.id && item.ownerName === 'admin'),
        '提升后的管理员应能看到其他账号拥有的挂载目录');

    const rootResponse = await requestAs('alice', `/api/admin/mount-browser/${app.accounts.admin.id}/${mount.id}`);
    assert.equal(rootResponse.status, 200);
    const root = await rootResponse.json();
    assert.equal(root.owner.username, 'admin');
    assert.ok(root.contents.files.some(file => file.name === 'admin-secret.txt'),
        '管理员应能看到其他账号挂载根目录中的文件');
    const docs = root.contents.folders.find(folder => folder.name === 'docs');
    assert.ok(docs);
    const nestedResponse = await requestAs('alice', `/api/admin/mount-browser/${app.accounts.admin.id}/${docs.id}`);
    assert.equal(nestedResponse.status, 200);
    assert.ok((await nestedResponse.json()).contents.files.some(file => file.name === 'guide.txt'),
        '管理员应能浏览挂载目录的嵌套文件');

    const defaultAdminDelete = await jsonAs('alice', '/api/admin/delete-user', { userId: app.accounts.admin.id });
    assert.equal(defaultAdminDelete.status, 400);
    assert.ok(await app.db.get('SELECT id FROM users WHERE id = ?', [app.accounts.admin.id]),
        '任何管理员都不能删除默认 admin 账号');

    const promoteBob = await jsonAs('admin', '/api/admin/promote-user', { userId: app.accounts.bob.id });
    assert.equal(promoteBob.status, 200);
    const deletePromotedAdmin = await jsonAs('alice', '/api/admin/delete-user', { userId: app.accounts.bob.id });
    assert.equal(deletePromotedAdmin.status, 400,
        '与默认管理员权限一致，管理员账号之间也不能互相删除');
    assert.ok(await app.db.get('SELECT id FROM users WHERE id = ?', [app.accounts.bob.id]));

    await app.settle();
});
