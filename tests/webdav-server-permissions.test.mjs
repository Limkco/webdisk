import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const auth = { Authorization: `Basic ${Buffer.from('tester:password123').toString('base64')}` };
const dav = (app, path, init = {}) => app.request(path, {
    ...init,
    headers: { ...auth, ...(init.headers || {}) }
});

async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } },
        users: [{ username: 'tester', password: 'password123', isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    let permissions = { ...DEFAULT_USER_PERMISSIONS, storageManage: true };
    const updatePermissions = async patch => {
        permissions = { ...permissions, ...patch };
        await app.db.run('UPDATE users SET permissions = ? WHERE id = ?', [JSON.stringify(permissions), userId]);
    };
    return { app, webdav, userId, rootId, updatePermissions };
}

const add = (db, userId, folderId, messageId, fileName) => addFile(db, {
    message_id: messageId,
    fileName,
    mimetype: 'text/plain',
    file_id: `${messageId}.txt`,
    thumb_file_id: null,
    tg_message_id: null,
    date: Date.now(),
    size: 1
}, folderId, userId, 'webdav');

test('WebDAV global and fine-grained permissions guard each method', async t => {
    const { app, userId, rootId, updatePermissions } = await setup(t);
    const child = await createFolder(app.db, 'Child', rootId, userId);
    await add(app.db, userId, rootId, 'source-file', 'source.txt');
    await add(app.db, userId, rootId, 'target-file', 'target.txt');
    await add(app.db, userId, rootId, 'delete-permission-file', 'delete-permission.txt');

    await updatePermissions({ storageRead: false });
    for (const [method, path] of [
        ['GET', '/dav/source.txt'],
        ['HEAD', '/dav/source.txt'],
        ['PROPFIND', '/dav/']
    ]) {
        assert.equal((await dav(app, path, { method })).status, 403, `${method} requires storageRead`);
    }

    await updatePermissions({ storageManage: false, storageRead: true });
    const uploadWithoutSourceManagement = await dav(app, '/dav/new.txt', { method: 'PUT', body: 'new' });
    assert.equal(uploadWithoutSourceManagement.status, 201,
        'the write permission allows WebDAV uploads without access to global source configuration');
    const createFolderWithoutSourceManagement = await dav(app, '/dav/New', { method: 'MKCOL' });
    assert.equal(createFolderWithoutSourceManagement.status, 201,
        'the write permission allows WebDAV directory creation without source-management permission');
    const deleteWithoutSourceManagement = await dav(app, '/dav/delete-permission.txt', { method: 'DELETE' });
    assert.equal(deleteWithoutSourceManagement.status, 204,
        'the delete permission allows WebDAV file deletion without source-management permission');
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['delete-permission-file'])).is_deleted, 1);

    await updatePermissions({ write: false });
    assert.equal((await dav(app, '/dav/new.txt', { method: 'PUT', body: 'x' })).status, 403);
    assert.equal((await dav(app, '/dav/New', { method: 'MKCOL' })).status, 403);

    await updatePermissions({ delete: false });
    assert.equal((await dav(app, '/dav/source.txt', { method: 'DELETE' })).status, 403);

    await updatePermissions({ move: false, rename: false });
    assert.equal((await dav(app, '/dav/source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/renamed.txt' }
    })).status, 403, 'MOVE requires at least one fine-grained move or rename permission');

    await updatePermissions({ move: true, rename: false });
    assert.equal((await dav(app, '/dav/source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/renamed.txt' }
    })).status, 403, 'same-parent MOVE specifically requires rename permission');

    await updatePermissions({ move: false, rename: true });
    assert.equal((await dav(app, '/dav/source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/Child/source.txt' }
    })).status, 403, 'cross-parent MOVE specifically requires move permission');

    await updatePermissions({ copy: false });
    assert.equal((await dav(app, '/dav/source.txt', {
        method: 'COPY', headers: { Destination: '/dav/copied.txt' }
    })).status, 403);

    await updatePermissions({ delete: false, move: true, rename: true });
    assert.equal((await dav(app, '/dav/source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/target.txt' }
    })).status, 403, 'overwriting an existing item requires delete permission');
});

test('the DAV dispatcher returns 405 when a method is admitted but has no handler', async t => {
    const { app } = await setup(t);
    const originalIncludes = Array.prototype.includes;
    Array.prototype.includes = function (searchElement, fromIndex) {
        const isDavMethodList = this.length === 8
            && this[0] === 'GET' && this[1] === 'HEAD' && this[2] === 'PROPFIND'
            && this[3] === 'PUT' && this[4] === 'DELETE' && this[5] === 'MKCOL'
            && this[6] === 'MOVE' && this[7] === 'COPY';
        if (isDavMethodList && searchElement === 'FUTURE-DAV-METHOD') return true;
        return originalIncludes.call(this, searchElement, fromIndex);
    };
    try {
        const response = await dav(app, '/dav/', { method: 'FUTURE-DAV-METHOD' });
        assert.equal(response.status, 405);
        assert.match(response.headers.get('allow') || '', /PROPFIND/);
    } finally {
        Array.prototype.includes = originalIncludes;
    }
});

test('local MOVE overwrites folder safely, rejects descendant cycles, and reports a deleted-name collision', async t => {
    const { app, userId, rootId } = await setup(t);
    const source = await createFolder(app.db, 'source-folder', rootId, userId);
    const destination = await createFolder(app.db, 'destination-folder', rootId, userId);
    const parent = await createFolder(app.db, 'parent', rootId, userId);
    const child = await createFolder(app.db, 'child', parent.id, userId);
    const stale = await createFolder(app.db, 'stale-name', rootId, userId);

    await add(app.db, userId, source.id, 'source-content', 'content.txt');
    await add(app.db, userId, destination.id, 'destination-content', 'old-content.txt');

    const overwrite = await dav(app, '/dav/source-folder/', {
        method: 'MOVE', headers: { Destination: '/dav/destination-folder/' }
    });
    assert.equal(overwrite.status, 204);
    const moved = await app.db.get('SELECT id, parent_id, name FROM folders WHERE id = ?', [source.id]);
    assert.deepEqual(moved, { id: source.id, parent_id: rootId, name: 'destination-folder' });
    const trashed = await app.db.get('SELECT is_deleted, name FROM folders WHERE id = ?', [destination.id]);
    assert.equal(trashed.is_deleted, 1);
    assert.match(trashed.name, /^destination-folder_deleted_/);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['destination-content'])).is_deleted, 1);

    const cycle = await dav(app, '/dav/parent/', {
        method: 'MOVE', headers: { Destination: '/dav/parent/child/renamed-parent/' }
    });
    assert.equal(cycle.status, 409, 'a folder cannot be moved into its descendant');

    await app.db.run('UPDATE folders SET is_deleted = 1 WHERE id = ?', [stale.id]);
    const collision = await dav(app, '/dav/parent/', {
        method: 'MOVE', headers: { Destination: '/dav/stale-name/' }
    });
    assert.equal(collision.status, 409, 'a soft-deleted unique folder name still conflicts until it is renamed');
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [parent.id])).name, 'parent');

    const folderToDelete = await createFolder(app.db, 'delete-local-folder', rootId, userId);
    const deleted = await dav(app, '/dav/delete-local-folder/', { method: 'DELETE' });
    assert.equal(deleted.status, 204);
    assert.equal((await app.db.get('SELECT is_deleted FROM folders WHERE id = ?', [folderToDelete.id])).is_deleted, 1);
});
