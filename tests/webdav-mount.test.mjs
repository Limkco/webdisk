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
    return `/api/folder/${encodeURIComponent(app.encryptId(id))}`;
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
    await storage.remove([{ file_id: '../../outside' }], [], 1);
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

    // Soft delete stays in the app's trash flow: the remote object remains and can be restored.
    const deletesBeforeTrash = dav.requests.filter((request) => request.method === 'DELETE').length;
    const softDeleted = await postJson(app, '/api/delete', { files: [uploadedId] });
    assert.equal(softDeleted.success, true, JSON.stringify(softDeleted));
    assert.ok(dav.objects.has('/library/made/renamed-sub/renamed.txt'));
    assert.equal(dav.requests.filter((request) => request.method === 'DELETE').length, deletesBeforeTrash);
    const restored = await postJson(app, '/api/trash/restore', { files: [uploadedId], conflictMode: 'rename' });
    assert.equal(restored.success, true, JSON.stringify(restored));
    assert.ok(dav.objects.has('/library/made/renamed-sub/renamed.txt'));

    // Permanent deletion affects the remote object; deleting a remote directory is recursive.
    const permanentFileDelete = await postJson(app, '/api/delete', { files: [uploadedId], permanent: true });
    assert.equal(permanentFileDelete.success, true, JSON.stringify(permanentFileDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/renamed.txt'), false);
    const permanentFolderDelete = await postJson(app, '/api/delete', { folders: [sub.id], permanent: true });
    assert.equal(permanentFolderDelete.success, true, JSON.stringify(permanentFolderDelete));
    assert.equal(dav.objects.has('/library/made/renamed-sub/inside.txt'), false);
    assert.equal(dav.directories.has('/library/made/renamed-sub'), false);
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
