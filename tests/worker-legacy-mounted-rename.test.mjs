import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolder } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

test('legacy mounted-folder rename derives its remote parent from the saved mount path', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    remote.directories.add('/library/nested');
    t.after(() => remote.server.close());

    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{
            id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint }
        }]
    } });
    t.after(() => app.d1.close());

    const { id: userId, rootId } = app.accounts.tester;
    const mount = await createFolder(app.db, 'Mount', rootId, userId, 'remote');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['remote', '/library', 'remote', mount.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [mount.id, userId, userId, mount.id, Date.now()]
    );

    // A historical intermediate row assigned to another source makes the parent
    // context unavailable, while the child retains its persisted WebDAV path.
    const parent = await createFolder(app.db, 'Legacy parent', mount.id, userId, 'other');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/other', parent.id]);
    const child = await createFolder(app.db, 'Nested', parent.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/nested', child.id]);

    const response = await app.json('/api/rename', { type: 'folder', id: child.id, name: 'Renamed' });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { success: true, name: 'Renamed' });
    assert.equal((await app.db.get('SELECT name, mount_path FROM folders WHERE id = ?', [child.id])).name, 'Renamed');
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [child.id])).mount_path, '/library/Renamed');
    assert.ok(remote.directories.has('/library/Renamed'));
    assert.equal(remote.directories.has('/library/nested'), false);
});
