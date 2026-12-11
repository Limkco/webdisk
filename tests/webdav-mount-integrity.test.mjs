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

async function setup(t) {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: {
            defaultStorageId: 'remote',
            storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
                config: { endpoint: remote.endpoint } }]
        },
        users: [{ username: 'tester', password: 'password123', isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true, viewHidden: false } }]
    });
    t.after(() => app.d1.close());
    return { app, remote, userId: app.accounts.tester.id, rootId: app.accounts.tester.rootId };
}

async function addMount(app, name, mountPath) {
    const { id: userId, rootId } = app.accounts.tester;
    const folder = await createFolder(app.db, name, rootId, userId, 'remote');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['remote', mountPath, 'remote', folder.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [folder.id, userId, userId, folder.id, Date.now()]
    );
    return folder;
}

function wrapPrepare(app, predicate, wrapBound) {
    const originalPrepare = app.d1.prepare;
    app.d1.prepare = sql => {
        const statement = originalPrepare(sql);
        if (!predicate(String(sql))) return statement;
        const originalBind = statement.bind.bind(statement);
        statement.bind = (...params) => wrapBound(originalBind(...params), params);
        return statement;
    };
    return () => { app.d1.prepare = originalPrepare; };
}

test('mount ancestry corruption fails closed when the cached folder no longer reaches its alias', async t => {
    const { app, remote } = await setup(t);
    remote.directories.add('/library');
    const mount = await addMount(app, 'Mount', '/library');
    const child = await createFolder(app.db, 'Child', mount.id, app.accounts.tester.id, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/Child', child.id]);

    let intercepted = 0;
    const restore = wrapPrepare(app,
        sql => sql.includes('SELECT id, name, parent_id, mount_source_id, mount_path FROM folders WHERE id = ? AND user_id = ?'),
        (bound, params) => {
            if (String(params[0]) !== String(child.id)) return bound;
            return {
                ...bound,
                first: async () => {
                    intercepted++;
                    return { id: child.id, name: 'Child', parent_id: null, mount_source_id: null, mount_path: null };
                }
            };
        });
    try {
        const response = await dav(app, '/dav/Mount/Child/', { method: 'PROPFIND' });
        assert.equal(response.status, 403);
        assert.ok(intercepted > 0, 'the path resolver exercised the detached ancestry fixture');
    } finally {
        restore();
    }
});

test('a mount becoming hidden between path segments aborts traversal', async t => {
    const { app, remote } = await setup(t);
    remote.directories.add('/library');
    const mount = await addMount(app, 'Mount', '/library');
    await createFolder(app.db, 'Child', mount.id, app.accounts.tester.id, 'remote');

    let mountLookups = 0;
    const restore = wrapPrepare(app,
        sql => sql.includes('JOIN mount_aliases ma ON ma.alias_folder_id = ancestors.id'),
        (bound, params) => ({
            ...bound,
            first: async () => {
                const row = await bound.first();
                if (row && String(params[0]) === String(mount.id)) {
                    mountLookups++;
                    if (mountLookups >= 2) return { ...row, is_hidden: 1 };
                }
                return row;
            }
        }));
    try {
        const response = await dav(app, '/dav/Mount/Child/', { method: 'PROPFIND' });
        assert.equal(response.status, 404, `mount lookups: ${mountLookups}`);
        assert.ok(mountLookups >= 2, 'visibility was changed between the initial mount check and descent');
    } finally {
        restore();
    }
});

test('a corrupted root alias is rejected instead of exposing the DAV root', async t => {
    const { app, rootId } = await setup(t);
    const mount = await addMount(app, 'Mount', '/library');
    const alias = await app.db.get('SELECT id FROM mount_aliases WHERE mount_folder_id = ?', [mount.id]);
    await app.db.run('UPDATE mount_aliases SET alias_folder_id = ? WHERE id = ?', [rootId, alias.id]);

    const response = await dav(app, '/dav/', { method: 'PROPFIND' });
    assert.equal(response.status, 403);
});
