import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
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

async function addMirror(db, { userId, folderId, messageId, name, key, sourceId = 'remote', storageType = 'webdav', size = 1 }) {
    return addFile(db, {
        message_id: messageId,
        fileName: name,
        mimetype: 'text/plain',
        file_id: key,
        thumb_file_id: null,
        tg_message_id: null,
        date: Date.now(),
        size
    }, folderId, userId, storageType, sourceId);
}

test('mounted PROPFIND reconciles cached folders/files without crossing aliases or replacing foreign rows', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    remote.directories.add('/library');
    for (const path of ['/library/sub', '/library/renamed-dir', '/library/conflicted', '/library/deleted-dir', '/library/foreign-folder']) {
        remote.directories.add(path);
    }
    for (const name of ['same-source.txt', 'foreign-collision.txt', 'shared-alias.txt', 'deleted-remote.txt']) {
        remote.objects.set(`/library/${name}`, Buffer.from(name));
    }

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
    const primary = await addMount(app, 'Primary', 'remote', '/library');
    const duplicate = await addMount(app, 'Duplicate', 'remote', '/library');
    const hiddenAlias = await addMount(app, 'HiddenDuplicate', 'remote', '/library');
    await app.db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [hiddenAlias.id, userId, userId, Date.now()]
    );

    const unpathedCache = await createFolder(app.db, 'sub', primary.id, userId, 'remote');
    const renamedCache = await createFolder(app.db, 'old-remote-name', primary.id, userId, 'remote');
    const conflictedCache = await createFolder(app.db, 'old-conflict-name', primary.id, userId, 'remote');
    const conflictingLocal = await createFolder(app.db, 'conflicted', primary.id, userId);
    const deletedCache = await createFolder(app.db, 'deleted-dir', primary.id, userId, 'remote');
    const foreignFolder = await createFolder(app.db, 'foreign-folder', primary.id, userId, 'another-source');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/renamed-dir', renamedCache.id]);
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/conflicted', conflictedCache.id]);
    await app.db.run('UPDATE folders SET mount_path = ?, is_deleted = 1 WHERE id = ?', ['/library/deleted-dir', deletedCache.id]);

    await addMirror(app.db, { userId, folderId: primary.id, messageId: 'same-source-cache', name: 'same-source.txt', key: 'old/same-source.txt', sourceId: null });
    await addMirror(app.db, { userId, folderId: primary.id, messageId: 'foreign-name-cache', name: 'foreign-collision.txt', key: 'old/foreign-collision.txt', sourceId: 'another-source', storageType: 's3' });
    await addMirror(app.db, { userId, folderId: primary.id, messageId: 'deleted-file-cache', name: 'deleted-remote.txt', key: 'library/deleted-remote.txt' });
    await app.db.run('UPDATE files SET is_deleted = 1 WHERE message_id = ?', ['deleted-file-cache']);
    await addMirror(app.db, { userId, folderId: hiddenAlias.id, messageId: 'hidden-file-cache', name: 'shared-alias.txt', key: 'library/shared-alias.txt' });

    const primaryListing = await dav(app, '/dav/Primary/', { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(primaryListing.status, 207);

    const refreshedUnpathed = await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [unpathedCache.id]);
    assert.equal(refreshedUnpathed.mount_path, '/library/sub', 'a pathless cached folder is repaired from the remote listing');
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [renamedCache.id])).name, 'renamed-dir',
        'remote folder renames refresh the cached local name');
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [conflictedCache.id])).name, 'old-conflict-name',
        'a remote rename does not replace a different live local folder with that name');
    assert.equal((await app.db.get('SELECT is_deleted FROM folders WHERE id = ?', [deletedCache.id])).is_deleted, 1,
        'a deleted local mirror is not revived by remote enumeration');
    assert.deepEqual(await app.db.get('SELECT storage_id, mount_path FROM folders WHERE id = ?', [foreignFolder.id]),
        { storage_id: 'another-source', mount_path: null }, 'a same-name folder assigned to another source is not adopted');
    assert.ok(conflictingLocal.id > 0);

    const sameSource = await app.db.get('SELECT file_id, size FROM files WHERE message_id = ?', ['same-source-cache']);
    assert.deepEqual(sameSource, { file_id: 'library/same-source.txt', size: 15 });
    const foreign = await app.db.get('SELECT file_id, storage_id FROM files WHERE message_id = ?', ['foreign-name-cache']);
    assert.deepEqual(foreign, { file_id: 'old/foreign-collision.txt', storage_id: 'another-source' },
        'a same-name file owned by another storage source is left untouched');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['foreign-collision.txt'])).n, 1);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['deleted-remote.txt'])).n, 1,
        'a deleted cached file is not re-created as a duplicate during enumeration');

    await dav(app, '/dav/Duplicate/', { method: 'PROPFIND', headers: { Depth: '1' } });
    const duplicateSub = await app.db.get(
        'SELECT id, mount_path FROM folders WHERE parent_id = ? AND name = ?', [duplicate.id, 'sub']
    );
    assert.equal(duplicateSub.mount_path, '/library/sub', 'a shared remote path gets a separate local folder per alias');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['shared-alias.txt'])).n, 3,
        'a cached file from a different or hidden alias is not reused across the alias boundary');
});

test('malformed Destination URLs are rejected rather than reaching the MOVE/COPY backend', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } } });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    await addMirror(app.db, { userId, folderId: rootId, messageId: 'source', name: 'source.txt', key: 'source.txt' });

    for (const method of ['MOVE', 'COPY']) {
        const response = await dav(app, '/dav/source.txt', {
            method, headers: { Destination: 'http://[invalid' }
        });
        assert.equal(response.status, 400);
        assert.equal(await response.text(), 'Bad Destination');
    }
});
