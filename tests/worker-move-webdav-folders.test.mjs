import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t) {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const mountResult = await app.json('/api/folder/create', { name: 'Mount', parentId: app.encryptId(rootId) });
    assert.equal(mountResult.status, 200);
    const mountId = (await mountResult.json()).folder.id;
    const mounted = await app.json('/api/admin/mount', { folderId: mountId, sourceId: 'remote', path: '/library' });
    assert.equal(mounted.status, 200, await mounted.clone().text());
    const create = async (name, parentId) => {
        const response = await app.json('/api/folder/create', { name, parentId: app.encryptId(parentId) });
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).folder;
    };
    return { app, remote, mountId, create };
}

async function moveFolders(app, folderIds, targetId, conflictMode = 'rename') {
    const response = await app.json('/api/move', {
        files: [], folders: folderIds, targetFolderId: app.encryptId(targetId), conflictMode
    });
    return { response, body: await response.json() };
}

test('mounted WebDAV folders move remotely, rewrite descendant paths, and reject self-descendant moves', async t => {
    const { app, remote, mountId, create } = await setup(t);
    const source = await create('Source', mountId);
    const child = await create('Child', source.id);
    const destination = await create('Destination', mountId);
    assert.ok(remote.directories.has('/library/Source/Child'));

    const result = await moveFolders(app, [source.id], destination.id);
    assert.equal(result.response.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.success, true);
    assert.deepEqual(await app.db.get('SELECT parent_id, mount_path FROM folders WHERE id = ?', [source.id]),
        { parent_id: destination.id, mount_path: '/library/Destination/Source' });
    assert.deepEqual(await app.db.get('SELECT parent_id, mount_path FROM folders WHERE id = ?', [child.id]),
        { parent_id: source.id, mount_path: '/library/Destination/Source/Child' });
    assert.ok(remote.directories.has('/library/Destination/Source/Child'));
    assert.equal(remote.directories.has('/library/Source'), false);

    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    try {
        const descendant = await moveFolders(app, [source.id], child.id);
        assert.equal(descendant.response.status, 400);
        assert.match(descendant.body.message, /自身或子目录/);
    } finally {
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === 'Move failed:'));
});

test('mounted WebDAV folder conflicts skip without moving and reject overwrite-merge', async t => {
    const { app, remote, mountId, create } = await setup(t);
    const source = await create('Collision', mountId);
    const destination = await create('Destination', mountId);
    const existing = await create('Collision', destination.id);

    const skipped = await moveFolders(app, [source.id], destination.id, 'skip');
    assert.equal(skipped.response.status, 200, JSON.stringify(skipped.body));
    assert.equal((await app.db.get('SELECT parent_id FROM folders WHERE id = ?', [source.id])).parent_id, mountId);
    assert.ok(remote.directories.has('/library/Collision'));

    const originalError = console.error;
    console.error = () => {};
    try {
        const overwrite = await moveFolders(app, [source.id], destination.id, 'overwrite');
        assert.equal(overwrite.response.status, 400);
        assert.match(overwrite.body.message, /暂不支持以覆盖方式合并目录/);
    } finally {
        console.error = originalError;
    }
    assert.notEqual(existing.id, source.id);
    assert.ok(remote.directories.has('/library/Destination/Collision'));
});
