import test from 'node:test';
import assert from 'node:assert/strict';

import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

function configFor(dav) {
    return {
        storages: [{
            id: 'dav-main',
            type: 'webdav',
            name: '测试 WebDAV',
            config: { endpoint: dav.endpoint },
            enabled: true
        }],
        defaultStorageId: 'dav-main'
    };
}

async function makeMountedApp(t, dav, mountPath = '/library') {
    const app = await createTestApp({ config: configFor(dav) });
    t.after(() => app.d1.close());
    t.after(() => dav.server.close());
    const rootId = app.accounts.tester.rootId;
    const created = await postJson(app, '/api/folder/create', {
        name: 'WebDAV',
        parentId: app.encryptId(rootId)
    });
    assert.equal(created.success, true, JSON.stringify(created));
    const mountFolderId = created.folder.id;
    const mounted = await postJson(app, '/api/admin/mount', {
        folderId: mountFolderId,
        sourceId: 'dav-main',
        path: mountPath
    });
    assert.equal(mounted.success, true, JSON.stringify(mounted));
    return { app, rootId, mountFolderId };
}

function postJson(app, path, body, init = {}) {
    return app.json(path, body, init).then((response) => response.json());
}

function folderUrl(app, id) {
    return `/api/folder/${encodeURIComponent(app.encryptId(id))}?syncNow=1`;
}

function apiPath(app, id) {
    return encodeURIComponent(app.encryptId(id));
}

test('WebDAV endpoint path matching respects segment boundaries and decodes hrefs', () => {
    const storage = new WebDAVStorage({ endpoint: 'https://dav.example.test/dav' });
    assert.equal(storage.hrefToKey('/dav/folder/a%20b.txt'), 'folder/a b.txt');
    assert.equal(storage.hrefToKey('/dav2/folder/a.txt'), 'dav2/folder/a.txt');
    assert.equal(storage.hrefToKey('https://dav.example.test/dav/a%26b.txt'), 'a&b.txt');
    const parsed = storage.parsePropfindResponse(
        '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/a&amp;amp;b.txt</D:href>' +
        '<D:propstat><D:prop><D:getcontentlength>1</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>'
    );
    assert.equal(parsed[0].key, 'a&amp;b.txt', 'XML hrefs should be entity-decoded exactly once');
});

test('WebDAV rejects unsafe object keys instead of targeting the source root', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const storage = new WebDAVStorage({ endpoint: dav.endpoint });
    const requestCount = dav.requests.length;

    await assert.rejects(storage.download('../../outside', 1), /对象路径无效/);
    await assert.rejects(storage.remove([{ file_id: '../../outside' }], [], 1), /对象路径无效/);
    assert.equal(dav.requests.length, requestCount, 'unsafe keys must not send a request to the WebDAV root');
});

test('WebDAV internal version and trash paths stay hidden and cannot be mounted', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/.webdisk-versions');
    dav.directories.add('/.webdisk-trash');
    dav.objects.set('/.webdisk-versions/secret', Buffer.from('version data'));
    dav.objects.set('/.webdisk-trash/secret', Buffer.from('trash data'));
    dav.objects.set('/public.txt', Buffer.from('visible'));
    const storage = new WebDAVStorage({ endpoint: dav.endpoint });
    const listing = await storage.listDirectory('/');
    assert.deepEqual(listing.files.map((file) => file.name), ['public.txt']);
    await assert.rejects(storage.listDirectory('/.webdisk-versions'), /保留目录/);

    const app = await createTestApp({ config: configFor(dav) });
    t.after(() => app.d1.close());
    t.after(() => dav.server.close());
    const folder = await postJson(app, '/api/folder/create', {
        name: 'Restricted',
        parentId: app.encryptId(app.accounts.tester.rootId)
    });
    assert.equal(folder.success, true);
    for (const path of ['/.webdisk-versions', '/.webdisk-trash']) {
        const response = await app.json('/api/admin/mount', {
            folderId: folder.folder.id,
            sourceId: 'dav-main',
            path
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /保留目录/);
    }
});

test('WebDAV trash restore remains retryable when its source is temporarily disabled', async (t) => {
    const dav = await startFakeWebDAV();
    const app = await createTestApp({ config: configFor(dav) });
    t.after(() => app.d1.close());
    t.after(() => dav.server.close());

    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const messageId = 'stashed-webdav-file';
    const stashKey = `.webdisk-trash/${userId}/${messageId}/stash-object`;
    dav.objects.set(`/${stashKey}`, Buffer.from('recoverable content'));
    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['dav-main', rootId]);
    await app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, folder_id, user_id, storage_type, storage_id, is_deleted, deleted_at)
         VALUES (?, ?, ?, ?, ?, 'webdav', ?, 1, ?)`,
        [messageId, 'stashed.txt', stashKey, rootId, userId, 'dav-main', Date.now()]
    );

    const disabled = await app.json('/api/admin/storages/update', {
        id: 'dav-main', enabled: false, force: true
    });
    assert.equal(disabled.status, 200, await disabled.clone().text());
    const failedRestore = await app.json('/api/trash/restore', { files: [messageId] });
    assert.equal(failedRestore.status, 400);
    const afterFailure = app.d1.query(
        'SELECT is_deleted, deleted_at, file_id FROM files WHERE message_id = ?', [messageId]
    )[0];
    assert.equal(afterFailure.is_deleted, 1,
        '存储源不可用导致恢复失败时，文件必须仍留在回收站供重试');
    assert.ok(afterFailure.deleted_at);
    assert.equal(afterFailure.file_id, stashKey);

    const enabled = await app.json('/api/admin/storages/update', { id: 'dav-main', enabled: true });
    assert.equal(enabled.status, 200);
    dav.failNext('MOVE', stashKey, 503);
    const moveFailure = await app.json('/api/trash/restore', { files: [messageId] });
    assert.equal(moveFailure.status, 400);
    const afterMoveFailure = app.d1.query(
        'SELECT is_deleted, deleted_at, file_id FROM files WHERE message_id = ?', [messageId]
    )[0];
    assert.equal(afterMoveFailure.is_deleted, 1);
    assert.equal(afterMoveFailure.file_id, stashKey);
    assert.ok(dav.objects.has(`/${stashKey}`), '远端 MOVE 失败时 stash 对象应仍可重试');

    const retry = await app.json('/api/trash/restore', { files: [messageId] });
    assert.equal(retry.status, 200, await retry.clone().text());
    const restored = app.d1.query(
        'SELECT is_deleted, deleted_at, file_id FROM files WHERE message_id = ?', [messageId]
    )[0];
    assert.equal(restored.is_deleted, 0);
    assert.equal(restored.deleted_at, null);
    assert.ok(restored.file_id.startsWith(`${userId}/${rootId}/`));
    assert.equal(dav.objects.has(`/${stashKey}`), false);
    assert.equal(dav.objects.get(`/${restored.file_id}`).toString(), 'recoverable content');
});

test('mounted WebDAV browses existing remote items and keeps CRUD operations live on the remote source', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.directories.add('/library/sub');
    dav.objects.set('/library/read%20me.txt', Buffer.from('remote root file'));
    dav.objects.set('/library/sub/inside.txt', Buffer.from('remote nested file'));

    const { app, mountFolderId } = await makeMountedApp(t, dav);

    const rootListing = await (await app.request(folderUrl(app, mountFolderId))).json();
    assert.equal(rootListing.contents.files.length, 1);
    assert.equal(rootListing.contents.files[0].name, 'read me.txt');
    const sub = rootListing.contents.folders.find((item) => item.name === 'sub');
    assert.ok(sub, 'PROPFIND collection should appear as a local folder entry');
    assert.equal(sub.mount_path, '/library/sub');

    const nestedListing = await (await app.request(folderUrl(app, sub.id))).json();
    assert.deepEqual(nestedListing.contents.files.map((item) => item.name), ['inside.txt']);
    const seededFileId = nestedListing.contents.files[0].message_id;
    const seededDownload = await app.request(`/download/proxy/${encodeURIComponent(seededFileId)}`);
    assert.equal(seededDownload.status, 200);
    assert.equal(await seededDownload.text(), 'remote nested file');

    // Upload to the mount must PUT the visible remote name rather than a generated local key.
    const uploaded = await app.upload([{ name: 'new file.txt', content: 'uploaded remotely' }], 'rename', { folderId: mountFolderId });
    assert.equal(uploaded.status, 200);
    assert.equal(dav.objects.get('/library/new%20file.txt').toString(), 'uploaded remotely');
    const uploadedId = app.d1.query("SELECT message_id FROM files WHERE fileName = 'new file.txt'")[0].message_id;

    // MKCOL for a folder created inside the mount.
    const made = await postJson(app, '/api/folder/create', {
        name: 'made',
        parentId: app.encryptId(mountFolderId)
    });
    assert.equal(made.success, true, JSON.stringify(made));
    assert.ok(dav.directories.has('/library/made'));

    // MOVE is used for file rename, and the database key follows the new remote path.
    const renamed = await postJson(app, '/api/rename', { type: 'file', id: uploadedId, name: 'renamed.txt' });
    assert.equal(renamed.success, true, JSON.stringify(renamed));
    assert.equal(dav.objects.has('/library/new%20file.txt'), false);
    assert.equal(dav.objects.get('/library/renamed.txt').toString(), 'uploaded remotely');
    assert.equal(app.d1.query(`SELECT file_id FROM files WHERE message_id = '${uploadedId}'`)[0].file_id, 'library/renamed.txt');

    const batchUpload = await app.upload([{ name: 'batch file.txt', content: 'batch rename' }], 'rename', { folderId: mountFolderId });
    assert.equal(batchUpload.status, 200);
    const batchFileId = app.d1.query("SELECT message_id FROM files WHERE fileName = 'batch file.txt'")[0].message_id;
    const batchRename = await postJson(app, '/api/rename/batch', {
        items: [{ type: 'file', id: batchFileId, name: 'batch-renamed.txt' }]
    });
    assert.equal(batchRename.success, true, JSON.stringify(batchRename));
    assert.equal(batchRename.results[0].success, true);
    assert.equal(dav.objects.has('/library/batch%20file.txt'), false);
    assert.equal(dav.objects.get('/library/batch-renamed.txt').toString(), 'batch rename');

    // Renaming a remote directory updates every cached path below it.
    const folderRename = await postJson(app, '/api/rename', { type: 'folder', id: sub.id, name: 'renamed-sub' });
    assert.equal(folderRename.success, true, JSON.stringify(folderRename));
    assert.ok(dav.directories.has('/library/renamed-sub'));
    assert.equal(dav.directories.has('/library/sub'), false);
    assert.equal(dav.objects.get('/library/renamed-sub/inside.txt').toString(), 'remote nested file');
    assert.equal(app.d1.query(`SELECT file_id FROM files WHERE message_id = '${seededFileId}'`)[0].file_id, 'library/renamed-sub/inside.txt');

    // Move the renamed file and directory into another mounted directory; both remote and DB paths change.
    const moveFile = await postJson(app, '/api/move', {
        files: [uploadedId],
        targetFolderId: app.encryptId(sub.id),
        conflictMode: 'rename'
    });
    assert.equal(moveFile.success, true, JSON.stringify(moveFile));
    assert.equal(dav.objects.has('/library/renamed.txt'), false);
    assert.equal(dav.objects.get('/library/renamed-sub/renamed.txt').toString(), 'uploaded remotely');

    const moveFolder = await postJson(app, '/api/move', {
        folders: [sub.id],
        targetFolderId: app.encryptId(made.folder.id),
        conflictMode: 'rename'
    });
    assert.equal(moveFolder.success, true, JSON.stringify(moveFolder));
    assert.equal(dav.directories.has('/library/renamed-sub'), false);
    assert.equal(dav.objects.get('/library/made/renamed-sub/inside.txt').toString(), 'remote nested file');
    assert.equal(dav.objects.get('/library/made/renamed-sub/renamed.txt').toString(), 'uploaded remotely');
    assert.equal(app.d1.query(`SELECT file_id FROM files WHERE message_id = '${seededFileId}'`)[0].file_id, 'library/made/renamed-sub/inside.txt');

    // 普通删除只把共享镜像放入回收站；还原回原远端路径后，只有永久删除才执行 WebDAV DELETE。
    const deletesBeforeFileDelete = dav.requests.filter((request) => request.method === 'DELETE').length;
    const fileDelete = await postJson(app, '/api/delete', { files: [uploadedId] });
    assert.equal(fileDelete.success, true, JSON.stringify(fileDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/renamed.txt'), true);
    assert.equal(dav.requests.filter((request) => request.method === 'DELETE').length, deletesBeforeFileDelete);
    assert.equal(app.d1.query(`SELECT is_deleted FROM files WHERE message_id = '${uploadedId}'`)[0].is_deleted, 1);

    const restored = await postJson(app, '/api/trash/restore', { files: [uploadedId], folders: [] });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.equal(dav.objects.get('/library/made/renamed-sub/renamed.txt').toString(), 'uploaded remotely');
    assert.equal(app.d1.query(`SELECT is_deleted FROM files WHERE message_id = '${uploadedId}'`)[0].is_deleted, 0);

    const trashAgain = await postJson(app, '/api/delete', { files: [uploadedId] });
    assert.equal(trashAgain.success, true, JSON.stringify(trashAgain));
    const permanentFileDelete = await postJson(app, '/api/delete', { files: [uploadedId], permanent: true });
    assert.equal(permanentFileDelete.success, true, JSON.stringify(permanentFileDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/renamed.txt'), false);
    assert.ok(dav.requests.filter((request) => request.method === 'DELETE').length > deletesBeforeFileDelete);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE message_id = '${uploadedId}'`)[0].n, 0);

    // 删除共享子目录时先对所有用户软删除，永久删除才递归移除远端目录。
    const folderDelete = await postJson(app, '/api/delete', { folders: [sub.id] });
    assert.equal(folderDelete.success, true, JSON.stringify(folderDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/inside.txt'), true);
    assert.equal(dav.directories.has('/library/made/renamed-sub'), true);
    assert.equal(app.d1.query(`SELECT is_deleted FROM folders WHERE id = '${sub.id}'`)[0].is_deleted, 1);
    const permanentFolderDelete = await postJson(app, '/api/delete', { folders: [sub.id], permanent: true });
    assert.equal(permanentFolderDelete.success, true, JSON.stringify(permanentFolderDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/inside.txt'), false);
    assert.equal(dav.directories.has('/library/made/renamed-sub'), false);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM files WHERE message_id = '${seededFileId}'`)[0].n, 0);
});

test('permanent mounted DELETE failures preserve all mirrors and partial remote deletes can be retried', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/first.txt', Buffer.from('first'));
    dav.objects.set('/library/second.txt', Buffer.from('second'));
    const { app, mountFolderId } = await makeMountedApp(t, dav);

    const listing = await (await app.request(folderUrl(app, mountFolderId))).json();
    const rows = listing.contents.files.filter(file => ['first.txt', 'second.txt'].includes(file.name));
    assert.equal(rows.length, 2);
    const ids = rows.map(file => file.message_id);
    const trashed = await app.json('/api/delete', { files: ids });
    assert.equal(trashed.status, 200, await trashed.clone().text());
    assert.ok(dav.objects.has('/library/first.txt'), '普通删除只隐藏共享镜像');
    assert.ok(dav.objects.has('/library/second.txt'));

    dav.failNext('DELETE', '/library/first.txt', 503);
    const failed = await app.json('/api/delete', { files: ids, permanent: true });
    assert.equal(failed.status, 400);
    assert.equal((await failed.json()).success, false);
    assert.ok(dav.objects.has('/library/first.txt'), '失败的远端对象应仍然存在');
    assert.equal(dav.objects.has('/library/second.txt'), false, '同批已完成的远端删除可能部分成功');
    assert.equal(app.d1.query(
        `SELECT COUNT(*) AS n FROM files WHERE message_id IN ('${ids[0]}', '${ids[1]}')`
    )[0].n, 2, '部分永久删除失败时应保留整批本地镜像，避免丢失重试信息');

    const retried = await app.json('/api/delete', { files: ids, permanent: true });
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.equal(dav.objects.has('/library/first.txt'), false);
    assert.equal(dav.objects.has('/library/second.txt'), false, '已删除对象的 404 应按幂等成功处理');
    assert.equal(app.d1.query(
        `SELECT COUNT(*) AS n FROM files WHERE message_id IN ('${ids[0]}', '${ids[1]}')`
    )[0].n, 0);
});

test('WebDAV collection DELETE 207 partial failures do not clear mounted metadata', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.directories.add('/library/reports');
    dav.objects.set('/library/reports/annual.txt', Buffer.from('annual report'));
    const { app, mountFolderId } = await makeMountedApp(t, dav);

    const listing = await (await app.request(folderUrl(app, mountFolderId))).json();
    const reports = listing.contents.folders.find(folder => folder.name === 'reports');
    assert.ok(reports);
    const contents = await (await app.request(folderUrl(app, reports.id))).json();
    assert.equal(contents.contents.files.length, 1);
    const softDelete = await app.json('/api/delete', { folders: [reports.id] });
    assert.equal(softDelete.status, 200, await softDelete.clone().text());
    assert.ok(dav.objects.has('/library/reports/annual.txt'), '普通删除不得发出远端 collection DELETE');
    assert.equal((await app.db.get('SELECT is_deleted FROM folders WHERE id = ?', [reports.id])).is_deleted, 1);

    dav.failNext('DELETE', '/library/reports', 207,
        '<D:multistatus xmlns:D="DAV:"><D:response><D:href>/library/reports/annual.txt</D:href>' +
        '<D:status>HTTP/1.1 403 Forbidden</D:status></D:response></D:multistatus>');
    const failure = await app.json('/api/delete', { folders: [reports.id], permanent: true });
    assert.equal(failure.status, 400);
    assert.ok(dav.objects.has('/library/reports/annual.txt'));
    assert.ok(await app.db.get('SELECT id FROM folders WHERE id = ?', [reports.id]),
        '207 响应里有失败状态时本地目录镜像必须保留');

    const retried = await app.json('/api/delete', { folders: [reports.id], permanent: true });
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.equal(dav.objects.has('/library/reports/annual.txt'), false);
    assert.equal(await app.db.get('SELECT id FROM folders WHERE id = ?', [reports.id]), null);
});

test('permanent delete preserves non-mounted WebDAV metadata when object deletion fails', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    const { app, rootId } = await makeMountedApp(t, dav);
    const uploaded = await app.upload([{ name: 'ordinary.txt', content: 'ordinary object' }], 'rename', { folderId: rootId });
    assert.equal(uploaded.status, 200);
    const file = app.d1.query("SELECT message_id, file_id FROM files WHERE fileName = 'ordinary.txt'")[0];
    assert.ok(file);
    const key = `/${file.file_id}`;
    assert.ok(dav.objects.has(key));

    const softDelete = await app.json('/api/delete', { files: [file.message_id] });
    assert.equal(softDelete.status, 200);
    dav.failNext('DELETE', key, 503);
    const permanentFailure = await app.json('/api/delete', { files: [file.message_id], permanent: true });
    assert.equal(permanentFailure.status, 400);
    assert.ok(await app.db.get('SELECT id FROM files WHERE message_id = ?', [file.message_id]),
        '存储后端删除失败时永久删除不能清除文件行');
    assert.ok(dav.objects.has(key));

    const permanentRetry = await app.json('/api/delete', { files: [file.message_id], permanent: true });
    assert.equal(permanentRetry.status, 200, await permanentRetry.clone().text());
    assert.equal(dav.objects.has(key), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', [file.message_id])[0].n, 0);
});

test('version history is retained until its WebDAV object is deleted successfully', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/history.txt', Buffer.from('before edit'));
    const { app, mountFolderId } = await makeMountedApp(t, dav);

    const listing = await (await app.request(folderUrl(app, mountFolderId))).json();
    const fileId = listing.contents.files.find(file => file.name === 'history.txt').message_id;
    const overwrite = await app.upload([{ name: 'history.txt', content: 'after edit' }], 'overwrite', { folderId: mountFolderId });
    assert.equal(overwrite.status, 200);
    const version = app.d1.query('SELECT id, file_id FROM file_versions WHERE message_id = ?', [fileId])[0];
    assert.ok(version);
    const versionKey = `/${version.file_id}`;
    assert.ok(dav.objects.has(versionKey));

    dav.failNext('DELETE', versionKey, 503);
    const failed = await app.json('/api/file/version/delete', { messageId: fileId, versionId: version.id });
    assert.equal(failed.status, 500);
    assert.ok(app.d1.query('SELECT id FROM file_versions WHERE id = ?', [version.id]).length,
        '上游删除失败时版本记录应保留');
    assert.ok(dav.objects.has(versionKey));

    const retried = await app.json('/api/file/version/delete', { messageId: fileId, versionId: version.id });
    assert.equal(retried.status, 200);
    assert.equal(dav.objects.has(versionKey), false);
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM file_versions WHERE id = ?', [version.id])[0].n, 0);
});

test('mounted WebDAV overwrites preserve and restore prior remote content as a version', async (t) => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/edit.txt', Buffer.from('original content'));
    const { app, mountFolderId } = await makeMountedApp(t, dav);

    const listing = await (await app.request(folderUrl(app, mountFolderId))).json();
    const fileId = listing.contents.files.find((item) => item.name === 'edit.txt').message_id;
    const overwrite = await app.upload([{ name: 'edit.txt', content: 'updated content' }], 'overwrite', { folderId: mountFolderId });
    assert.equal(overwrite.status, 200);
    assert.equal(dav.objects.get('/library/edit.txt').toString(), 'updated content');

    const versionsResponse = await app.request(`/api/file/versions?messageId=${encodeURIComponent(fileId)}`);
    const versionList = await versionsResponse.json();
    assert.equal(versionList.versions.length, 1);
    const versionId = versionList.versions[0].id;
    const oldDownload = await app.request(`/api/file/version/download?messageId=${encodeURIComponent(fileId)}&versionId=${versionId}`);
    assert.equal(oldDownload.status, 200);
    assert.equal(await oldDownload.text(), 'original content');

    const restore = await postJson(app, '/api/file/version/restore', { messageId: fileId, versionId });
    assert.equal(restore.success, true, JSON.stringify(restore));
    await app.settle();
    assert.equal(dav.objects.get('/library/edit.txt').toString(), 'original content');
    const currentDownload = await app.request(`/download/proxy/${encodeURIComponent(fileId)}`);
    assert.equal(currentDownload.status, 200);
    assert.equal(await currentDownload.text(), 'original content');
    assert.ok([...dav.objects.keys()].some((key) => key.startsWith('/.webdisk-versions/')));
});
