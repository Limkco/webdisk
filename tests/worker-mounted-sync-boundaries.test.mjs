import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function createMount(app, name, sourceId = 'remote', path = '/library') {
    const { id: userId, rootId } = app.accounts.tester;
    const folder = await createFolder(app.db, name, rootId, userId, sourceId);
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        [sourceId, path, sourceId, folder.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [folder.id, userId, userId, folder.id, Date.now()]
    );
    return folder;
}

async function mirror(app, { messageId, folderId, name, key, sourceId = 'remote', storageType = 'webdav', size = 3 }) {
    const userId = app.accounts.tester.id;
    await addFile(app.db, {
        message_id: messageId, fileName: name, mimetype: 'text/plain', file_id: key,
        thumb_file_id: null, tg_message_id: null, date: 1, size
    }, folderId, userId, storageType, sourceId);
}

test('worker folder listing reconciles mounted folder/file caches without crossing storage or alias boundaries', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    remote.directories.add('/library');
    for (const name of [
        'adopt-me', 'renamed-dir', 'needs-reparent', 'rename-conflict', 'foreign-folder',
        'deleted-dir', 'nested-mount', 'container', 'alias-dir'
    ]) remote.directories.add(`/library/${name}`);
    for (const name of [
        'same-key.txt', 'remote-moved.txt', 'legacy-moved.txt', 'foreign-collision.txt', 'other-alias.txt',
        'normal-file.txt', 'deleted-file.txt', 'fresh.txt'
    ]) remote.objects.set(`/library/${name}`, Buffer.from(name));

    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const mount = await createMount(app, 'Primary');
    const secondAlias = await createMount(app, 'Secondary');
    const aliasCache = await createFolder(app.db, 'alias-dir', secondAlias.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/alias-dir', aliasCache.id]);

    // Adopt a same-name local folder that did not yet have source metadata.
    const adoption = await createFolder(app.db, 'adopt-me', mount.id, userId);
    // Refresh an existing cache whose remote name changed.
    const renamed = await createFolder(app.db, 'old-remote-name', mount.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/renamed-dir', renamed.id]);
    // Reparent a cached child whose saved absolute remote path still resolves to this alias.
    const container = await createFolder(app.db, 'container', mount.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/container', container.id]);
    const reparented = await createFolder(app.db, 'needs-reparent', container.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/needs-reparent', reparented.id]);
    // A live conflicting local name must not be overwritten by remote reconciliation.
    const conflictCache = await createFolder(app.db, 'old-conflict-name', mount.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/rename-conflict', conflictCache.id]);
    await createFolder(app.db, 'rename-conflict', mount.id, userId);
    // Same-name folders from another source and local mount roots are never adopted.
    const foreignFolder = await createFolder(app.db, 'foreign-folder', mount.id, userId, 'other-source');
    const nestedMount = await createFolder(app.db, 'nested-mount', mount.id, userId, 'remote');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['other-source', '/library/nested-mount', 'remote', nestedMount.id]
    );
    const deletedFolder = await createFolder(app.db, 'deleted-dir', mount.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ?, is_deleted = 1 WHERE id = ?', ['/library/deleted-dir', deletedFolder.id]);

    await mirror(app, { messageId: 'same-key-cache', folderId: mount.id, name: 'old-file-name.txt', key: 'library/same-key.txt', size: 1 });
    await mirror(app, { messageId: 'remote-moved-cache', folderId: mount.id, name: 'remote-moved.txt', key: 'library/old-location.txt', size: 2 });
    await mirror(app, { messageId: 'legacy-moved-cache', folderId: mount.id, name: 'legacy-moved.txt', key: 'library/legacy-old-location.txt', sourceId: null });
    await mirror(app, { messageId: 'empty-key-cache', folderId: mount.id, name: 'empty-key.txt', key: '' });
    await mirror(app, { messageId: 'legacy-object-key-cache', folderId: mount.id, name: 'legacy-object-key.txt',
        key: 'library/123/456/12345678-1234-1234-1234-123456789012.bin' });
    await mirror(app, { messageId: 'foreign-file-cache', folderId: mount.id, name: 'foreign-collision.txt', key: 'old/foreign-collision.txt', sourceId: 'other-source', storageType: 's3' });
    await mirror(app, { messageId: 'other-alias-cache', folderId: secondAlias.id, name: 'other-alias.txt', key: 'library/other-alias.txt' });
    const ordinaryFolder = await createFolder(app.db, 'ordinary', app.accounts.tester.rootId, userId, 'remote');
    await mirror(app, { messageId: 'ordinary-file-cache', folderId: ordinaryFolder.id, name: 'normal-file.txt', key: 'library/normal-file.txt' });
    await mirror(app, { messageId: 'deleted-file-cache', folderId: mount.id, name: 'deleted-file.txt', key: 'library/deleted-file.txt' });
    await app.db.run('UPDATE files SET is_deleted = 1 WHERE message_id = ?', ['deleted-file-cache']);

    const response = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(mount.id))}?syncNow=1`);
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();

    assert.deepEqual(await app.db.get('SELECT storage_id, mount_path FROM folders WHERE id = ?', [adoption.id]),
        { storage_id: 'remote', mount_path: '/library/adopt-me' });
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [renamed.id])).name, 'renamed-dir');
    assert.equal((await app.db.get('SELECT parent_id FROM folders WHERE id = ?', [reparented.id])).parent_id, mount.id);
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [conflictCache.id])).name, 'old-conflict-name');
    assert.deepEqual(await app.db.get('SELECT storage_id, mount_path FROM folders WHERE id = ?', [foreignFolder.id]),
        { storage_id: 'other-source', mount_path: null });
    assert.equal((await app.db.get('SELECT is_deleted FROM folders WHERE id = ?', [deletedFolder.id])).is_deleted, 1);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE parent_id = ? AND name = ?', [mount.id, 'alias-dir'])).n, 1,
        'a cached folder from another mount alias is re-created as a distinct local mirror');

    assert.deepEqual(await app.db.get('SELECT fileName, size FROM files WHERE message_id = ?', ['same-key-cache']),
        { fileName: 'same-key.txt', size: 12 });
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['remote-moved-cache'])).file_id,
        'library/remote-moved.txt');
    assert.deepEqual(await app.db.get('SELECT file_id, storage_id FROM files WHERE message_id = ?', ['legacy-moved-cache']),
        { file_id: 'library/legacy-moved.txt', storage_id: 'remote' },
        'same-source legacy WebDAV rows with a null storage_id can be reconciled by name');
    assert.deepEqual(await app.db.get('SELECT file_id, storage_id FROM files WHERE message_id = ?', ['foreign-file-cache']),
        { file_id: 'old/foreign-collision.txt', storage_id: 'other-source' });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND folder_id = ?', ['other-alias.txt', mount.id])).n, 1,
        'the existing mirror from another alias is copied into this alias rather than reassigned');
    assert.equal((await app.db.get('SELECT folder_id FROM files WHERE message_id = ?', ['ordinary-file-cache'])).folder_id, ordinaryFolder.id,
        'a same-source object in an ordinary folder is not claimed by the mount');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['deleted-file.txt'])).n, 1,
        'a deleted mirror is not revived or duplicated');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['fresh.txt'])).n, 1);
    assert.ok(body.contents.files.some(file => file.fileName === 'empty-key.txt'), 'an empty object key remains a local-only file entry');
    assert.ok(body.contents.files.some(file => file.fileName === 'legacy-object-key.txt'), 'legacy Telegram-style keys are not hidden by WebDAV reconciliation');
    assert.ok(body.contents.folders.some(folder => folder.id === adoption.id));
});
