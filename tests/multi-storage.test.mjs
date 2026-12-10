import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { listStorages, defaultStorageId, resolveStorageIdForFolder, STORAGE_MODES } from '../src/storage/index.js';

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

    // 有文件占用时不允许停用 / 删除
    await app.upload([{ name: 'occupied.txt', content: 'x' }]);
    const busyDel = await (await app.request(`/api/admin/storages/${idB}`, { method: 'DELETE' })).json();
    assert.equal(busyDel.success, false);
    assert.match(busyDel.message, /还有 1 个文件/);

    const busyDisable = await (await app.request('/api/admin/storages/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: idB, enabled: false })
    })).json();
    assert.equal(busyDisable.success, false);

    // 清理后可以删除
    app.d1.exec('DELETE FROM files');
    const deleted = await (await app.request(`/api/admin/storages/${idB}`, { method: 'DELETE' })).json();
    assert.equal(deleted.success, true, JSON.stringify(deleted));
    assert.equal((await (await app.request('/api/admin/storages')).json()).storages.length, 0);
});

test('存储源接口仅管理员可用', async (t) => {
    const app = await createTestApp({
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'plain', password: 'password123', isAdmin: false, session: 'plain-token' }
        ]
    });
    t.after(() => app.d1.close());

    assert.equal((await app.request('/api/admin/storages', { headers: { cookie: 'remember_me=plain-token' } })).status, 403);
    assert.equal((await app.anonymous('/api/admin/storages')).status, 401);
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
