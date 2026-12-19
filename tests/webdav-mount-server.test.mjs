import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createFolder } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const USER_ID = 'tester';
const auth = { Authorization: `Basic ${Buffer.from(`${USER_ID}:password123`).toString('base64')}` };
const dav = (app, path, init = {}) => app.request(path, {
    ...init,
    headers: { ...auth, ...(init.headers || {}) }
});

async function addMount(app, name, sourceId, mountPath) {
    const { id: userId, rootId } = app.accounts[USER_ID];
    const folder = await createFolder(app.db, name, rootId, userId, sourceId);
    await app.db.run(
        `UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?`,
        [sourceId, mountPath, sourceId, folder.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [folder.id, userId, userId, folder.id, Date.now()]
    );
    return folder;
}

test('WebDAV mount browse, sync, read, write, quota, MOVE/COPY, and remote DELETE stay mapped to the same alias', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: {
            storageMode: 'webdav',
            defaultStorageId: 'remote',
            storages: [
                { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, quotaBytes: 24, config: { endpoint: remote.endpoint } },
                { id: 'disabled', type: 'webdav', name: 'Disabled', enabled: false, config: { endpoint: remote.endpoint } },
                { id: 'other', type: 'webdav', name: 'Other source', enabled: true, config: { endpoint: remote.endpoint } },
                { id: 's3-source', type: 's3', name: 'S3 source', enabled: true, config: {
                    endpoint: 'https://s3.example.test', bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret'
                } }
            ]
        },
        users: [{
            username: USER_ID,
            password: 'password123',
            isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true, viewHidden: false }
        }]
    });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts[USER_ID];

    const mount = await addMount(app, 'Remote', 'remote', '/library');
    const alternate = await addMount(app, 'Alternate', 'remote', '/other');
    const hidden = await addMount(app, 'Hidden', 'remote', '/hidden');
    const disabled = await addMount(app, 'Disabled', 'disabled', '/disabled');
    const rootMount = await addMount(app, 'Root', 'remote', '/');
    const otherSource = await addMount(app, 'OtherSource', 'other', '/other-source');
    const nonWebDAVSource = await addMount(app, 'S3Mount', 's3-source', '/s3-library');
    const missingSource = await addMount(app, 'MissingSource', 'removed-source', '/missing-library');
    await app.db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [hidden.id, userId, userId, Date.now()]
    );

    for (const path of ['/library', '/library/sub', '/other', '/hidden', '/disabled', '/other-source', '/.webdisk-trash']) {
        remote.directories.add(path);
    }
    remote.objects.set('/library/remote.txt', Buffer.from('orig'));
    remote.objects.set('/library/sub/nested.txt', Buffer.from('nested'));
    remote.objects.set('/root-file.txt', Buffer.from('root'));
    remote.objects.set('/.webdisk-trash/private', Buffer.from('private'));

    const rootListing = await dav(app, '/dav/Remote/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(rootListing.status, 207);
    const rootXml = await rootListing.text();
    assert.match(rootXml, /remote\.txt/);
    assert.match(rootXml, /sub/);
    const localRemote = await app.db.get('SELECT message_id, file_id, storage_id, size FROM files WHERE user_id = ? AND fileName = ?', [userId, 'remote.txt']);
    assert.deepEqual(localRemote, { message_id: localRemote.message_id, file_id: 'library/remote.txt', storage_id: 'remote', size: 4 });

    const nestedListing = await dav(app, '/dav/Remote/sub/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(nestedListing.status, 207);
    assert.match(await nestedListing.text(), /nested\.txt/);
    assert.equal((await app.db.get('SELECT size FROM files WHERE fileName = ?', ['nested.txt'])).size, 6);

    remote.objects.set('/library/remote.txt', Buffer.from('updated'));
    const refreshed = await dav(app, '/dav/Remote/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(refreshed.status, 207);
    assert.equal((await app.db.get('SELECT size FROM files WHERE fileName = ?', ['remote.txt'])).size, 7,
        'a second scan refreshes current metadata rather than duplicating its mirror');
    const downloaded = await dav(app, '/dav/Remote/remote.txt');
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), 'updated');

    const createdDirectory = await dav(app, '/dav/Remote/newdir', { method: 'MKCOL' });
    assert.equal(createdDirectory.status, 201);
    assert.ok(remote.directories.has('/library/newdir'));
    assert.equal((await app.db.get('SELECT mount_path, storage_id FROM folders WHERE parent_id = ? AND name = ?', [mount.id, 'newdir'])).mount_path, '/library/newdir');

    const uploaded = await dav(app, '/dav/Remote/tiny.txt', { method: 'PUT', body: 'a' });
    assert.equal(uploaded.status, 201);
    assert.equal(await (await dav(app, '/dav/Remote/tiny.txt')).text(), 'a');
    const overQuota = await dav(app, '/dav/Remote/too-big.txt', { method: 'PUT', body: '12345678901' });
    assert.equal(overQuota.status, 507);
    assert.ok(!remote.objects.has('/library/too-big.txt'));

    const copy = await dav(app, '/dav/Remote/remote.txt', {
        method: 'COPY', headers: { Destination: '/dav/Remote/copy.txt' }
    });
    assert.equal(copy.status, 201);
    assert.equal(await (await dav(app, '/dav/Remote/copy.txt')).text(), 'updated');
    const copyOverQuota = await dav(app, '/dav/Remote/remote.txt', {
        method: 'COPY', headers: { Destination: '/dav/Remote/second-copy.txt' }
    });
    assert.equal(copyOverQuota.status, 507);

    const blockedMove = await dav(app, '/dav/Remote/tiny.txt', {
        method: 'MOVE', headers: { Destination: '/dav/Alternate/tiny.txt' }
    });
    assert.equal(blockedMove.status, 403, 'same source ID is not enough when the global alias differs');
    const blockedCopy = await dav(app, '/dav/Remote/tiny.txt', {
        method: 'COPY', headers: { Destination: '/dav/Alternate/tiny-copy.txt' }
    });
    assert.equal(blockedCopy.status, 403);

    const movedFile = await dav(app, '/dav/Remote/remote.txt', {
        method: 'MOVE', headers: { Destination: '/dav/Remote/renamed.txt' }
    });
    assert.equal(movedFile.status, 201);
    const renamedRow = await app.db.get('SELECT fileName, file_id, storage_id FROM files WHERE message_id = ?', [localRemote.message_id]);
    assert.deepEqual(renamedRow, { fileName: 'renamed.txt', file_id: 'library/renamed.txt', storage_id: 'remote' });
    assert.equal(remote.objects.has('/library/remote.txt'), false);
    assert.equal(remote.objects.has('/library/renamed.txt'), true);

    const movedFolder = await dav(app, '/dav/Remote/sub/', {
        method: 'MOVE', headers: { Destination: '/dav/Remote/renamed-sub/' }
    });
    assert.equal(movedFolder.status, 201);
    assert.ok(remote.directories.has('/library/renamed-sub'));
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id IN (SELECT id FROM folders WHERE name = ?)', ['renamed-sub'])).mount_path, '/library/renamed-sub');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE fileName = ?', ['nested.txt'])).file_id, 'library/renamed-sub/nested.txt');

    const deletedFile = await dav(app, '/dav/Remote/renamed.txt', { method: 'DELETE' });
    assert.equal(deletedFile.status, 204);
    assert.equal(remote.objects.has('/library/renamed.txt'), false);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', [localRemote.message_id])).n, 0);
    const deletedFolder = await dav(app, '/dav/Remote/newdir', { method: 'DELETE' });
    assert.equal(deletedFolder.status, 204);
    assert.equal(remote.directories.has('/library/newdir'), false);

    assert.equal((await dav(app, '/dav/Remote/', { method: 'DELETE' })).status, 403);
    assert.equal((await dav(app, '/dav/Root/', { method: 'DELETE' })).status, 403);
    assert.equal((await dav(app, '/dav/Root/', {
        method: 'MOVE', headers: { Destination: '/dav/RenamedRoot/' }
    })).status, 403, 'a global mount root cannot be moved');
    const localFolder = await createFolder(app.db, 'LocalFolder', rootId, userId);
    assert.equal((await dav(app, '/dav/LocalFolder/', {
        method: 'MOVE', headers: { Destination: '/dav/Root/' }
    })).status, 403, 'a global mount root cannot be overwritten by a local folder');
    assert.ok(localFolder.id > 0);
    assert.equal((await dav(app, '/dav/Root/root-file.txt', {
        method: 'MOVE', headers: { Destination: '/dav/OtherSource/moved.txt' }
    })).status, 403, 'WebDAV MOVE cannot cross source IDs');
    assert.equal((await dav(app, '/dav/Root/root-file.txt', {
        method: 'COPY', headers: { Destination: '/dav/OtherSource/copied.txt' }
    })).status, 403, 'WebDAV COPY cannot cross source IDs');
    assert.equal((await dav(app, '/dav/Hidden/', { method: 'PROPFIND' })).status, 404);
    assert.equal((await dav(app, '/dav/Disabled/', { method: 'PROPFIND' })).status, 403);
    assert.equal((await dav(app, '/dav/MissingSource/', { method: 'PROPFIND' })).status, 403,
        'a mount whose storage source was removed fails closed');
    assert.equal((await dav(app, '/dav/S3Mount/file.txt', { method: 'PUT', body: 'x' })).status, 403,
        'only WebDAV storage mounts accept DAV PUT writes');

    const blockedPut = await dav(app, '/dav/Root/.webdisk-trash', { method: 'PUT', body: 'private' });
    assert.equal(blockedPut.status, 403, 'mount writes cannot enter the reserved WebDAV trash namespace');
    const blockedCollection = await dav(app, '/dav/Root/.webdisk-trash', { method: 'MKCOL' });
    assert.equal(blockedCollection.status, 403);
    const blockedMoveInternal = await dav(app, '/dav/Root/root-file.txt', {
        method: 'MOVE', headers: { Destination: '/dav/Root/.webdisk-trash' }
    });
    assert.equal(blockedMoveInternal.status, 403);
    const blockedCopyInternal = await dav(app, '/dav/Root/root-file.txt', {
        method: 'COPY', headers: { Destination: '/dav/Root/.webdisk-trash' }
    });
    assert.equal(blockedCopyInternal.status, 403);
    assert.equal(remote.objects.has('/.webdisk-trash'), false);
    const blockedProbeNamespace = await dav(app, '/dav/Root/.webdisk-save-probes', { method: 'PUT', body: 'private' });
    assert.equal(blockedProbeNamespace.status, 403, 'probe objects cannot be accessed through the application WebDAV namespace');
    assert.ok(alternate.id > 0 && hidden.id > 0 && disabled.id > 0 && rootMount.id > 0 && otherSource.id > 0);
    assert.ok(nonWebDAVSource.id > 0 && missingSource.id > 0);
});
