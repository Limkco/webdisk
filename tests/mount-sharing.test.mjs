import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV, FileCtor } from './helpers/test-app.mjs';
import { getSingleSourceUsage } from '../src/data.js';
import Database from '../src/database.js';
import { WebDAVStorage } from '../src/storage/webdav.js';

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
    return `/api/folder/${encodeURIComponent(app.encryptId(id))}?syncNow=1`;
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

test('普通用户可加密全局挂载根目录和远端子目录，且只影响自己的挂载别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    webdav.directories.add('/docs');
    webdav.objects.set('/docs/private.txt', Buffer.from('mounted secret'));

    const bobId = app.accounts.bob.id;
    const bobPermissions = JSON.parse(app.d1.query(
        'SELECT permissions FROM users WHERE id = ?', [bobId]
    )[0].permissions);
    bobPermissions.passwordBypass = false;
    await app.db.run('UPDATE users SET permissions = ? WHERE id = ?', [JSON.stringify(bobPermissions), bobId]);

    const bobAlias = aliasFor(app, bobId, mount.id);
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    assert.ok(bobAlias && aliceAlias);

    // 首次列出挂载根目录会同步出远端子目录和文件的本地镜像记录。
    const initialListing = await requestAs('bob', folderUrl(app, bobAlias.id));
    assert.equal(initialListing.status, 200, await initialListing.clone().text());
    const contents = (await initialListing.json()).contents;
    const docs = contents.folders.find(folder => folder.name === 'docs');
    assert.ok(docs, '远端子目录应能作为项目内目录进行管理');
    const nestedListing = await requestAs('bob', folderUrl(app, docs.id));
    assert.equal(nestedListing.status, 200, await nestedListing.clone().text());
    const privateFile = (await nestedListing.json()).contents.files.find(file => file.name === 'private.txt');
    assert.ok(privateFile, '远端文件应能在本地目录镜像中找到');

    const lockRoot = await jsonAs('bob', '/api/folder/lock', {
        folderId: app.encryptId(bobAlias.id), password: 'mount-root-secret'
    });
    assert.equal(lockRoot.status, 200, await lockRoot.clone().text());
    const blockedRoot = await requestAs('bob', folderUrl(app, bobAlias.id));
    assert.equal(blockedRoot.status, 403);
    assert.equal((await blockedRoot.json()).error, 'LOCKED');

    const rootAuth = await jsonAs('bob', '/api/folder/auth', {
        folderId: app.encryptId(bobAlias.id), password: 'mount-root-secret'
    });
    assert.equal(rootAuth.status, 200, await rootAuth.clone().text());
    const rootCookie = (rootAuth.headers.get('set-cookie') || '').split(';')[0];
    assert.match(rootCookie, /^folder_auth_/);
    const requestWithRootUnlock = (path) => app.request(path, {
        headers: { cookie: `remember_me=${app.accounts.bob.token}; ${rootCookie}` }
    });
    assert.equal((await requestWithRootUnlock(folderUrl(app, bobAlias.id))).status, 200,
        '验证挂载根目录密码后应可重新浏览挂载内容');

    const lockNested = await jsonAs('bob', '/api/folder/lock', {
        folderId: docs.encrypted_id, password: 'nested-mount-secret'
    });
    assert.equal(lockNested.status, 200, await lockNested.clone().text());
    const blockedNested = await requestWithRootUnlock(folderUrl(app, docs.id));
    assert.equal(blockedNested.status, 403);
    assert.equal((await blockedNested.json()).error, 'LOCKED');
    const blockedFile = await requestWithRootUnlock(`/download/proxy/${privateFile.message_id}`);
    assert.equal(blockedFile.status, 403, '挂载子目录加密后，目录内文件下载也应被保护');

    const nestedAuth = await jsonAs('bob', '/api/folder/auth', {
        folderId: docs.encrypted_id, password: 'nested-mount-secret'
    });
    assert.equal(nestedAuth.status, 200, await nestedAuth.clone().text());
    const nestedCookie = (nestedAuth.headers.get('set-cookie') || '').split(';')[0];
    const unlockedFile = await app.request(`/download/proxy/${privateFile.message_id}`, {
        headers: { cookie: `remember_me=${app.accounts.bob.token}; ${rootCookie}; ${nestedCookie}` }
    });
    assert.equal(unlockedFile.status, 200, await unlockedFile.clone().text());
    assert.equal(await unlockedFile.text(), 'mounted secret');

    const aliceRoot = await requestAs('alice', folderUrl(app, aliceAlias.id));
    assert.equal(aliceRoot.status, 200, 'Bob 加密自己的全局挂载别名，不应影响 Alice 的访问');
});

test('挂载 WebDAV 在线保存检测到暂存内容截断时不覆盖原对象', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const listing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(listing.status, 200, await listing.clone().text());
    const seed = (await listing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed);

    webdav.truncateNextPut(2);
    const saved = await jsonAs('admin', '/api/file/save', {
        id: seed.message_id,
        content: 'replacement text that must be complete'
    });
    assert.equal(saved.status, 502, await saved.clone().text());
    assert.match((await saved.json()).message, /校验未通过/);
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed', '原位写入失败后必须从归档副本恢复');

    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [seed.message_id]);
    assert.equal(current.file_id, 'seed.txt');
    assert.equal(current.size, 4);
    const version = await app.db.get('SELECT file_id, size FROM file_versions WHERE message_id = ?', [seed.message_id]);
    assert.equal(version, null, '截断发生在暂存对象校验阶段，尚未覆盖远端原件，因此不应产生伪造的历史版本');
});

test('没有可归档原件时 MOVE 使用 no-overwrite，并保留竞态中出现的远端对象', async t => {
    const { app, webdav, jsonAs, mount, sourceId } = await setup(t);
    const messageId = `new-mounted-${crypto.randomUUID()}`;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, storage_id)
         VALUES (?, 'new-file.txt', 'text/plain', '', ?, 0, ?, ?, 'webdav', ?)`,
        [messageId, Date.now(), mount.id, app.accounts.admin.id, sourceId]
    );

    const originalMove = WebDAVStorage.prototype.moveObject;
    WebDAVStorage.prototype.moveObject = async function (sourceKey, targetKey, options) {
        assert.equal(options.overwrite, false, 'without a verified pre-image the transaction must not overwrite');
        webdav.objects.set('/new-file.txt', Buffer.from('created by another writer'));
        return await originalMove.call(this, sourceKey, targetKey, options);
    };
    let saved;
    try {
        saved = await jsonAs('admin', '/api/file/save', { id: messageId, content: 'my new file content' });
    } finally {
        WebDAVStorage.prototype.moveObject = originalMove;
    }

    assert.equal(saved.status, 409, await saved.clone().text());
    assert.equal(webdav.objects.get('/new-file.txt').toString(), 'created by another writer');
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [messageId]);
    assert.equal(current.file_id, '');
    assert.equal(current.size, 0);
    assert.equal((await app.db.get('SELECT state, active_key FROM file_save_operations WHERE message_id = ?',
        [messageId])).state, 'rolled_back');
    assert.equal(webdav.objects.size, 2, 'the transaction removes its own staged object but keeps the external target');
});

test('挂载 WebDAV MOVE 失败时从已归档副本恢复原对象', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const listing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(listing.status, 200, await listing.clone().text());
    const seed = (await listing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed);

    webdav.failNextMethod('MOVE', 500);
    const saved = await jsonAs('admin', '/api/file/save', { id: seed.message_id, content: 'replacement' });
    assert.equal(saved.status, 502, await saved.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed');
    assert.ok(webdav.requests.some(request => request.method === 'COPY' && request.url.includes('/seed.txt')),
        'uncertain failed writes must explicitly restore the archived pre-image');
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [seed.message_id]);
    assert.equal(current.file_id, 'seed.txt');
    assert.equal(current.size, 4);
});

test('挂载远端替换成功但 D1 批次失败时恢复旧路径并保留回滚版本', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const listing = await requestAs('admin', folderUrl(app, mount.id));
    const seed = (await listing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed);

    const originalRunBatch = Database.prototype.runBatch;
    let failedCommit = false;
    Database.prototype.runBatch = async function (statements) {
        if (!failedCommit && statements.some(statement => statement.sql.includes("SET state = 'committed'")
            && statement.sql.includes('file_save_operations'))) {
            failedCommit = true;
            throw new Error('simulated mounted D1 batch failure');
        }
        return await originalRunBatch.call(this, statements);
    };
    let saved;
    try {
        saved = await jsonAs('admin', '/api/file/save', { id: seed.message_id, content: 'new mounted bytes' });
    } finally {
        Database.prototype.runBatch = originalRunBatch;
    }

    assert.equal(failedCommit, true);
    assert.equal(saved.status, 502, await saved.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed');
    const current = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [seed.message_id]);
    assert.equal(current.file_id, 'seed.txt');
    assert.equal(current.size, 4);
    const version = await app.db.get('SELECT file_id, size FROM file_versions WHERE message_id = ?', [seed.message_id]);
    assert.ok(version);
    assert.equal(version.size, 4);
    assert.equal(webdav.objects.get(`/${version.file_id}`).toString(), 'seed');
    const operation = await app.db.get('SELECT state, active_key FROM file_save_operations WHERE message_id = ?',
        [seed.message_id]);
    assert.equal(operation.state, 'rolled_back');
    assert.equal(operation.active_key, null);
});

test('挂载 MOVE 已在远端完成但响应丢失时保留事务日志，并由后续恢复请求回滚', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const listing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(listing.status, 200, await listing.clone().text());
    const seed = (await listing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed);

    webdav.dropNextResponse('MOVE', '*');
    const originalCopy = WebDAVStorage.prototype.copy;
    let copyCalls = 0;
    WebDAVStorage.prototype.copy = async function (...args) {
        copyCalls += 1;
        if (copyCalls === 2) throw new Error('simulated temporary rollback outage');
        return await originalCopy.apply(this, args);
    };
    let saved;
    try {
        saved = await jsonAs('admin', '/api/file/save', { id: seed.message_id, content: 'replacement after lost MOVE reply' });
    } finally {
        WebDAVStorage.prototype.copy = originalCopy;
    }

    assert.equal(saved.status, 503, await saved.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'replacement after lost MOVE reply',
        'fake server applies MOVE before dropping the response, leaving an uncertain remote state');
    const pending = await app.db.get(
        'SELECT operation_id, state, needs_restore, active_key FROM file_save_operations WHERE message_id = ?',
        [seed.message_id]
    );
    assert.equal(pending.state, 'rollback_pending');
    assert.equal(pending.needs_restore, 1);
    assert.ok(pending.active_key);

    // Simulate the worker being unavailable until the lease expires; the next request's
    // maintenance hook must claim the journal and restore the verified backup.
    await app.settle();
    await app.db.run('UPDATE file_save_operations SET lease_until = 0 WHERE operation_id = ?', [pending.operation_id]);
    const trigger = await requestAs('admin', '/api/user/me');
    assert.equal(trigger.status, 200);
    await app.settle();

    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed');
    const restored = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', [seed.message_id]);
    assert.equal(restored.file_id, 'seed.txt');
    assert.equal(restored.size, 4);
    const completed = await app.db.get('SELECT state, active_key, needs_restore FROM file_save_operations WHERE operation_id = ?',
        [pending.operation_id]);
    assert.equal(completed.state, 'rolled_back');
    assert.equal(completed.active_key, null);
    assert.equal(completed.needs_restore, 0);
});

test('同一全局挂载路径的并发保存跨用户串行化', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const adminListing = await requestAs('admin', folderUrl(app, mount.id));
    const adminSeed = (await adminListing.json()).contents.files.find(file => file.name === 'seed.txt');
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const aliceListing = await requestAs('alice', folderUrl(app, aliceAlias.id));
    const aliceSeed = (await aliceListing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(adminSeed && aliceSeed);

    const heldCopy = webdav.holdNext('COPY', '/seed.txt');
    const firstSave = jsonAs('admin', '/api/file/save', { id: adminSeed.message_id, content: 'first writer' });
    await heldCopy.started;
    let competingSave;
    try {
        competingSave = await jsonAs('alice', '/api/file/save', { id: aliceSeed.message_id, content: 'second writer' });
    } finally {
        heldCopy.release();
    }
    const first = await firstSave;
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(competingSave.status, 409, await competingSave.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'first writer');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_save_operations WHERE state = \'committed\'')).n, 1);
});

test('同一全局挂载路径的其他用户镜像在保存后更新 ETag，并拒绝旧编辑器覆盖', async t => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const adminListing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(adminListing.status, 200, await adminListing.clone().text());
    const adminSeed = (await adminListing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(adminSeed);

    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const aliceListing = await requestAs('alice', folderUrl(app, aliceAlias.id));
    assert.equal(aliceListing.status, 200, await aliceListing.clone().text());
    const aliceSeed = (await aliceListing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(aliceSeed);
    const aliceInitial = await requestAs('alice', `/download/proxy/${aliceSeed.message_id}`);
    const staleEtag = aliceInitial.headers.get('etag');
    assert.ok(staleEtag);

    const saved = await jsonAs('admin', '/api/file/save', {
        id: adminSeed.message_id, content: 'updated by admin'
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'updated by admin');

    const aliceCurrent = await requestAs('alice', `/download/proxy/${aliceSeed.message_id}`);
    assert.equal(await aliceCurrent.text(), 'updated by admin');
    assert.notEqual(aliceCurrent.headers.get('etag'), staleEtag,
        'all local mirrors of a shared mounted path must advance their validator');
    const staleSave = await jsonAs('alice', '/api/file/save', {
        id: aliceSeed.message_id, content: 'stale overwrite', expectedEtag: staleEtag
    });
    assert.equal(staleSave.status, 409, await staleSave.clone().text());
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'updated by admin');
    assert.equal((await app.db.get(
        'SELECT COUNT(*) AS n FROM files WHERE file_id = ? AND storage_id = ?', ['seed.txt', sourceId]
    )).n, 2);
});

test('挂载 WebDAV 无法登记旧版本时必须拒绝覆盖远端文件', async t => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const listing = await requestAs('admin', folderUrl(app, mount.id));
    assert.equal(listing.status, 200, await listing.clone().text());
    const seed = (await listing.json()).contents.files.find(file => file.name === 'seed.txt');
    assert.ok(seed);

    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('INSERT INTO file_versions')) throw new Error('simulated version index failure');
        return await originalRun.call(this, sql, params);
    };
    try {
        const moveCount = webdav.requests.filter(request => request.method === 'MOVE').length;
        const saved = await jsonAs('admin', '/api/file/save', { id: seed.message_id, content: 'replacement' });
        assert.equal(saved.status, 502);
        assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed', '无法保存回滚版本时不能覆写源对象');
        assert.equal(webdav.requests.filter(request => request.method === 'MOVE').length, moveCount,
            '版本登记失败时不得把暂存对象移动到原路径');
    } finally {
        Database.prototype.run = originalRun;
    }
});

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

    // 每个用户的挂载镜像计入个人配额；同一共享对象仍由源级用量统计去重。
    await app.db.run('UPDATE users SET max_storage_bytes = 1 WHERE id = ?', [app.accounts.bob.id]);
    assert.deepEqual(await (await requestAs('bob', '/api/user/quota')).json(), { max: 1, used: 4 });
    const blockedEdit = await jsonAs('bob', '/api/file/save', { id: seed.message_id, content: 'edited by Bob' });
    assert.equal(blockedEdit.status, 413, '挂载内容已超过个人配额时，在线编辑应被拒绝');
    const blockedUpload = await uploadAs(requestAs, 'bob', app, bobAlias.id, 'blocked.txt', 'new content');
    assert.equal(blockedUpload.status, 413, '挂载目录上传也应受个人配额限制');
    const davAuth = { Authorization: `Basic ${Buffer.from('bob:password123').toString('base64')}` };
    const blockedDavPut = await app.request('/dav/Team/blocked-dav.txt', {
        method: 'PUT', headers: davAuth, body: 'dav content'
    });
    assert.equal(blockedDavPut.status, 507, 'WebDAV PUT 到挂载目录也应受个人配额限制');
    const blockedDavCopy = await app.request('/dav/Team/seed.txt', {
        method: 'COPY', headers: { ...davAuth, Destination: '/dav/Team/copied.txt' }
    });
    assert.equal(blockedDavCopy.status, 507, 'WebDAV COPY 到挂载目录也应受个人配额限制');

    // 后续共享挂载行为测试取消个人限额.
    await app.db.run('UPDATE users SET max_storage_bytes = 0 WHERE id = ?', [app.accounts.bob.id]);
    const edit = await jsonAs('bob', '/api/file/save', { id: seed.message_id, content: 'edited by Bob' });
    assert.equal(edit.status, 200);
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

    // 普通删除将共享远端对象放入所有挂载用户的回收站，不触碰远端对象或版本。
    await requestAs('alice', folderUrl(app, aliceAlias.id));
    const deleteSeed = fileRow(app, app.accounts.alice.id, aliceAlias.id, 'seed.txt');
    assert.ok(deleteSeed);
    const deletedSeed = await jsonAs('alice', '/api/delete', { files: [deleteSeed.message_id] });
    assert.equal(deletedSeed.status, 200);
    assert.equal(webdav.objects.has('/seed.txt'), true);
    assert.equal(webdav.objects.has(versionKey), true);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND user_id IN (?, ?, ?) AND is_deleted = 1',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 3, '所有挂载别名都应看到共享回收站条目');
    const bobTrash = await (await requestAs('bob', '/api/trash')).json();
    const bobSeed = bobTrash.files.find(file => file.name === 'seed.txt');
    assert.ok(bobSeed, '未单独浏览过该文件的挂载用户也应看到共享回收站内容');

    const permanentSeed = await jsonAs('bob', '/api/delete', {
        files: [bobSeed.message_id], folders: [], permanent: true
    });
    assert.equal(permanentSeed.status, 200, await permanentSeed.clone().text());
    assert.equal(webdav.objects.has('/seed.txt'), false, '只有永久删除才删除共享远端对象');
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
    assert.equal(webdav.objects.has('/docs/renamed.txt'), true);
    assert.equal(webdav.directories.has('/docs'), true);
    assert.equal((await app.anonymous(`/api/public/share/${publicShareBody.token}`)).status, 404,
        '共享目录进入回收站后也应撤销其公开链接');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM folders WHERE name = ? AND user_id IN (?, ?, ?) AND is_deleted = 1',
        ['docs', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 3, '共享目录应保留为所有别名可见的回收站镜像');
});

test('共享 WebDAV 回收站可跨别名查看、还原原路径并永久删除文件和目录', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    webdav.directories.add('/docs');
    webdav.directories.add('/docs/manuals');
    webdav.objects.set('/docs/manuals/guide.txt', Buffer.from('shared guide'));
    webdav.objects.set('/docs/manuals/report.txt', Buffer.from('shared report'));

    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    const aliceRoot = await (await requestAs('alice', folderUrl(app, aliceAlias.id))).json();
    const aliceDocs = aliceRoot.contents.folders.find(folder => folder.name === 'docs');
    assert.ok(aliceDocs);
    const aliceDocsListing = await (await requestAs('alice', folderUrl(app, aliceDocs.id))).json();
    const aliceManuals = aliceDocsListing.contents.folders.find(folder => folder.name === 'manuals');
    assert.ok(aliceManuals);
    const aliceManualListing = await (await requestAs('alice', folderUrl(app, aliceManuals.id))).json();
    const guide = aliceManualListing.contents.files.find(file => file.name === 'guide.txt');
    assert.ok(guide);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE file_id = ? AND user_id = ?',
        ['docs/manuals/guide.txt', app.accounts.bob.id]
    )[0].n, 0, 'Bob 在删除前没有浏览过该文件');

    const softDelete = await jsonAs('alice', '/api/delete', { files: [guide.message_id] });
    assert.equal(softDelete.status, 200, await softDelete.clone().text());
    assert.equal(webdav.objects.get('/docs/manuals/guide.txt').toString(), 'shared guide');
    const bobTrash = await (await requestAs('bob', '/api/trash')).json();
    const bobGuide = bobTrash.files.find(file => file.name === 'guide.txt');
    assert.ok(bobGuide, '共享挂载用户即使没有原有镜像也能看到共享回收站条目');

    const restored = await jsonAs('bob', '/api/trash/restore', { files: [bobGuide.message_id], folders: [] });
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.equal(webdav.objects.get('/docs/manuals/guide.txt').toString(), 'shared guide', '还原保留原远端路径和内容');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE file_id = ? AND is_deleted = 0 AND deleted_at IS NULL',
        ['docs/manuals/guide.txt']
    )[0].n, 3, '还原状态必须同步到每个用户的别名镜像');

    const trashAgain = await jsonAs('alice', '/api/delete', { files: [guide.message_id] });
    assert.equal(trashAgain.status, 200);
    const bobTrashAgain = await (await requestAs('bob', '/api/trash')).json();
    const bobGuideAgain = bobTrashAgain.files.find(file => file.name === 'guide.txt');
    assert.ok(bobGuideAgain);
    const permanentFile = await jsonAs('bob', '/api/delete', {
        files: [bobGuideAgain.message_id], folders: [], permanent: true
    });
    assert.equal(permanentFile.status, 200, await permanentFile.clone().text());
    assert.equal(webdav.objects.has('/docs/manuals/guide.txt'), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE file_id = ?', ['docs/manuals/guide.txt'])[0].n, 0);

    const aliceReport = aliceManualListing.contents.files.find(file => file.name === 'report.txt');
    // The first listing was made before report was inserted, so refresh the mounted directory once.
    const refreshedManuals = await (await requestAs('alice', folderUrl(app, aliceManuals.id))).json();
    const report = refreshedManuals.contents.files.find(file => file.name === 'report.txt');
    assert.ok(report || aliceReport);
    const deletedFolder = await jsonAs('alice', '/api/delete', { folders: [aliceManuals.id] });
    assert.equal(deletedFolder.status, 200, await deletedFolder.clone().text());
    assert.equal(webdav.objects.has('/docs/manuals/report.txt'), true, '目录软删除不应删除远端子项');
    const bobFolderTrash = await (await requestAs('bob', '/api/trash')).json();
    const bobManualsTrash = bobFolderTrash.folders.find(folder => folder.name === 'manuals');
    assert.ok(bobManualsTrash, '其他挂载用户也应看到共享目录回收站条目');

    const restoredFolder = await jsonAs('bob', '/api/trash/restore', { files: [], folders: [bobManualsTrash.id] });
    assert.equal(restoredFolder.status, 200, await restoredFolder.clone().text());
    assert.equal(webdav.objects.get('/docs/manuals/report.txt').toString(), 'shared report', '目录还原应回到原远端目录');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM folders WHERE mount_path = ? AND is_deleted = 0 AND deleted_at IS NULL',
        ['/docs/manuals']
    )[0].n, 3, '目录还原状态必须同步到每个别名');

    const deleteFolderAgain = await jsonAs('alice', '/api/delete', { folders: [aliceManuals.id] });
    assert.equal(deleteFolderAgain.status, 200);
    const bobFolderTrashAgain = await (await requestAs('bob', '/api/trash')).json();
    const bobManualsTrashAgain = bobFolderTrashAgain.folders.find(folder => folder.name === 'manuals');
    assert.ok(bobManualsTrashAgain);
    const permanentFolder = await jsonAs('bob', '/api/delete', {
        files: [], folders: [bobManualsTrashAgain.id], permanent: true
    });
    assert.equal(permanentFolder.status, 200, await permanentFolder.clone().text());
    assert.equal(webdav.objects.has('/docs/manuals/report.txt'), false);
    assert.equal(webdav.directories.has('/docs/manuals'), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM folders WHERE mount_path = ?', ['/docs/manuals'])[0].n, 0);
});

test('清空回收站会永久删除共享挂载对象并清理所有别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount } = await setup(t);
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    await requestAs('alice', folderUrl(app, aliceAlias.id));
    const aliceSeed = fileRow(app, app.accounts.alice.id, aliceAlias.id, 'seed.txt');
    assert.ok(aliceSeed);

    const trashed = await jsonAs('alice', '/api/delete', { files: [aliceSeed.message_id] });
    assert.equal(trashed.status, 200);
    assert.equal(webdav.objects.has('/seed.txt'), true);
    const bobTrash = await (await requestAs('bob', '/api/trash')).json();
    assert.ok(bobTrash.files.some(file => file.name === 'seed.txt'));

    const emptied = await jsonAs('bob', '/api/trash/empty', {});
    assert.equal(emptied.status, 200, await emptied.clone().text());
    assert.equal(webdav.objects.has('/seed.txt'), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE file_id = ?', ['seed.txt'])[0].n, 0);
});

test('管理员可改名全局挂载入口，并同步别名且源列表不重复列别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    for (const username of ['admin', 'alice', 'bob']) {
        const alias = aliasFor(app, app.accounts[username].id, mount.id);
        assert.equal((await requestAs(username, folderUrl(app, alias.id))).status, 200);
    }
    const before = await (await requestAs('admin', '/api/admin/storages')).json();
    const source = before.storages.find(item => item.id === sourceId);
    assert.ok(source);
    assert.deepEqual(source.mounts.map(item => item.id), [mount.id], '源列表只展示拥有者挂载入口，不展开其他用户的别名');
    assert.equal(source.contents.mounts, 1, '自动生成的用户别名不计入挂载根数量');
    assert.equal(source.contents.files, 3, '内容确认数应覆盖所有用户的本地索引副本');

    const renamed = await jsonAs('admin', '/api/admin/mount/rename', { folderId: mount.id, name: '共享资料' });
    assert.equal(renamed.status, 200);
    assert.equal(app.d1.query('SELECT name FROM folders WHERE id = ?', [mount.id])[0].name, '共享资料');
    for (const username of ['admin', 'alice', 'bob']) {
        const alias = aliasFor(app, app.accounts[username].id, mount.id);
        assert.ok(alias);
        assert.equal(alias.name, '共享资料', `${username} 的全局别名名称应同步更新`);
    }

    const savedWithRename = await jsonAs('admin', '/api/admin/storages', {
        id: sourceId,
        type: 'webdav',
        name: 'Team WebDAV',
        config: { endpoint: webdav.endpoint },
        mountFolderId: mount.id,
        mountFolderName: '表单保存的名称'
    });
    assert.equal(savedWithRename.status, 200);
    assert.deepEqual((await savedWithRename.json()).renamedMount, { folderId: mount.id, name: '表单保存的名称' });
    assert.equal(app.d1.query('SELECT mount_path FROM folders WHERE id = ?', [mount.id])[0].mount_path, '/',
        '修改挂载名称不能改变远端路径');
    for (const username of ['admin', 'alice', 'bob']) {
        assert.equal(aliasFor(app, app.accounts[username].id, mount.id).name, '表单保存的名称');
    }

    const conflict = await jsonAs('admin', '/api/admin/mount/rename', { folderId: mount.id, name: '表单保存的名称' });
    assert.equal(conflict.status, 200, '提交当前名称应保持幂等');
    assert.equal((await (await requestAs('admin', '/api/admin/storages')).json()).storages
        .find(item => item.id === sourceId).mounts[0].name, '表单保存的名称');
});

test('挂载重命名会避开回收站中仍占用唯一名称的目录', async (t) => {
    const { app, jsonAs, mount } = await setup(t);
    const bob = app.accounts.bob;
    const stale = await app.db.run(
        'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
        ['Recovered name', bob.rootId, bob.id]
    );
    await app.db.run(
        'UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ? AND user_id = ?',
        [Date.now(), stale.meta.last_row_id, bob.id]
    );

    const renamed = await jsonAs('admin', '/api/admin/mount/rename', {
        folderId: mount.id,
        name: 'Recovered name'
    });
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const bobAlias = aliasFor(app, bob.id, mount.id);
    assert.equal(bobAlias.name, 'Recovered name - admin',
        'Bob 的软删除目录仍占用数据库唯一键，应由别名自动选择无冲突名');
    assert.equal(app.d1.query('SELECT id FROM folders WHERE id = ?', [stale.meta.last_row_id]).length, 1,
        '挂载重命名不应改动用户回收站项目');

    const longName = 'n'.repeat(200);
    const staleLongName = await app.db.run(
        'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
        [longName, bob.rootId, bob.id]
    );
    await app.db.run(
        'UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ? AND user_id = ?',
        [Date.now(), staleLongName.meta.last_row_id, bob.id]
    );
    const renamedLong = await jsonAs('admin', '/api/admin/mount/rename', {
        folderId: mount.id,
        name: longName
    });
    assert.equal(renamedLong.status, 200, await renamedLong.clone().text());
    const longAliasName = aliasFor(app, bob.id, mount.id).name;
    assert.ok(longAliasName.length <= 200 && longAliasName.endsWith(' - admin'),
        '最大长度名称发生冲突时应保留可区分后缀，并遵守字段长度限制');
});

test('挂载内容可停用后再启用；远端文件和别名都保留', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(bobAlias);
    assert.equal((await requestAs('bob', folderUrl(app, bobAlias.id))).status, 200);
    const bobFile = fileRow(app, app.accounts.bob.id, bobAlias.id, 'seed.txt');
    const shared = await jsonAs('bob', '/api/share/create', { itemType: 'file', itemId: bobFile.message_id });
    assert.equal(shared.status, 200);
    const share = await shared.json();
    const edit = await jsonAs('bob', '/api/file/save', { id: bobFile.message_id, content: 'edited before disable' });
    assert.equal(edit.status, 200);
    const version = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE user_id = ? AND message_id = ?',
        [app.accounts.bob.id, bobFile.message_id]
    )[0];
    assert.ok(version);
    const versionKey = `/${String(version.file_id).replace(/^\/+/, '')}`;
    const filesBeforeDisable = app.d1.query('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['seed.txt'])[0].n;

    const inspect = await jsonAs('admin', '/api/admin/storages/update', { id: sourceId, enabled: false });
    assert.equal(inspect.status, 409, '停用前应先检查并提示挂载文件和目录');
    assert.equal((await inspect.json()).requiresForce, true);
    const disabled = await jsonAs('admin', '/api/admin/storages/update', { id: sourceId, enabled: false, force: true });
    assert.equal(disabled.status, 200, '管理员确认后可停用；操作不清理本地数据');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 3);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['seed.txt'])[0].n, filesBeforeDisable,
        '强制停用不删减任何用户的本地镜像行');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 1,
        '强制停用保留私有版本记录');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM shares WHERE token = ?', [share.token])[0].n, 1,
        '强制停用保留相关分享');
    assert.equal(webdav.objects.has(versionKey), true, '强制停用不删除私有版本对象');
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'edited before disable');
    const unavailable = await requestAs('bob', folderUrl(app, bobAlias.id));
    assert.equal(unavailable.status, 502, '停用后挂载暂不可访问，重新启用即可恢复');

    const enabled = await jsonAs('admin', '/api/admin/storages/update', { id: sourceId, enabled: true });
    assert.equal(enabled.status, 200);
    const restored = await requestAs('bob', folderUrl(app, bobAlias.id));
    assert.equal(restored.status, 200);
    assert.ok((await restored.json()).contents.files.some(file => file.name === 'seed.txt'));
});

test('删除有内容的挂载源会清理镜像并保留远端文件；版本对象失败时整体可重试', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const aliases = Object.fromEntries(['admin', 'alice', 'bob'].map(username => [
        username, aliasFor(app, app.accounts[username].id, mount.id)
    ]));
    for (const [username, alias] of Object.entries(aliases)) {
        assert.ok(alias);
        assert.equal((await requestAs(username, folderUrl(app, alias.id))).status, 200);
    }
    const bobFile = fileRow(app, app.accounts.bob.id, aliases.bob.id, 'seed.txt');
    assert.ok(bobFile);
    const edit = await jsonAs('bob', '/api/file/save', { id: bobFile.message_id, content: 'versioned by Bob' });
    assert.equal(edit.status, 200);
    const version = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE message_id = ? AND user_id = ?',
        [bobFile.message_id, app.accounts.bob.id]
    )[0];
    assert.ok(version);
    const versionKey = `/${version.file_id}`;

    const disable = await jsonAs('admin', '/api/admin/storages/update', { id: sourceId, enabled: false, force: true });
    assert.equal(disable.status, 200);
    webdav.failNext('DELETE', versionKey, 503);
    const failed = await requestAs('admin', `/api/admin/storages/${encodeURIComponent(sourceId)}?force=true`, { method: 'DELETE' });
    assert.equal(failed.status, 502);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 3,
        '私有版本对象删除失败时不能提前解除任何别名');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['seed.txt'])[0].n, 3);
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [version.id]).length);
    assert.ok(webdav.objects.has('/seed.txt'), '失败及重试均不删除共享源实时文件');

    const retried = await requestAs('admin', `/api/admin/storages/${encodeURIComponent(sourceId)}?force=true`, { method: 'DELETE' });
    assert.equal(retried.status, 200);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE storage_id = ?', [sourceId])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 0);
    assert.equal(webdav.objects.has(versionKey), false);
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'versioned by Bob');
});

test('源删除遇到非挂载文件版本清理失败时不应先解除全局挂载', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const userId = app.accounts.admin.id;
    const rootId = app.accounts.admin.rootId;
    const localFolderResponse = await jsonAs('admin', '/api/folder/create', {
        name: 'Private source folder', parentId: app.encryptId(rootId)
    });
    assert.equal(localFolderResponse.status, 200);
    const localFolder = (await localFolderResponse.json()).folder;
    const upload = await uploadAs(requestAs, 'admin', app, localFolder.id, 'private.txt', 'private content');
    assert.equal(upload.status, 200);
    const privateFile = fileRow(app, userId, localFolder.id, 'private.txt');
    assert.ok(privateFile);
    const edit = await jsonAs('admin', '/api/file/save', {
        id: privateFile.message_id, content: 'versioned content'
    });
    assert.equal(edit.status, 200);
    const version = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE message_id = ? AND user_id = ?',
        [privateFile.message_id, userId]
    )[0];
    assert.ok(version);
    const versionKey = `/${version.file_id}`;
    const aliasesBefore = app.d1.query(
        'SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]
    )[0].n;
    assert.equal(aliasesBefore, 3);

    webdav.failNext('DELETE', versionKey, 503);
    const failed = await requestAs('admin', `/api/admin/storages/${encodeURIComponent(sourceId)}?force=true`, {
        method: 'DELETE'
    });
    assert.equal(failed.status, 502);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]
    )[0].n, aliasesBefore, '源删除失败时挂载别名应保持可见，允许用户正常重试');
    assert.ok(await app.db.get('SELECT id FROM folders WHERE id = ?', [mount.id]),
        '源删除失败不能先移除自动创建的挂载入口');
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [version.id]).length);

    const retried = await requestAs('admin', `/api/admin/storages/${encodeURIComponent(sourceId)}?force=true`, {
        method: 'DELETE'
    });
    assert.equal(retried.status, 200, await retried.clone().text());
});

test('清空回收站的普通文件删除失败时不应先移除其中的挂载别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const userId = app.accounts.admin.id;
    const rootId = app.accounts.admin.rootId;
    const upload = await uploadAs(requestAs, 'admin', app, rootId, 'ordinary-trash.txt', 'trash content');
    assert.equal(upload.status, 200);
    const ordinaryFile = fileRow(app, userId, rootId, 'ordinary-trash.txt');
    assert.ok(ordinaryFile);
    const softDelete = await jsonAs('admin', '/api/delete', { files: [ordinaryFile.message_id] });
    assert.equal(softDelete.status, 200);

    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), mount.id]);
    const aliasCount = app.d1.query(
        'SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]
    )[0].n;
    assert.equal(aliasCount, 3);
    webdav.failNext('DELETE', `/${ordinaryFile.file_id}`, 503);

    const failed = await requestAs('admin', '/api/trash/empty', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(failed.status, 400);
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]
    )[0].n, aliasCount, '远端对象删除失败时挂载别名必须仍可见');
    assert.ok(await app.db.get('SELECT id FROM folders WHERE id = ?', [mount.id]));
    assert.ok(await app.db.get('SELECT id FROM files WHERE message_id = ?', [ordinaryFile.message_id]));

    const retry = await requestAs('admin', '/api/trash/empty', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(retry.status, 200, await retry.clone().text());
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]
    )[0].n, 0);
    assert.equal(await app.db.get('SELECT id FROM files WHERE message_id = ?', [ordinaryFile.message_id]), null);
    assert.equal(await app.db.get('SELECT id FROM folders WHERE id = ?', [mount.id]), null);
    assert.equal(webdav.objects.has(`/${ordinaryFile.file_id}`), false);
    assert.equal((await app.kv.get('config', { type: 'json' })).storages[0].id, sourceId);
});

test('解除全局挂载前回收所有别名私有版本与镜像；失败时保持挂载可重试', async (t) => {
    const { app, webdav, requestAs, jsonAs, mount, sourceId } = await setup(t);
    const bobAlias = aliasFor(app, app.accounts.bob.id, mount.id);
    assert.ok(bobAlias);
    await requestAs('admin', folderUrl(app, mount.id));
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
    assert.equal(failedUnmount.status, 502);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 3,
        '远端版本清理失败时不能先删除别名映射');
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [version.id]).length);
    assert.ok(webdav.objects.has('/seed.txt'));

    const retry = await jsonAs('admin', '/api/admin/mount', { folderId: mount.id, unmount: true });
    assert.equal(retry.status, 200);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE storage_id = ?', [sourceId])[0].n, 0,
        '解除挂载必须清理拥有者与接收用户的数据库镜像行');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 0);
    const root = app.d1.query('SELECT mount_source_id, mount_path, mount_auto_created FROM folders WHERE id = ?', [mount.id])[0];
    assert.ok(root, '解除挂载保留拥有者的空目录');
    assert.equal(root.mount_source_id, null);
    assert.equal(root.mount_path, null);
    assert.equal(root.mount_auto_created, 0, '手动解除后目录不再被当成源自动创建物');
    assert.equal(webdav.objects.has(versionKey), false);
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'versioned by Bob', '解除挂载只清理镜像与私有版本，不删除共享源内容');

    const deletedSource = await requestAs('admin', `/api/admin/storages/${encodeURIComponent(sourceId)}`, { method: 'DELETE' });
    assert.equal(deletedSource.status, 200, '解除挂载后的空目录与镜像不能再阻止删除源配置');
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
    const softDelete = await jsonAs('alice', '/api/delete', { files: [aliceFile.message_id] });
    assert.equal(softDelete.status, 200, await softDelete.clone().text());
    assert.equal(webdav.objects.has('/seed.txt'), true, '共享软删除不会触碰实时远端对象');
    webdav.failNext('DELETE', versionKey, 503);
    const failed = await jsonAs('alice', '/api/delete', {
        files: [aliceFile.message_id], permanent: true
    });
    assert.equal(failed.status, 400);
    assert.equal(webdav.objects.has('/seed.txt'), false, '远端 DELETE 已完成，但版本清理未完成');
    assert.equal(app.d1.query(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND user_id IN (?, ?, ?)',
        ['seed.txt', app.accounts.admin.id, app.accounts.alice.id, app.accounts.bob.id]
    )[0].n, 3, '任何别名行都不应在其他用户版本对象删除失败时提前清除');
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [bobVersion.id]).length);

    const retried = await jsonAs('alice', '/api/delete', { files: [aliceFile.message_id], permanent: true });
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

    const hidePermission = await jsonAs('admin', '/api/admin/user-permissions', {
        userId: app.accounts.bob.id,
        permissions: { viewHidden: false },
        isDisabled: false
    });
    assert.equal(hidePermission.status, 200, '隐藏挂载应与账号级“隐藏可见”权限共同生效');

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
    assert.equal(davHidden.status, 404, '未授权查看隐藏目录时，WebDAV 也应拒绝访问');

    const revealPermission = await jsonAs('admin', '/api/admin/user-permissions', {
        userId: app.accounts.bob.id,
        permissions: { viewHidden: true },
        isDisabled: false
    });
    assert.equal(revealPermission.status, 200);
    const bobVisibleRoot = await (await requestAs('bob', folderUrl(app, app.accounts.bob.rootId))).json();
    assert.ok(bobVisibleRoot.contents.folders.some(folder => String(folder.id) === String(bobAlias.id)),
        '账号级“隐藏可见”权限应允许查看管理员标记隐藏的挂载');
    const davVisible = await app.anonymous(`/dav/${encodeURIComponent(bobAlias.name)}/`, {
        method: 'PROPFIND',
        headers: { Authorization: auth, Depth: '1' }
    });
    assert.equal(davVisible.status, 207, 'WebDAV 同样应尊重账号级隐藏可见权限');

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

test('同一存储源拒绝第二个配置挂载根，但保留已有全局用户别名', async (t) => {
    const { app, webdav, requestAs, jsonAs, sourceId, mount } = await setup(t);
    const secondFolder = await jsonAs('admin', '/api/folder/create', {
        name: 'Second mount attempt', parentId: app.encryptId(app.accounts.admin.rootId)
    });
    assert.equal(secondFolder.status, 200);
    const secondFolderId = (await secondFolder.json()).folder.id;
    const aliasesBefore = app.d1.query(
        'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id',
        [mount.id]
    );
    assert.equal(aliasesBefore.length, 3);

    const rejected = await jsonAs('admin', '/api/admin/mount', {
        folderId: secondFolderId, sourceId, path: '/'
    });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'SOURCE_ALREADY_MOUNTED');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM folders WHERE mount_source_id = ?', [sourceId])[0].n, 3,
        '只有一个配置根加其他用户的别名，拒绝请求不生成新的根或别名');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])[0].n, 3,
        '冲突不能移除原有用户别名');
    assert.equal(app.d1.query('SELECT mount_source_id FROM folders WHERE id = ?', [secondFolderId])[0].mount_source_id, null);
    const aliceAlias = aliasFor(app, app.accounts.alice.id, mount.id);
    assert.ok(aliceAlias);
    assert.equal((await requestAs('alice', folderUrl(app, aliceAlias.id))).status, 200);
    assert.equal(webdav.objects.get('/seed.txt').toString(), 'seed');
});
