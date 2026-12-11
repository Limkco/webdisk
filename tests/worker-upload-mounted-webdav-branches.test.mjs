import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolder } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

test('uploads route mounted WebDAV files through both inherited and explicit source selection paths', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        storageMode: 'webdav', webdav: { endpoint: remote.endpoint }
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mount = await createFolder(app.db, 'Legacy mount', rootId, userId, 'webdav');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['webdav', '/library', 'webdav', mount.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [mount.id, userId, userId, mount.id, Date.now()]
    );

    const childResponse = await app.json('/api/folder/create', {
        name: 'Child', parentId: app.encryptId(mount.id)
    });
    assert.equal(childResponse.status, 200, await childResponse.clone().text());
    const childId = (await childResponse.json()).folder.id;
    // Legacy rows may lack their own storage_id/mount_path even though the parent is mounted.
    await app.db.run('UPDATE folders SET storage_id = NULL, mount_path = NULL WHERE id = ?', [childId]);

    const inherited = await app.upload([{ name: 'inherited.txt', content: 'child object' }], 'rename', { folderId: childId });
    assert.equal(inherited.status, 200);
    assert.deepEqual((await inherited.json()).results, [{ name: 'inherited.txt', success: true }]);
    assert.equal(remote.objects.get('/library/Child/inherited.txt').toString(), 'child object');
    const childFile = await app.db.get('SELECT storage_id, file_id FROM files WHERE fileName = ?', ['inherited.txt']);
    assert.deepEqual(childFile, { storage_id: 'webdav', file_id: 'library/Child/inherited.txt' });

    const explicit = await app.upload([{ name: 'root-object.txt', content: 'mount root' }], 'rename', { folderId: mount.id });
    assert.equal(explicit.status, 200);
    assert.equal(remote.objects.get('/library/root-object.txt').toString(), 'mount root');
    const rootFile = await app.db.get('SELECT storage_id, file_id FROM files WHERE fileName = ?', ['root-object.txt']);
    assert.deepEqual(rootFile, { storage_id: 'webdav', file_id: 'library/root-object.txt' });
});
