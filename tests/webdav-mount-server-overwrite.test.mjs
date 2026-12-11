import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const AUTH = { Authorization: `Basic ${Buffer.from('tester:password123').toString('base64')}` };
const dav = (app, path, init = {}) => app.request(path, {
    ...init,
    headers: { ...AUTH, ...(init.headers || {}) }
});

async function addMount(app, name, sourceId, mountPath) {
    const { id: userId, rootId } = app.accounts.tester;
    const folder = await createFolder(app.db, name, rootId, userId, sourceId);
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        [sourceId, mountPath, sourceId, folder.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [folder.id, userId, userId, folder.id, Date.now()]
    );
    return folder;
}

test('MOVE overwrites a mounted directory target and rewrites its cached prefix and file keys', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    remote.directories.add('/library');
    remote.directories.add('/library/source-dir');
    remote.directories.add('/library/target-dir');
    remote.objects.set('/library/source-dir/new.txt', Buffer.from('new'));
    remote.objects.set('/library/target-dir/old.txt', Buffer.from('old'));

    const app = await createTestApp({
        config: {
            defaultStorageId: 'remote',
            storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
                config: { endpoint: remote.endpoint } }]
        },
        users: [{ username: 'tester', password: 'password123', isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const mount = await addMount(app, 'Mount', 'remote', '/library');

    const listing = await dav(app, '/dav/Mount/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(listing.status, 207);
    const sourceFolder = await app.db.get('SELECT id FROM folders WHERE parent_id = ? AND name = ?', [mount.id, 'source-dir']);
    const targetFolder = await app.db.get('SELECT id FROM folders WHERE parent_id = ? AND name = ?', [mount.id, 'target-dir']);
    assert.ok(sourceFolder && targetFolder);
    const sourceListing = await dav(app, '/dav/Mount/source-dir/', { method: 'PROPFIND', headers: { Depth: '1' } });
    const targetListing = await dav(app, '/dav/Mount/target-dir/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(sourceListing.status, 207);
    assert.equal(targetListing.status, 207);

    const moved = await dav(app, '/dav/Mount/source-dir/', {
        method: 'MOVE', headers: { Destination: '/dav/Mount/target-dir/', Overwrite: 'T' }
    });
    assert.equal(moved.status, 204);

    const surviving = await app.db.get('SELECT id, name, parent_id, mount_path FROM folders WHERE id = ?', [sourceFolder.id]);
    assert.deepEqual(surviving, { id: sourceFolder.id, name: 'target-dir', parent_id: mount.id, mount_path: '/library/target-dir' });
    assert.equal(await app.db.get('SELECT id FROM folders WHERE id = ?', [targetFolder.id]), null,
        'the overwritten destination mirror is purged before reusing its unique folder name');
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE fileName = ?', ['new.txt'])).file_id,
        'library/target-dir/new.txt');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['old.txt'])).n, 0);
    assert.ok(remote.directories.has('/library/target-dir'));
    assert.equal(remote.directories.has('/library/source-dir'), false);
    assert.ok(userId > 0 && rootId > 0);
});
