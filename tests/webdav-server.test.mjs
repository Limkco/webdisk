import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

// 第二梯队 ②：把网盘暴露为 WebDAV 服务端（PROPFIND / GET / PUT / DELETE / MKCOL / MOVE / COPY）

const AUTH = { Authorization: 'Basic ' + Buffer.from('tester:password123').toString('base64') };

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());
    return { app, webdav };
}

const dav = (app, path, init = {}) => app.request(path, { ...init, headers: { ...AUTH, ...(init.headers || {}) } });

test('认证：未提供或错误的 Basic 凭据返回 401 + WWW-Authenticate', async (t) => {
    const { app } = await setup(t);

    const options = await app.anonymous('/dav/', { method: 'OPTIONS' });
    assert.equal(options.status, 200);
    assert.equal(options.headers.get('dav'), '1, 2');
    assert.match(options.headers.get('allow') || '', /PROPFIND/);

    const unsupported = await app.anonymous('/dav/', { method: 'LOCK' });
    assert.equal(unsupported.status, 405);
    assert.match(unsupported.headers.get('allow') || '', /PROPFIND/);

    const anonymous = await app.anonymous('/dav/', { method: 'PROPFIND' });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get('www-authenticate') || '', /^Basic/);

    const wrong = await app.anonymous('/dav/', {
        method: 'PROPFIND',
        headers: { Authorization: 'Basic ' + Buffer.from('tester:wrong').toString('base64') }
    });
    assert.equal(wrong.status, 401);
});

test('PUT / GET / PROPFIND / MKCOL / MOVE / COPY / DELETE 全流程', async (t) => {
    const { app, webdav } = await setup(t);

    // 根目录 PROPFIND (Depth: 1)
    const root = await dav(app, '/dav/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(root.status, 207);
    assert.match(root.headers.get('content-type') || '', /xml/);
    const rootXml = await root.text();
    assert.match(rootXml, /<D:multistatus/);
    assert.match(rootXml, /<D:collection\/>/);

    // 新建文件
    const put = await dav(app, '/dav/a.txt', { method: 'PUT', body: 'hello dav', headers: { 'Content-Type': 'text/plain' } });
    assert.equal(put.status, 201);
    assert.equal(webdav.objects.size, 1);
    const row = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id, fileName, size, file_id FROM files`)[0];
    assert.equal(row.fileName, 'a.txt');
    assert.equal(row.size, 9);

    // 读取
    const get = await dav(app, '/dav/a.txt');
    assert.equal(get.status, 200);
    assert.equal(await get.text(), 'hello dav');
    const ranged = await dav(app, '/dav/a.txt', { headers: { Range: 'bytes=0-4' } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), 'hello');

    // 覆盖：204，不产生版本历史（同步盘会频繁覆盖）
    const overwrite = await dav(app, '/dav/a.txt', { method: 'PUT', body: 'updated' });
    assert.equal(overwrite.status, 204);
    await app.settle();
    assert.equal(webdav.objects.size, 1, '覆盖后旧对象直接回收');
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM file_versions`)[0].n, 0);
    assert.equal(app.d1.query(`SELECT size FROM files`)[0].size, 7);

    // 目录
    const mkcol = await dav(app, '/dav/folder', { method: 'MKCOL' });
    assert.equal(mkcol.status, 201);
    const again = await dav(app, '/dav/folder', { method: 'MKCOL' });
    assert.equal(again.status, 405);
    const nested = await dav(app, '/dav/folder/b.txt', { method: 'PUT', body: 'nested' });
    assert.equal(nested.status, 201);
    const missingParent = await dav(app, '/dav/nope/c.txt', { method: 'PUT', body: 'x' });
    assert.equal(missingParent.status, 409);

    // PROPFIND 列出子项
    const listing = await dav(app, '/dav/', { method: 'PROPFIND', headers: { Depth: '1' } });
    const listingXml = await listing.text();
    assert.match(listingXml, /a\.txt/);
    assert.match(listingXml, /folder/);
    assert.match(listingXml, /<D:getcontentlength>7<\/D:getcontentlength>/);

    const folderListing = await dav(app, '/dav/folder/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.match(await folderListing.text(), /b\.txt/);

    // Depth: infinity 不支持
    const infinity = await dav(app, '/dav/', { method: 'PROPFIND', headers: { Depth: 'infinity' } });
    assert.equal(infinity.status, 403);

    // MOVE
    const move = await dav(app, '/dav/a.txt', { method: 'MOVE', headers: { Destination: '/dav/folder/a.txt' } });
    assert.equal(move.status, 201);
    assert.equal((await dav(app, '/dav/a.txt')).status, 404);
    assert.equal(await (await dav(app, '/dav/folder/a.txt')).text(), 'updated');

    // COPY
    const copy = await dav(app, '/dav/folder/b.txt', { method: 'COPY', headers: { Destination: '/dav/c.txt' } });
    assert.equal(copy.status, 201);
    assert.equal(await (await dav(app, '/dav/c.txt')).text(), 'nested');
    assert.equal(await (await dav(app, '/dav/folder/b.txt')).text(), 'nested');
    assert.equal(webdav.objects.size, 3, 'COPY 在存储后端复制出独立对象');

    // 目标已存在且不允许覆盖
    const noOverwrite = await dav(app, '/dav/folder/b.txt', { method: 'COPY', headers: { Destination: '/dav/c.txt', Overwrite: 'F' } });
    assert.equal(noOverwrite.status, 412);

    // DELETE 走回收站
    const del = await dav(app, '/dav/c.txt', { method: 'DELETE' });
    assert.equal(del.status, 204);
    assert.equal(app.d1.query(`SELECT is_deleted FROM files WHERE fileName = 'c.txt'`)[0].is_deleted, 1);
    assert.equal((await dav(app, '/dav/c.txt')).status, 404);

    // 路径穿越被拒绝
    const traversal = await dav(app, '/dav/folder/..%2F..%2Fetc', { method: 'PROPFIND' });
    assert.equal(traversal.status, 400);
});

test('加密目录无法通过 WebDAV 访问；配额超限时 PUT 返回 507', async (t) => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } },
        users: [{ username: 'tester', password: 'password123', session: 'test-token', quota: 10 }]
    });
    t.after(() => app.d1.close());

    await app.db.run(
        'UPDATE users SET permissions = ? WHERE username = ?',
        [JSON.stringify({ viewHidden: true, passwordBypass: false, write: true, rename: true, move: true, copy: true, delete: true, storageRead: true, storageManage: true, share: true }), 'tester']
    );
    await app.json('/api/folder/create', { name: 'secret', parentId: app.encryptedRootId });
    const secretId = app.d1.query(`SELECT id FROM folders WHERE name = 'secret'`)[0].id;
    const lock = await app.json('/api/folder/lock', { folderId: app.encryptId(secretId), password: 'pw' });
    assert.equal(lock.status, 200);

    const locked = await dav(app, '/dav/secret/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(locked.status, 403);
    const lockedPut = await dav(app, '/dav/secret/x.txt', { method: 'PUT', body: 'x' });
    assert.equal(lockedPut.status, 403);

    const parentResult = await app.json('/api/folder/create', { name: 'parent-with-locked-child', parentId: app.encryptedRootId });
    assert.equal(parentResult.status, 200, await parentResult.clone().text());
    const parentId = (await parentResult.json()).folder.id;
    const childResult = await app.json('/api/folder/create', {
        name: 'locked-child', parentId: app.encryptId(parentId)
    });
    assert.equal(childResult.status, 200, await childResult.clone().text());
    const childId = (await childResult.json()).folder.id;
    const targetResult = await app.json('/api/folder/create', { name: 'move-target', parentId: app.encryptedRootId });
    assert.equal(targetResult.status, 200, await targetResult.clone().text());
    const lockChild = await app.json('/api/folder/lock', { folderId: app.encryptId(childId), password: 'pw' });
    assert.equal(lockChild.status, 200);

    const deleteParent = await dav(app, '/dav/parent-with-locked-child/', { method: 'DELETE' });
    assert.equal(deleteParent.status, 403, 'WebDAV DELETE 不能通过父目录间接删除受密码保护的子目录');
    const moveParent = await dav(app, '/dav/parent-with-locked-child/', {
        method: 'MOVE',
        headers: { Destination: '/dav/move-target/parent-with-locked-child/' }
    });
    assert.equal(moveParent.status, 403, 'WebDAV MOVE 不能通过父目录间接移动受密码保护的子目录');

    // 配额 10 字节：写入 11 字节应被拒绝
    const tooBig = await dav(app, '/dav/big.txt', { method: 'PUT', body: '01234567890' });
    assert.equal(tooBig.status, 507);
    const fits = await dav(app, '/dav/ok.txt', { method: 'PUT', body: '0123456789' });
    assert.equal(fits.status, 201);
});
