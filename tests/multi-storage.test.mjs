import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';
import Database from '../src/database.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { listStorages, defaultStorageId, resolveStorageIdForFolder, lookupFolderStorageId, STORAGE_MODES } from '../src/storage/index.js';

// 多存储源：同时挂载多个存储后端，并按目录挂载。
//   - config.storages: [{ id, type, name, config, enabled }]
//   - 老配置（只有一个 storageMode）自动当成唯一一个源
//   - files.storage_id / folders.storage_id 记录实际所属的源
//   - folders.mount_source_id + mount_path 表示挂载点
//   - 跨源移动/复制被直接禁止（移动只改元数据，对象留在原源）

const twoStorageConfig = (davA, davB) => ({
    storages: [
        { id: 'src-a', type: 'webdav', name: '源 A', config: { endpoint: davA.endpoint }, enabled: true },
        { id: 'src-b', type: 'webdav', name: '源 B', config: { endpoint: davB.endpoint }, enabled: true }
    ],
    defaultStorageId: 'src-a'
});

async function makeApp(t, davA, davB) {
    t.after(() => { davA.server.close(); davB.server.close(); });
    const app = await createTestApp({ config: twoStorageConfig(davA, davB) });
    t.after(() => app.d1.close());
    return app;
}

const mkFolder = (app, name, parentId, sourceId) => app.request('/api/folder/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parentId: app.encryptId(parentId), ...(sourceId ? { sourceId } : {}) })
}).then(r => r.json());

const move = (app, payload) => app.request('/api/move', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
}).then(r => r.json());

test('旧配置（单一 storageMode）被识别为一个源，行为不变', async () => {
    const legacy = { storageMode: 'webdav', webdav: { endpoint: 'https://dav.example' } };
    const list = listStorages(legacy);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'webdav');
    assert.equal(list[0].type, 'webdav');
    assert.equal(list[0].legacy, true);
    assert.equal(defaultStorageId(legacy), 'webdav');

    // 没有任何配置时为空
    assert.deepEqual(listStorages({}), []);
    assert.equal(defaultStorageId({}), null);

    // 显式默认源已停用时，回退到仍启用的源；全部停用时不返回不可用源
    const disabledDefault = {
        storages: [
            { id: 'off', type: 'webdav', enabled: false },
            { id: 'on', type: 's3', enabled: true }
        ],
        defaultStorageId: 'off'
    };
    assert.equal(defaultStorageId(disabledDefault), 'on');
    assert.equal(defaultStorageId({ storages: [disabledDefault.storages[0]], defaultStorageId: 'off' }), null);
});

test('目录继承父目录的存储源', async () => {
    const config = {
        storages: [
            { id: 'src-a', type: 'webdav', name: 'A', config: {}, enabled: true },
            { id: 'src-b', type: 'webdav', name: 'B', config: {}, enabled: true }
        ],
        defaultStorageId: 'src-b'
    };
    assert.equal(resolveStorageIdForFolder({ id: 1, storage_id: 'src-a' }, config), 'src-a');
    // 自己没设：沿父链找
    assert.equal(resolveStorageIdForFolder({ id: 2, parent: { id: 1, storage_id: 'src-a' } }, config), 'src-a');
    // 都没设：默认源
    assert.equal(resolveStorageIdForFolder({ id: 3, parent: { id: 1 } }, config), 'src-b');

    let deepFolder = { id: 0, storage_id: 'src-a' };
    for (let depth = 1; depth <= 65; depth++) deepFolder = { id: depth, parent: deepFolder };
    assert.equal(resolveStorageIdForFolder(deepFolder, config), 'src-a',
        '内存目录父链不应因 64 层保护而错回默认源');
});

test('数据库存储源继承会遍历超过 64 层的祖先', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const config = {
        storages: [
            { id: 'src-a', type: 'webdav', name: 'A', config: {}, enabled: true },
            { id: 'src-b', type: 's3', name: 'B', config: {}, enabled: true }
        ],
        defaultStorageId: 'src-b'
    };
    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ? AND user_id = ?', ['src-a', rootId, userId]);

    let parentId = rootId;
    for (let depth = 1; depth <= 65; depth++) {
        const result = await app.db.run(
            'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
            [`Inherited ${depth}`, parentId, userId]
        );
        parentId = result.meta.last_row_id;
    }
    assert.equal(await lookupFolderStorageId(app.db, parentId, config), 'src-a',
        '跨源验证与存储路由必须识别任意深度上的源归属');
});

test('两个源同时在线：各自上传的文件记住自己的源', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    const app = await makeApp(t, davA, davB);
    const rootId = app.accounts.tester.rootId;

    // 默认源 A：普通上传
    const upA = await app.upload([{ name: 'a.txt', content: 'in A' }]);
    assert.equal(upA.status, 200);

    // 在根下建一个挂到 B 的目录，上传到那里
    const created = await mkFolder(app, 'onto-B', rootId, 'src-b');
    assert.equal(created.success, true, JSON.stringify(created));

    const folderRow = app.d1.query(`SELECT storage_id FROM folders WHERE id = ${created.folder.id}`)[0];
    assert.equal(folderRow.storage_id, 'src-b', '新目录应记住自己属于源 B');

    const uploadB = await app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptId(created.folder.id))}&conflictMode=rename`,
        {
            method: 'POST',
            body: (() => {
                const f = new FormData();
                f.append('files', new File(['in B'], 'b.txt', { type: 'text/plain' }), 'b.txt');
                return f;
            })()
        }
    );
    assert.equal(uploadB.status, 200);

    // 两个对象落在各自的后端上
    assert.equal([...davA.objects.keys()].length, 1);
    assert.equal([...davB.objects.keys()].length, 1);

    const rows = app.d1.query('SELECT fileName, storage_id, storage_type FROM files ORDER BY id');
    const byName = Object.fromEntries(rows.map(r => [r.fileName, r.storage_id]));
    assert.equal(byName['a.txt'], 'src-a');
    assert.equal(byName['b.txt'], 'src-b');
    // 多源配置没有 storageMode，storage_type 也要记成实际类型（便于排查与回退）
    for (const row of rows) assert.equal(row.storage_type, 'webdav', `${row.fileName} 应记录实际存储类型`);

    // 两个文件都能下载回来（跨源读取）
    for (const [name, expected] of [['a.txt', 'in A'], ['b.txt', 'in B']]) {
        const id = app.d1.query(`SELECT message_id FROM files WHERE fileName = '${name}'`)[0].message_id;
        const res = await app.request(`/download/proxy/${encodeURIComponent(id)}`);
        assert.equal(res.status, 200, `${name} 应能下载`);
        assert.equal(await res.text(), expected);
    }
});

test('挂载点：目录映射到另一个源的路径，必须是空目录', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    const app = await makeApp(t, davA, davB);
    const rootId = app.accounts.tester.rootId;

    const target = (await mkFolder(app, '从-B-挂载', rootId)).folder.id;

    // 挂载前先往里面放个文件：挂载应被拒绝（否则内容会被遮住）
    const occupied = await app.request(`/upload?folderId=${encodeURIComponent(app.encryptId(target))}&conflictMode=rename`, {
        method: 'POST',
        body: (() => { const f = new FormData(); f.append('files', new File(['x'], 'x.txt', { type: 'text/plain' }), 'x.txt'); return f; })()
    });
    assert.equal(occupied.status, 200);

    const rejected = await (await app.request('/api/admin/mount', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: target, sourceId: 'src-b', path: '/' })
    })).json();
    assert.equal(rejected.success, false);
    assert.match(rejected.message, /空目录/);

    // 换个空目录再挂
    const empty = (await mkFolder(app, '空目录', rootId)).folder.id;
    const ok = await (await app.request('/api/admin/mount', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: empty, sourceId: 'src-b', path: '/' })
    })).json();
    assert.equal(ok.success, true, JSON.stringify(ok));

    const row = app.d1.query(`SELECT mount_source_id, mount_path FROM folders WHERE id = ${empty}`)[0];
    assert.equal(row.mount_source_id, 'src-b');
    assert.equal(row.mount_path, '/');

    // 目录列表里能看到这是挂载点
    const listing = await (await app.request('/api/folder/' + app.encryptId(rootId))).json();
    const mountItem = listing.contents.folders.find(f => f.id === empty);
    assert.equal(mountItem.mount_source_id, 'src-b');

    // 传文件到挂载点，应落到 B 上
    const up = await app.request(`/upload?folderId=${encodeURIComponent(app.encryptId(empty))}&conflictMode=rename`, {
        method: 'POST',
        body: (() => { const f = new FormData(); f.append('files', new File(['mounted'], 'm.txt', { type: 'text/plain' }), 'm.txt'); return f; })()
    });
    assert.equal(up.status, 200);
    assert.equal([...davB.objects.keys()].length, 1, '挂载点里的上传应写到源 B');

    // 解除挂载
    const unmount = await (await app.request('/api/admin/mount', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: empty, unmount: true })
    })).json();
    assert.equal(unmount.unmounted, true);
    assert.equal(app.d1.query(`SELECT mount_source_id FROM folders WHERE id = ${empty}`)[0].mount_source_id, null);
});

test('高级挂载目录列表：只返回当前用户的空目录和已有挂载点，并显示路径', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    t.after(() => { davA.server.close(); davB.server.close(); });

    const app = await createTestApp({
        config: twoStorageConfig(davA, davB),
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'other', password: 'password123', isAdmin: false, session: 'other-token' }
        ]
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    const parent = (await mkFolder(app, '父目录', rootId)).folder;
    const empty = (await mkFolder(app, '空目录', parent.id)).folder;
    const occupied = (await mkFolder(app, '非空目录', rootId)).folder;
    const child = (await mkFolder(app, '子目录', occupied.id)).folder;
    const mounted = (await mkFolder(app, '已挂载目录', rootId)).folder;
    const mountResponse = await app.json('/api/admin/mount', {
        folderId: mounted.id,
        sourceId: 'src-b',
        path: '/'
    });
    assert.equal(mountResponse.status, 200);

    const deleted = (await mkFolder(app, '已删除目录', rootId)).folder;
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), deleted.id]);

    const other = app.accounts.other;
    await app.db.run(
        'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
        ['其他用户目录', other.rootId, other.id]
    );

    const response = await app.request('/api/admin/mount-folders');
    assert.equal(response.status, 200);
    const { folders } = await response.json();
    assert.deepEqual(folders.map(folder => ({
        id: folder.id,
        path: folder.path,
        mountable: folder.mountable,
        mounted: folder.mounted
    })), [
        { id: mounted.id, path: '/已挂载目录', mountable: false, mounted: true },
        { id: empty.id, path: '/父目录/空目录', mountable: true, mounted: false },
        { id: child.id, path: '/非空目录/子目录', mountable: true, mounted: false }
    ].sort((a, b) => a.path.localeCompare(b.path)));
});

test('存储源 CRUD：新增、校验、默认源、占用保护、删除', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    t.after(() => { davA.server.close(); davB.server.close(); });

    const app = await createTestApp({ config: { storages: [], defaultStorageId: '' } });
    t.after(() => app.d1.close());

    // 新增源（配置不完整应被拒）
    const bad = await (await app.request('/api/admin/storages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'webdav', name: 'B', config: {} })
    })).json();
    assert.equal(bad.success, false);
    assert.match(bad.message, /校验失败/);

    const created = await (await app.request('/api/admin/storages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'webdav', name: '源 B', config: { endpoint: davB.endpoint } })
    })).json();
    assert.equal(created.success, true, JSON.stringify(created));
    const idB = created.id;

    // 列表里能看到
    const list = await (await app.request('/api/admin/storages')).json();
    assert.equal(list.storages.length, 1);
    assert.equal(list.storages[0].id, idB);
    assert.equal(list.defaultStorageId, idB, '第一个源自动成为默认源');
    assert.deepEqual(list.types, STORAGE_MODES);

    // 改名
    const renamed = await (await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: idB, name: '改过名' })
    })).json();
    assert.equal(renamed.success, true);
    assert.equal(renamed.storages.find(s => s.id === idB).name, '改过名');

    // 有文件占用时，API 先返回明确检查结果；只有管理员再次强制确认才继续。
    await app.upload([{ name: 'occupied.txt', content: 'x' }]);
    const uploaded = app.d1.query(`SELECT file_id FROM files WHERE fileName = 'occupied.txt'`)[0];
    const remoteKey = `/${uploaded.file_id}`;
    const busyDel = await (await app.request(`/api/admin/storages/${idB}`, { method: 'DELETE' })).json();
    assert.equal(busyDel.success, false);
    assert.equal(busyDel.requiresForce, true);
    assert.equal(busyDel.contents.files, 1);
    assert.match(busyDel.message, /强制删除/);

    const busyDisable = await (await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: idB, enabled: false })
    })).json();
    assert.equal(busyDisable.success, false);
    assert.equal(busyDisable.requiresForce, true);
    assert.match(busyDisable.message, /重新启用后可恢复/);

    const forceDisable = await app.json('/api/admin/storages/update', { id: idB, enabled: false, force: true });
    assert.equal(forceDisable.status, 200);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE fileName = 'occupied.txt'`)[0].n, 1,
        '强制停用只改源配置，不删文件索引');
    assert.equal(davB.objects.get(remoteKey).toString(), 'x');
    const reenabled = await app.json('/api/admin/storages/update', { id: idB, enabled: true });
    assert.equal(reenabled.status, 200);

    // 强制删除清理本地记录但保留远端实时文件。
    const deleted = await (await app.request(`/api/admin/storages/${idB}?force=true`, { method: 'DELETE' })).json();
    assert.equal(deleted.success, true, JSON.stringify(deleted));
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE fileName = 'occupied.txt'`)[0].n, 0);
    assert.equal(davB.objects.get(remoteKey).toString(), 'x');
    assert.equal((await (await app.request('/api/admin/storages')).json()).storages.length, 0);
});

test('停用默认源后切换到启用源，且停用源不能再设为默认', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    t.after(() => { davA.server.close(); davB.server.close(); });
    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-a', type: 'webdav', name: '默认 A', enabled: true, config: { endpoint: davA.endpoint } },
            { id: 'src-b', type: 'webdav', name: '备用 B', enabled: true, config: { endpoint: davB.endpoint } }
        ],
        defaultStorageId: 'src-a'
    } });
    t.after(() => app.d1.close());

    const disabled = await app.json('/api/admin/storages/update', { id: 'src-a', enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal((await app.kv.get('config', { type: 'json' })).defaultStorageId, 'src-b');

    const setDisabledDefault = await app.json('/api/admin/storages/update', { setDefault: 'src-a' });
    assert.equal(setDisabledDefault.status, 409);
    assert.match((await setDisabledDefault.json()).message, /停用的存储源不能设为默认/);

    const upload = await app.upload([{ name: 'root-after-disable.txt', content: 'still available' }]);
    assert.equal(upload.status, 200);
    assert.equal((await upload.json()).success, true);
    assert.equal(davA.objects.size, 0);
    assert.equal(davB.objects.size, 1, '根目录应改用剩余启用的默认源');
    assert.equal(app.d1.query(`SELECT storage_id FROM files WHERE fileName = 'root-after-disable.txt'`)[0].storage_id, 'src-b');
});

test('删除自动识别的旧版存储源后不会重新出现', async (t) => {
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://legacy.example' } }
    });
    t.after(() => app.d1.close());

    const before = await (await app.request('/api/admin/storages')).json();
    assert.equal(before.storages.length, 1);
    assert.equal(before.storages[0].id, 'webdav');
    assert.equal(before.storages[0].legacy, true);

    const deleted = await app.request('/api/admin/storages/webdav', { method: 'DELETE' });
    assert.equal(deleted.status, 200, JSON.stringify(await deleted.json()));

    const after = await (await app.request('/api/admin/storages')).json();
    assert.deepEqual(after.storages, [], '清空旧配置后列表不应再次自动合成 WebDAV 源');
    const savedConfig = await app.kv.get('config', { type: 'json' });
    assert.equal(savedConfig.storageMode, '');
    assert.deepEqual(savedConfig.webdav, {});
});

test('删除旧版存储源时保护 storage_id 为空的历史文件', async (t) => {
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://legacy.example' } }
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, folder_id, user_id, storage_type, storage_id, is_deleted)
         VALUES (?, ?, ?, ?, ?, 'webdav', NULL, 0)`,
        ['legacy-msg', 'legacy.txt', 'legacy-object', rootId, userId]
    );

    const deleted = await app.request('/api/admin/storages/webdav', { method: 'DELETE' });
    assert.equal(deleted.status, 409);
    assert.match((await deleted.json()).message, /1 个文件/);
    assert.equal((await (await app.request('/api/admin/storages')).json()).storages.length, 1);
});

test('从旧单源添加同类型源时保留旧文件归属，删除新源不清理旧文件', async (t) => {
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: 'https://legacy.example' } }
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, folder_id, user_id, storage_type, storage_id, is_deleted)
         VALUES (?, ?, ?, ?, ?, 'webdav', NULL, 0)`,
        ['legacy-multi-msg', 'legacy-multi.txt', 'legacy-multi-object', rootId, userId]
    );

    const addedResponse = await app.json('/api/admin/storages', {
        type: 'webdav',
        name: '新 WebDAV',
        config: { endpoint: 'https://new.example' }
    });
    assert.equal(addedResponse.status, 200, await addedResponse.clone().text());
    const added = await addedResponse.json();
    const config = await app.kv.get('config', { type: 'json' });
    assert.equal(config.defaultStorageId, 'webdav', '新增同类型源不能改掉旧版单源的默认归属');

    const newSourceFolder = (await mkFolder(app, 'New source folder', rootId, added.id)).folder;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, folder_id, user_id, storage_type, storage_id, is_deleted)
         VALUES (?, ?, ?, ?, ?, 'webdav', NULL, 0)`,
        ['legacy-row-in-new-folder', 'legacy-row.txt', 'legacy-row-object', newSourceFolder.id, userId]
    );

    const beforeDelete = await (await app.request('/api/admin/storages')).json();
    assert.equal(beforeDelete.storages.find(source => source.id === 'webdav').contents.files, 2);
    assert.equal(beforeDelete.storages.find(source => source.id === added.id).contents.files, 0,
        'storage_id 为空且 storage_type 为 WebDAV 的文件应归属旧版默认源，即使位于新源目录');

    const deleted = await app.request(`/api/admin/storages/${added.id}?force=true`, { method: 'DELETE' });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['legacy-multi-msg'])[0].n, 1,
        '强制删除新源不能删除仍归属旧源的历史记录');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['legacy-row-in-new-folder'])[0].n, 1,
        '不能仅因父目录属于新源，就误删仍由旧版存储类型路由的历史文件');
    const retainedFolder = app.d1.query('SELECT storage_id FROM folders WHERE id = ?', [newSourceFolder.id])[0];
    assert.ok(retainedFolder, '含有其他源历史文件的目录必须保留');
    assert.equal(retainedFolder.storage_id, null, '源删除后保留目录应解除已删除源的归属');
    assert.equal((await app.kv.get('config', { type: 'json' })).defaultStorageId, 'webdav');
});

test('存储源接口需要存储源管理权，管理员可单独授权普通用户管理', async (t) => {
    const app = await createTestApp({
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'plain', password: 'password123', isAdmin: false, session: 'plain-token', permissions: DEFAULT_USER_PERMISSIONS }
        ]
    });
    t.after(() => app.d1.close());

    assert.equal((await app.request('/api/admin/storages', { headers: { cookie: 'remember_me=plain-token' } })).status, 403,
        '未获存储源管理权的普通用户不能查看配置');
    assert.equal((await app.request('/api/admin/users-with-quota', { headers: { cookie: 'remember_me=plain-token' } })).status, 403,
        '存储源管理权不会授予其他管理员能力');
    assert.equal((await app.anonymous('/api/admin/storages')).status, 401);

    const granted = await app.json('/api/admin/user-permissions', {
        userId: app.accounts.plain.id,
        permissions: { storageManage: true },
        isDisabled: false
    });
    assert.equal(granted.status, 200, await granted.clone().text());
    assert.equal((await app.request('/api/admin/storages', { headers: { cookie: 'remember_me=plain-token' } })).status, 200,
        '获授权后可通过 API 管理全局存储源');
    assert.equal((await app.request('/api/admin/users-with-quota', { headers: { cookie: 'remember_me=plain-token' } })).status, 403,
        '存储管理者仍不能访问用户管理 API');
});

// ---------------------------------------------------------------------------
// 禁止跨存储源移动/复制
// ---------------------------------------------------------------------------
test('禁止跨源移动：文件在源 A、目标目录在源 B 时被拒，且不产生副作用', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    const app = await makeApp(t, davA, davB);
    const rootId = app.accounts.tester.rootId;

    await app.upload([{ name: 'a.txt', content: 'in A' }]);
    const fileId = app.d1.query(`SELECT message_id FROM files WHERE fileName = 'a.txt'`)[0].message_id;

    const ontoB = (await mkFolder(app, 'onto-B', rootId, 'src-b')).folder.id;

    const res = await move(app, { files: [fileId], targetFolderId: app.encryptId(ontoB), conflictMode: 'rename' });
    assert.equal(res.success, false, '跨源移动必须失败');
    assert.match(res.message, /不能跨存储源移动/);
    assert.match(res.message, /源 A/, '错误里要说明源名，方便用户判断');
    assert.match(res.message, /源 B/);

    // 没有副作用：文件还在原目录，对象没被搬动
    assert.equal(app.d1.query(`SELECT folder_id FROM files WHERE message_id = '${fileId}'`)[0].folder_id, rootId);
    assert.equal([...davB.objects.keys()].length, 0);
});

test('同源内移动照常可用', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    const app = await makeApp(t, davA, davB);
    const rootId = app.accounts.tester.rootId;

    await app.upload([{ name: 'same.txt', content: 'x' }]);
    const fileId = app.d1.query(`SELECT message_id FROM files WHERE fileName = 'same.txt'`)[0].message_id;
    const target = (await mkFolder(app, '同一源', rootId)).folder.id;

    const res = await move(app, { files: [fileId], targetFolderId: app.encryptId(target), conflictMode: 'rename' });
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(app.d1.query(`SELECT folder_id FROM files WHERE message_id = '${fileId}'`)[0].folder_id, target);
});

test('禁止跨源移动文件夹：自身归属不同、或子树里混入别的源都会被拒', async (t) => {
    const davA = await startFakeWebDAV();
    const davB = await startFakeWebDAV();
    const app = await makeApp(t, davA, davB);
    const rootId = app.accounts.tester.rootId;

    // ① 文件夹本身属于源 B，目标是根（源 A）
    const onB = (await mkFolder(app, '在B', rootId, 'src-b')).folder.id;
    const crossRes = await move(app, { folders: [onB], targetFolderId: app.encryptId(rootId), conflictMode: 'rename' });
    assert.equal(crossRes.success, false);
    assert.match(crossRes.message, /不能跨存储源移动：文件夹/);

    // ② 文件夹自身在源 A，但子树里嵌了源 B 的子目录 → 整个子树不能移动
    const outer = (await mkFolder(app, '外层', rootId)).folder.id;
    const inner = (await mkFolder(app, '内层在B', rootId, 'src-b')).folder.id;
    app.d1.exec(`UPDATE folders SET parent_id = ${outer} WHERE id = ${inner}`);

    const otherTarget = (await mkFolder(app, '另一个目录', rootId)).folder.id;
    const subtreeRes = await move(app, { folders: [outer], targetFolderId: app.encryptId(otherTarget), conflictMode: 'rename' });
    assert.equal(subtreeRes.success, false);
    assert.match(subtreeRes.message, /包含属于/);

    // 没有移动发生
    assert.equal(app.d1.query(`SELECT parent_id FROM folders WHERE id = ${outer}`)[0].parent_id, rootId);
});

test('单源（老配置）下移动完全不受影响', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    await app.upload([{ name: 'legacy.txt', content: 'x' }]);
    const fileId = app.d1.query(`SELECT message_id FROM files WHERE fileName = 'legacy.txt'`)[0].message_id;
    const target = (await mkFolder(app, '旧配置目录', rootId)).folder.id;

    const res = await move(app, { files: [fileId], targetFolderId: app.encryptId(target), conflictMode: 'rename' });
    assert.equal(res.success, true, JSON.stringify(res));
});

// ---------------------------------------------------------------------------
// 多种类型共存：同一份配置里可以同时有 S3 和 WebDAV 两个源，
// 直传必须写到「目录所属的那个源」而不是默认源。
// ---------------------------------------------------------------------------

test('同时挂载 S3 和 WebDAV：各自的目录分别读写，互不干扰', async (t) => {
    const dav = await startFakeWebDAV();
    const s3 = await startFakeS3();
    t.after(() => { dav.server.close(); s3.server.close(); });

    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-s3', type: 's3', name: '主 S3', enabled: true, config: { endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' } },
            { id: 'src-dav', type: 'webdav', name: '家里 NAS', enabled: true, config: { endpoint: dav.endpoint } }
        ],
        defaultStorageId: 'src-s3'
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    // 两个不同类型的目录
    const onDav = (await mkFolder(app, '在DAV', rootId, 'src-dav')).folder.id;
    const onS3 = (await mkFolder(app, '在S3', rootId, 'src-s3')).folder.id;

    // 小文件（代理上传）分别落到各自的源
    const upTo = (folderId, name, content) => app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptId(folderId))}&conflictMode=rename`,
        { method: 'POST', body: (() => { const f = new FormData(); f.append('files', new File([content], name), name); return f; })() }
    );
    assert.equal((await upTo(onDav, 'dav.txt', 'to dav')).status, 200);
    assert.equal((await upTo(onS3, 's3.txt', 'to s3')).status, 200);
    assert.equal((await upTo(rootId, 'root.txt', 'to default')).status, 200);

    const rows = app.d1.query(`SELECT fileName, storage_id, storage_type FROM files ORDER BY fileName`);
    const byName = Object.fromEntries(rows.map(r => [r.fileName, r]));
    assert.equal(byName['dav.txt'].storage_id, 'src-dav');
    assert.equal(byName['dav.txt'].storage_type, 'webdav');
    assert.equal(byName['s3.txt'].storage_id, 'src-s3');
    assert.equal(byName['s3.txt'].storage_type, 's3');
    assert.equal(byName['root.txt'].storage_id, 'src-s3', '根目录没指定源时用默认源');

    // 对象确实在对应的后端上
    assert.equal(dav.objects.size, 1, 'WebDAV 上应有 1 个对象');
    assert.equal(s3.objects.size, 2, 'S3 上应有 2 个对象（s3.txt + root.txt）');

    // 两个文件都能读回来
    const davId = app.d1.query(`SELECT CAST(message_id AS TEXT) AS id FROM files WHERE fileName = 'dav.txt'`)[0].id;
    const s3Id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS id FROM files WHERE fileName = 's3.txt'`)[0].id;
    assert.equal(await (await app.request(`/download/proxy/${davId}`)).text(), 'to dav');
    assert.equal(await (await app.request(`/download/proxy/${s3Id}`)).text(), 'to s3');

    // 用量按源分开统计
    const list = await (await app.request('/api/admin/storages')).json();
    const usage = Object.fromEntries(list.storages.map(s => [s.id, s.usage]));
    assert.equal(usage['src-dav'].files, 1);
    assert.equal(usage['src-dav'].bytes, 'to dav'.length);
    assert.equal(usage['src-s3'].files, 2);
});

test('默认源初始化失败时仍可上传到明确指定的源目录，根目录返回具体原因', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-bad', type: 's3', name: '配置错误的默认源', enabled: true, config: { endpoint: 'https://s3.example', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' } },
            { id: 'src-dav', type: 'webdav', name: '可用 WebDAV', enabled: true, config: { endpoint: dav.endpoint } }
        ],
        defaultStorageId: 'src-bad'
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    const rootUpload = await app.upload([{ name: 'root.txt', content: 'root' }]);
    assert.equal(rootUpload.status, 503);
    assert.match((await rootUpload.json()).message, /S3 存储模式已启用，但配置不完整/);

    const folder = (await mkFolder(app, 'WebDAV 目录', rootId, 'src-dav')).folder;
    const folderUpload = await app.upload([{ name: 'dav.txt', content: 'ok' }], 'rename', { folderId: folder.id });
    assert.equal(folderUpload.status, 200);
    assert.equal((await folderUpload.json()).success, true);
    assert.equal(dav.objects.size, 1, '显式分配 WebDAV 的目录应独立完成上传');
    assert.equal(app.d1.query(`SELECT storage_id FROM files WHERE fileName = 'dav.txt'`)[0].storage_id, 'src-dav');

    const nested = (await mkFolder(app, '继承目录', folder.id)).folder;
    await app.db.run('UPDATE folders SET storage_id = NULL WHERE id = ?', [nested.id]);
    const nestedUpload = await app.upload([{ name: 'inherited.txt', content: 'nested' }], 'rename', { folderId: nested.id });
    assert.equal(nestedUpload.status, 200);
    assert.equal((await nestedUpload.json()).success, true);
    assert.equal(dav.objects.size, 2, '没有直接 storage_id 的子目录也应继承父目录的源');
    assert.equal(app.d1.query(`SELECT storage_id FROM files WHERE fileName = 'inherited.txt'`)[0].storage_id, 'src-dav');
});

test('默认 WebDAV 上传在其重叠挂载目录中不重复收录', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {
        storages: [{ id: 'src-dav', type: 'webdav', name: '默认 NAS', enabled: true, config: { endpoint: dav.endpoint } }],
        defaultStorageId: 'src-dav'
    } });
    t.after(() => app.d1.close());

    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mountPath = `/${userId}/${rootId}`;
    dav.directories.add(mountPath);
    const mount = await app.db.run(
        'INSERT INTO folders (name, parent_id, user_id, mount_source_id, mount_path, is_deleted) VALUES (?, ?, ?, ?, ?, 0)',
        ['同源挂载', rootId, userId, 'src-dav', mountPath]
    );
    const mountId = mount.meta.last_row_id;

    const uploaded = await app.upload([{ name: 'root-only.txt', content: 'same physical object' }]);
    assert.equal(uploaded.status, 200);
    const originalRow = app.d1.query(`SELECT message_id, folder_id, fileName, file_id FROM files WHERE fileName = 'root-only.txt'`)[0];
    assert.ok(originalRow);
    assert.equal(originalRow.folder_id, rootId);

    const mountedView = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(mountId))}`);
    assert.equal(mountedView.status, 200);
    const mountedContents = (await mountedView.json()).contents;
    assert.equal(mountedContents.files.length, 0, '挂载视图不应再把根目录同一物理对象作为另一条目显示');

    const rows = app.d1.query('SELECT message_id, folder_id, fileName, file_id FROM files');
    assert.equal(rows.length, 1, '同一 WebDAV 对象只保留一个本地记录');
    assert.equal(rows[0].message_id, originalRow.message_id);
    assert.equal(rows[0].folder_id, rootId, '同步挂载目录不能把原始根目录记录移走');
    assert.equal(rows[0].fileName, 'root-only.txt');
});

test('直传跟随目录所属的源，而不是默认源', async (t) => {
    const s3 = await startFakeS3();
    const dav = await startFakeWebDAV();
    t.after(() => { s3.server.close(); dav.server.close(); });

    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-s3', type: 's3', name: '主 S3', enabled: true, config: { endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' } },
            { id: 'src-dav', type: 'webdav', name: 'NAS', enabled: true, config: { endpoint: dav.endpoint } }
        ],
        defaultStorageId: 'src-dav'   // 默认源是 WebDAV
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    // 目录属于 S3，但默认源是 WebDAV
    const onS3 = (await mkFolder(app, '在S3', rootId, 'src-s3')).folder.id;
    const presign = await app.json('/api/upload/presign', {
        folderId: app.encryptId(onS3),
        fileName: 'big.bin',
        size: 11,
        contentType: 'application/octet-stream'
    });
    assert.equal(presign.status, 200, JSON.stringify(await presign.clone().json().catch(() => ({}))));
    const ticket = await presign.json();
    assert.equal(ticket.supported, true);

    // 浏览器直传，然后完成登记
    assert.equal((await fetch(ticket.url, { method: 'PUT', body: 'hello world' })).status, 200);
    assert.ok(s3.objects.has(ticket.key), '对象必须落在目录所属的 S3 源，而不是默认的 WebDAV 源');
    assert.equal(dav.objects.size, 0, '默认源上不应出现对象');

    const complete = await app.json('/api/upload/complete', {
        folderId: app.encryptId(onS3),
        key: ticket.key,
        ticket: ticket.ticket,
        name: ticket.name,
        contentType: 'application/octet-stream'
    });
    assert.equal(complete.status, 200);

    // 记录必须指向真正的源，否则换默认源后就再也读不到了
    const row = app.d1.query(`SELECT storage_id, storage_type FROM files WHERE fileName = 'big.bin'`)[0];
    assert.equal(row.storage_id, 'src-s3');
    assert.equal(row.storage_type, 's3');

    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS id FROM files WHERE fileName = 'big.bin'`)[0].id;
    assert.equal(await (await app.request(`/download/proxy/${id}`)).text(), 'hello world');
});

test('目录所在源不支持直传时明确告知，让前端回退到代理上传', async (t) => {
    const s3 = await startFakeS3();
    const dav = await startFakeWebDAV();
    t.after(() => { s3.server.close(); dav.server.close(); });

    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-s3', type: 's3', name: '主 S3', enabled: true, config: { endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' } },
            { id: 'src-dav', type: 'webdav', name: 'NAS', enabled: true, config: { endpoint: dav.endpoint } }
        ],
        defaultStorageId: 'src-s3'   // 默认源是 S3，但目录属于 WebDAV
    } });
    t.after(() => app.d1.close());

    const onDav = (await mkFolder(app, '在DAV', app.accounts.tester.rootId, 'src-dav')).folder.id;
    const res = await app.json('/api/upload/presign', {
        folderId: app.encryptId(onDav),
        fileName: 'big.bin',
        size: 11
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.supported, false, '必须明确标记不支持直传，前端才会回退');
    assert.match(body.message, /不支持直传/);
    assert.equal(s3.objects.size, 0, '不能把对象悄悄写到默认源');
});

test('存储源连接测试：按类型测试尚未保存的配置，也支持测试已保存的源', async (t) => {
    const s3 = await startFakeS3();
    const dav = await startFakeWebDAV();
    t.after(() => { s3.server.close(); dav.server.close(); });

    const app = await createTestApp({ config: {
        storages: [
            { id: 'src-s3', type: 's3', name: '主 S3', enabled: true, config: { endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' } },
            { id: 'src-dav', type: 'webdav', name: 'NAS', enabled: true, config: { endpoint: dav.endpoint } }
        ],
        defaultStorageId: 'src-s3'
    } });
    t.after(() => app.d1.close());

    // 测已保存的源
    const byId = await app.json('/api/admin/storage-test', { id: 'src-dav' });
    assert.equal(byId.status, 200);
    assert.match((await byId.json()).message, /WebDAV/);

    // 测表单里还没保存的内容
    const byType = await app.json('/api/admin/storage-test', {
        type: 'webdav',
        config: { endpoint: dav.endpoint }
    });
    assert.equal(byType.status, 200);

    // 同一个后台里，另一个类型也能测（这正是「同时挂多种类型」的关键）
    const s3Test = await app.json('/api/admin/storage-test', {
        type: 's3',
        config: { endpoint: s3.endpoint, bucketName: 'bucket', region: 'auto', accessKeyId: 'AK', secretAccessKey: 'SK' }
    });
    assert.equal(s3Test.status, 200);

    // 填错地址要报错，而不是假装成功
    const bad = await app.json('/api/admin/storage-test', { type: 'webdav', config: { endpoint: 'http://127.0.0.1:1/' } });
    assert.equal(bad.status, 400);
});

// ---------------------------------------------------------------------------
// 添加存储源时直接填「挂载目录名称」：自动建目录并挂到该源，替代手动填目录 ID。
// ---------------------------------------------------------------------------

test('添加存储源时填挂载目录名称：自动建目录并挂上', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/photos');
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'bob', password: 'password123', isAdmin: false, session: 'bob-token' }
        ]
    });
    t.after(() => app.d1.close());

    const created = await app.json('/api/admin/storages', {
        type: 'webdav',
        name: '家里 NAS',
        config: { endpoint: dav.endpoint },
        mountFolder: '家里 NAS',
        mountPath: '/photos'
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.equal(body.success, true);
    assert.ok(body.mountFolder, '应返回自动创建的目录');
    assert.equal(body.mountFolder.name, '家里 NAS');
    assert.equal(body.mountFolder.path, '/photos');

    // 目录确实建在管理员根目录下，并且是个挂载点
    const rootId = app.accounts.tester.rootId;
    const row = app.d1.query(
        `SELECT id, name, parent_id, mount_source_id, mount_path, mount_auto_created FROM folders WHERE id = ?`,
        [body.mountFolder.id]
    )[0];
    assert.equal(row.parent_id, rootId);
    assert.equal(row.mount_source_id, body.id);
    assert.equal(row.mount_path, '/photos');
    assert.equal(row.mount_auto_created, 1);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [row.id])[0].n, 2,
        'owner 与其他用户各有一个全局别名，但它们不是额外配置挂载');

    const secondMountFolder = await mkFolder(app, '第二个挂载点', rootId);
    const duplicate = await app.json('/api/admin/mount', {
        folderId: secondMountFolder.folder.id,
        sourceId: body.id,
        path: '/photos'
    });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).code, 'SOURCE_ALREADY_MOUNTED');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM folders WHERE mount_source_id = ?', [body.id])[0].n, 2,
        '数据库中仍是一个配置根和一个用户别名，没有新增第二个挂载根');
    const listed = await (await app.request('/api/admin/storages')).json();
    assert.equal(listed.storages.find(source => source.id === body.id).mounts.length, 1,
        '存储源列表只计配置根，不把别名当作重复挂载');

    // 往这个目录上传 → 写到这个源，记录也认这个源
    const res = await app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptId(row.id))}&conflictMode=rename`,
        { method: 'POST', body: (() => { const f = new FormData(); f.append('files', new File(['hello'], 'a.txt'), 'a.txt'); return f; })() }
    );
    assert.equal(res.status, 200);
    const fileRow = app.d1.query(`SELECT storage_id, storage_type FROM files WHERE fileName = 'a.txt'`)[0];
    assert.equal(fileRow.storage_id, body.id);
    assert.equal(dav.objects.size, 1);

    // 源列表里能看到它挂在哪个目录下
    const list = await (await app.request('/api/admin/storages')).json();
    const source = list.storages.find(s => s.id === body.id);
    assert.equal(source.mounts.length, 1);
    assert.equal(source.mounts[0].name, '家里 NAS');
    assert.equal(source.mounts[0].autoCreated, true);
});

test('检测到历史重复配置挂载时明确提示；管理员可跨拥有者逐个解除', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: {},
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'peer-admin', password: 'password123', isAdmin: true, session: 'peer-admin-token' }
        ]
    });
    t.after(() => app.d1.close());
    const created = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: '旧源', config: { endpoint: dav.endpoint }
    })).json();

    const first = await mkFolder(app, '旧挂载一', app.accounts.tester.rootId);
    const secondResult = await app.db.run(
        'INSERT INTO folders (name, parent_id, user_id, is_deleted) VALUES (?, ?, ?, 0)',
        ['旧挂载二', app.accounts['peer-admin'].rootId, app.accounts['peer-admin'].id]
    );
    const second = { id: secondResult.meta.last_row_id, name: '旧挂载二' };
    for (const folder of [first.folder, second]) {
        await app.db.run(
            'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ?',
            [created.id, '/', folder.id]
        );
    }
    const { ensureGlobalMountAliasesForAllUsers } = await import('../src/data.js');
    await ensureGlobalMountAliasesForAllUsers(app.db);
    const aliasesBefore = app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id IN (?, ?)', [first.folder.id, second.id])[0].n;
    assert.equal(aliasesBefore, 4, '两个拥有者都应保留自己的根和另一个用户的别名');

    const target = await mkFolder(app, '新挂载', app.accounts.tester.rootId);
    const rejected = await app.json('/api/admin/mount', {
        folderId: target.folder.id, sourceId: created.id, path: '/'
    });
    assert.equal(rejected.status, 409);
    const body = await rejected.json();
    assert.equal(body.code, 'DUPLICATE_SOURCE_MOUNTS');
    assert.equal(body.mounts.length, 2);
    assert.match(body.message, /旧数据重复挂载/);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id IN (?, ?)', [first.folder.id, second.id])[0].n, aliasesBefore,
        '冲突检查不能静默删除任何用户别名');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM folders WHERE mount_source_id = ?', [created.id])[0].n, 4,
        '历史根与其他管理员的别名都保留给管理员逐个处理');

    const list = await (await app.request('/api/admin/storages')).json();
    assert.equal(list.storages.find(source => source.id === created.id).mounts.length, 2,
        '管理界面收到真实的重复配置根数量');

    const unmountedOtherOwner = await app.json('/api/admin/mount', { folderId: second.id, unmount: true });
    assert.equal(unmountedOtherOwner.status, 200, '管理员可解除其他管理员拥有的重复配置根');
    assert.equal(app.d1.query('SELECT mount_source_id FROM folders WHERE id = ?', [second.id])[0].mount_source_id, null);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [second.id])[0].n, 0);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [first.folder.id])[0].n, 2,
        '解除一个重复根不能清理另一个根及其用户别名');
    assert.equal((await (await app.request('/api/admin/storages')).json()).storages
        .find(source => source.id === created.id).mounts.length, 1);

    const unmountedSecond = await app.json('/api/admin/mount', { folderId: first.folder.id, unmount: true });
    assert.equal(unmountedSecond.status, 200);
    assert.equal((await (await app.request('/api/admin/storages')).json()).storages
        .find(source => source.id === created.id).mounts.length, 0);
});

test('挂载预检期间持有源租约，竞争挂载和删除均被拒绝', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {
        storages: [{ id: 'src-lock', type: 'webdav', name: '租约源', config: { endpoint: dav.endpoint }, enabled: true }],
        defaultStorageId: 'src-lock'
    } });
    t.after(() => app.d1.close());

    const first = await mkFolder(app, '占用租约的挂载', app.accounts.tester.rootId);
    const second = await mkFolder(app, '竞争挂载', app.accounts.tester.rootId);
    const originalFetch = globalThis.fetch;
    let reachedValidation;
    const validationReached = new Promise(resolve => { reachedValidation = resolve; });
    let releaseValidation;
    const validationGate = new Promise(resolve => { releaseValidation = resolve; });
    let paused = false;
    globalThis.fetch = async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input?.url || '';
        if (!paused && String(init.method || '').toUpperCase() === 'PROPFIND' && url.startsWith(dav.endpoint)) {
            paused = true;
            reachedValidation();
            await validationGate;
        }
        return originalFetch(input, init);
    };

    let firstRequest;
    try {
        firstRequest = app.json('/api/admin/mount', {
            folderId: first.folder.id, sourceId: 'src-lock', path: '/'
        });
        await validationReached;
        const competingMount = await app.json('/api/admin/mount', {
            folderId: second.folder.id, sourceId: 'src-lock', path: '/'
        });
        assert.equal(competingMount.status, 409, '同一存储源的并发配置不能同时获得租约');
        const deleting = await app.request('/api/admin/storages/src-lock', { method: 'DELETE' });
        assert.equal(deleting.status, 409, '删除源不能穿过正在进行的挂载配置');
        releaseValidation();
        const mounted = await firstRequest;
        assert.equal(mounted.status, 200);
    } finally {
        releaseValidation();
        globalThis.fetch = originalFetch;
        await firstRequest?.catch(() => {});
    }
});

test('并发挂载配置持有租约，并在持锁后复核已有根以拒绝第二个配置挂载', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {
        storages: [{ id: 'src-race', type: 'webdav', name: '并发源', config: { endpoint: dav.endpoint }, enabled: true }],
        defaultStorageId: 'src-race'
    } });
    t.after(() => app.d1.close());

    const first = await mkFolder(app, '先完成的挂载', app.accounts.tester.rootId);
    const second = await mkFolder(app, '晚到的挂载', app.accounts.tester.rootId);
    const originalAll = Database.prototype.all;
    let matchingReads = 0;
    let continueStaleRead;
    let staleReadCaptured;
    const staleRead = new Promise(resolve => { staleReadCaptured = resolve; });
    const holdRead = new Promise(resolve => { continueStaleRead = resolve; });
    Database.prototype.all = async function (sql, params) {
        const result = await originalAll.call(this, sql, params);
        if (sql.includes('FROM folders f') && sql.includes('WHERE f.mount_source_id = ?')
            && String(params?.[0]) === 'src-race') {
            matchingReads++;
            // The late request has already read zero roots inside reserveStorageMountRoot.
            // Let the first request commit before allowing that stale snapshot to continue.
            if (matchingReads === 2) {
                staleReadCaptured();
                await holdRead;
            }
        }
        return result;
    };

    let lateRequest;
    try {
        lateRequest = app.json('/api/admin/mount', {
            folderId: second.folder.id, sourceId: 'src-race', path: '/'
        });
        await staleRead;
        const early = await app.json('/api/admin/mount', {
            folderId: first.folder.id, sourceId: 'src-race', path: '/'
        });
        assert.equal(early.status, 200, '先取得租约的配置应能提交');
        continueStaleRead();
        const late = await lateRequest;
        assert.equal(late.status, 409, '即使早先读到空列表，持锁后的复核也要拒绝第二个根');
        assert.match((await late.json()).message, /每个源只能配置一个挂载目录/);
        const roots = app.d1.query(
            `SELECT f.id FROM folders f
             WHERE f.mount_source_id = ? AND NOT EXISTS (
                 SELECT 1 FROM mount_aliases ma WHERE ma.alias_folder_id = f.id
                   AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
             )`,
            ['src-race']
        );
        assert.deepEqual(roots.map(root => Number(root.id)), [first.folder.id]);
        assert.equal(app.d1.query('SELECT mount_source_id FROM folders WHERE id = ?', [second.folder.id])[0].mount_source_id, null);
    } finally {
        continueStaleRead();
        Database.prototype.all = originalAll;
        await lateRequest?.catch(() => {});
    }
});

test('挂载目录重名时自动加后缀，不影响添加', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const first = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: 'A', config: { endpoint: dav.endpoint }, mountFolder: '网盘'
    })).json();
    const second = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: 'B', config: { endpoint: dav.endpoint }, mountFolder: '网盘'
    })).json();

    assert.equal(first.mountFolder.name, '网盘');
    assert.notEqual(second.mountFolder.name, '网盘', '重名时应加后缀');
    assert.match(second.mountFolder.name, /^网盘-/);

    // 两个目录都能正常存在
    const rows = app.d1.query(`SELECT name FROM folders WHERE mount_source_id IS NOT NULL ORDER BY id`);
    assert.equal(rows.length, 2);
});

test('不填挂载目录时不会建目录，只作为默认源', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const res = await app.json('/api/admin/storages', {
        type: 'webdav', name: '只做默认', config: { endpoint: dav.endpoint }
    });
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.mountFolder, undefined);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM folders WHERE mount_source_id IS NOT NULL`)[0].n, 0);

    // 根目录上传走默认源
    const up = await app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptedRootId)}&conflictMode=rename`,
        { method: 'POST', body: (() => { const f = new FormData(); f.append('files', new File(['x'], 'root.txt'), 'root.txt'); return f; })() }
    );
    assert.equal(up.status, 200);
    assert.equal(app.d1.query(`SELECT storage_id FROM files WHERE fileName = 'root.txt'`)[0].storage_id, body.id);
});

test('删除存储源时解除挂载并清理镜像，但保留远端实时文件', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const created = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: '临时源', config: { endpoint: dav.endpoint }, mountFolder: '临时目录'
    })).json();

    const folderId = created.mountFolder.id;
    await app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptId(folderId))}&conflictMode=rename`,
        { method: 'POST', body: (() => { const f = new FormData(); f.append('files', new File(['y'], 'b.txt'), 'b.txt'); return f; })() }
    );
    assert.equal(dav.objects.get('/b.txt').toString(), 'y');

    const inspect = await app.request(`/api/admin/storages/${created.id}`, { method: 'DELETE' });
    assert.equal(inspect.status, 409);
    assert.equal((await inspect.json()).requiresForce, true);
    const del = await app.request(`/api/admin/storages/${created.id}?force=true`, { method: 'DELETE' });
    assert.equal(del.status, 200, JSON.stringify(await del.clone().json()));
    const body = await del.json();
    assert.deepEqual(body.removedMounts, ['临时目录']);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM folders WHERE id = ?`, [folderId])[0].n, 0,
        '自动挂载目录与别名镜像一并移除');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE storage_id = ?', [created.id])[0].n, 0,
        '本地镜像记录不应继续引用已删除源');
    assert.equal(dav.objects.get('/b.txt').toString(), 'y', '删除源配置不能删除远端实时文件');
});

test('强制删除非挂载源时清理索引、分享与私有版本但保留远端实时文件', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const created = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: '有数据的源', config: { endpoint: dav.endpoint }
    })).json();
    const folder = await mkFolder(app, '独立目录', app.accounts.tester.rootId, created.id);
    assert.equal(folder.success, true);
    const upload = await app.request(
        `/upload?folderId=${encodeURIComponent(app.encryptId(folder.folder.id))}&conflictMode=rename`,
        { method: 'POST', body: (() => { const f = new FormData(); f.append('files', new File(['z'], 'keep.txt', { type: 'text/plain' }), 'keep.txt'); return f; })() }
    );
    assert.equal(upload.status, 200);
    const file = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files WHERE fileName = 'keep.txt'`)[0];
    const share = await app.json('/api/share/create', { itemType: 'file', itemId: file.message_id });
    assert.equal(share.status, 200);
    const shareBody = await share.json();
    const folderShare = await app.json('/api/share/create', { itemType: 'folder', itemId: folder.folder.id });
    assert.equal(folderShare.status, 200);
    const folderShareBody = await folderShare.json();
    const edit = await app.json('/api/file/save', { id: file.message_id, content: 'new version' });
    assert.equal(edit.status, 200);
    const currentFile = app.d1.query('SELECT file_id FROM files WHERE message_id = ?', [file.message_id])[0];
    const liveKey = `/${currentFile.file_id}`;
    const version = app.d1.query(
        'SELECT id, file_id FROM file_versions WHERE message_id = ? AND user_id = ?',
        [file.message_id, app.accounts.tester.id]
    )[0];
    assert.ok(version);
    const privateVersionKey = `/${version.file_id}`;

    const inspect = await app.request(`/api/admin/storages/${created.id}`, { method: 'DELETE' });
    assert.equal(inspect.status, 409);
    const warning = await inspect.json();
    assert.equal(warning.requiresForce, true);
    assert.equal(warning.contents.files, 1);
    assert.equal(warning.contents.folders, 1);

    const res = await app.request(`/api/admin/storages/${created.id}?force=true`, { method: 'DELETE' });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE message_id = ?`, [file.message_id])[0].n, 0,
        '文件本地索引必须删除');
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM folders WHERE id = ?`, [folder.folder.id])[0].n, 0,
        '属于该源的本地目录索引必须删除');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM shares WHERE token IN (?, ?)', [shareBody.token, folderShareBody.token])[0].n, 0,
        '文件与目录分享必须撤销');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 0,
        '私有版本记录必须删除');
    assert.equal(dav.objects.get(liveKey).toString(), 'new version', '远端实时文件保留最新内容');
    assert.equal(dav.objects.has(privateVersionKey), false, '私有版本对象应回收');

    // 同一 WebDAV 端点重新添加为新源后，可重新挂载并逐层扫描导入保留的实时文件。
    const readded = await app.json('/api/admin/storages', {
        type: 'webdav', name: '重新添加源', config: { endpoint: dav.endpoint },
        mountFolder: '重新扫描', mountPath: '/'
    });
    assert.equal(readded.status, 200);
    const newSource = await readded.json();
    const newMountId = newSource.mountFolder.id;
    const rootListing = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(newMountId))}`);
    assert.equal(rootListing.status, 200);
    const userDirectory = (await rootListing.json()).contents.folders.find(item => item.name === String(app.accounts.tester.id));
    assert.ok(userDirectory, '扫描应发现远端用户目录');
    const userListing = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(userDirectory.id))}`);
    assert.equal(userListing.status, 200);
    const sourceDirectory = (await userListing.json()).contents.folders.find(item => item.name === String(folder.folder.id));
    assert.ok(sourceDirectory, '扫描应发现原远端目录路径');
    const sourceListing = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(sourceDirectory.id))}`);
    assert.equal(sourceListing.status, 200);
    const imported = (await sourceListing.json()).contents.files.find(item => item.file_id === currentFile.file_id);
    assert.ok(imported, '重新扫描应把保留的远端文件重新写入本地索引');
    assert.equal(imported.storage_id, newSource.id);
});

// ---------------------------------------------------------------------------
// 挂载路径不能逃出这个源的目录范围。
// `mount_path` 会被拼进 WebDAV / S3 的请求地址，而服务端会先归一化 `..`：
// `/../../etc` 实际请求的是 `/etc`，等于拿到了源授权范围之外的目录。
// ---------------------------------------------------------------------------

test('挂载路径含 .. 时拒绝，且不会留下半成品目录', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const rootId = app.accounts.tester.rootId;
    const before = app.d1.query(
        'SELECT COUNT(*) AS n FROM folders WHERE parent_id = ? AND is_deleted = 0',
        [rootId]
    )[0].n;

    for (const evil of ['/../../etc', '/photos/../../etc', '..', '/%2e%2e/etc']) {
        const res = await app.json('/api/admin/storages', {
            type: 'webdav',
            name: '穿越源',
            config: { endpoint: dav.endpoint },
            mountFolder: '穿越目录',
            mountPath: evil
        });
        assert.equal(res.status, 400, `应拒绝 ${evil}`);
        const body = await res.json();
        assert.match(body.message, /挂载路径不合法/);
    }

    // 没有留下任何可见目录（建目录失败时会回滚）
    const after = app.d1.query(
        'SELECT COUNT(*) AS n FROM folders WHERE parent_id = ? AND is_deleted = 0',
        [rootId]
    )[0].n;
    assert.equal(after, before, '失败时不应留下半成品目录');

    // 源也没有被保存
    const list = await (await app.request('/api/admin/storages')).json();
    assert.equal(list.storages.length, 0, '校验失败时不应保存这个源');
});

test('高级挂载同样拒绝含 .. 的路径', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/photos');
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const created = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: '源', config: { endpoint: dav.endpoint }
    })).json();

    // 建一个空目录用于挂载
    const folder = await (await app.json('/api/folder/create', {
        name: '高级挂载点', parentId: app.encryptId(app.accounts.tester.rootId)
    })).json();
    const folderId = folder.folder?.id || folder.id;

    const bad = await app.json('/api/admin/mount', {
        folderId, sourceId: created.id, path: '/../../../etc'
    });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).message, /挂载路径不合法/);

    // 正常路径仍然可以挂
    const ok = await app.json('/api/admin/mount', {
        folderId, sourceId: created.id, path: '/photos/'
    });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).path, '/photos');
});

// 存储层兜底：历史数据里可能已经存了带 `..` 的 mount_path，
// 拼 URL 时必须消掉，否则 WebDAV 服务端会归一化成源目录之外的路径。
test('存储层兜底：含 .. 的历史路径不会拼进请求地址', async () => {
    const { normalizeMountPath, toSafeStorageKey } = await import('../src/storage/keys.js');

    assert.equal(normalizeMountPath('/photos'), '/photos');
    assert.equal(normalizeMountPath('photos/'), '/photos');
    assert.equal(normalizeMountPath('//a///b//'), '/a/b');
    assert.equal(normalizeMountPath('/'), '/');
    assert.equal(normalizeMountPath(''), '/');
    assert.equal(normalizeMountPath('/a/./b'), '/a/b');
    for (const bad of ['/../etc', '/a/../../b', '..', '/%2e%2e/etc', '/a\\..\\b']) {
        assert.equal(normalizeMountPath(bad), null, `应拒绝 ${bad}`);
    }

    // 脏数据回落到源根，而不是把 `..` 传下去
    assert.equal(toSafeStorageKey('/photos/a'), 'photos/a');
    assert.equal(toSafeStorageKey('/../../../etc'), '');
    assert.equal(toSafeStorageKey(null), '');
    assert.equal(toSafeStorageKey('/'), '');
});

test('删除源时：手动挂载的目录保留下来，只解除挂载（不会卡住删不掉）', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/backup');
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const created = await (await app.json('/api/admin/storages', {
        type: 'webdav', name: '待删源', config: { endpoint: dav.endpoint }
    })).json();

    // 用户自己建的目录 + 手动挂载
    const folder = await (await app.json('/api/folder/create', {
        name: '我的目录', parentId: app.encryptId(app.accounts.tester.rootId)
    })).json();
    const folderId = folder.folder?.id || folder.id;
    const mounted = await app.json('/api/admin/mount', {
        folderId, sourceId: created.id, path: '/backup'
    });
    assert.equal(mounted.status, 200);

    // 空挂载目录也会在操作前提示；管理员确认 force 后可正常删除源配置。
    const inspect = await app.request(`/api/admin/storages/${created.id}`, { method: 'DELETE' });
    assert.equal(inspect.status, 409);
    assert.equal((await inspect.json()).requiresForce, true);
    const res = await app.request(`/api/admin/storages/${created.id}?force=true`, { method: 'DELETE' });
    assert.equal(res.status, 200, '只剩手动挂载点时确认后也必须能删源');
    const body = await res.json();
    assert.deepEqual(body.unmountedMounts, ['我的目录']);

    // 目录还在，只是不再是挂载点了
    const row = app.d1.query(
        'SELECT name, mount_source_id, mount_path FROM folders WHERE id = ?',
        [folderId]
    )[0];
    assert.equal(row.name, '我的目录');
    assert.equal(row.mount_source_id, null);
    assert.equal(row.mount_path, null);
});
