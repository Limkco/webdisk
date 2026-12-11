import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';
import { addVersion } from '../src/versions.js';
import {
    addFile, createFolder, deleteUserWithData, detachStorageMount, detachStorageMounts,
    ensureGlobalMountAliasesForUser, purgeWebDAVMirrorRecords, removeGlobalMountAliases,
    renameGlobalMountAliases
} from '../src/data.js';

const file = (message_id, fileName, file_id, overrides = {}) => ({
    message_id, fileName, mimetype: 'application/octet-stream', file_id,
    thumb_file_id: null, tg_message_id: null, date: Date.now(), size: 4, ...overrides
});
const add = (db, userId, folderId, id, name, key, storageId = null) => addFile(
    db, file(id, name, key), folderId, userId, 'webdav', storageId
);
function recordingStorage() {
    const calls = [];
    return {
        calls,
        async remove(files, folders, userId) {
            calls.push({ userId, files: files.map(row => row.file_id).filter(Boolean), folders: folders.map(row => row.mount_path).filter(Boolean) });
        }
    };
}

async function mountedUsers(t, names = ['owner', 'bob']) {
    const app = await createTestApp({
        config: {},
        users: names.map((username, index) => ({ username, password: 'password123', isAdmin: index === 0 }))
    });
    t.after(() => app.d1.close());
    return app;
}

async function createMount(db, owner, name = 'Remote', sourceId = 'source-a', { autoCreated = 0, path = '/remote' } = {}) {
    const mount = await createFolder(db, name, owner.rootId, owner.id, sourceId);
    await db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ?, mount_auto_created = ? WHERE id = ?',
        [sourceId, path, sourceId, autoCreated, mount.id]
    );
    return mount;
}

test('unmount removes only private versions and local mirror rows, retaining remote files and optionally the registry', async t => {
    const app = await mountedUsers(t);
    const owner = app.accounts.owner;
    const bob = app.accounts.bob;
    const mount = await createMount(app.db, owner, 'Auto mount', 'source-a', { autoCreated: 1 });
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 1);
    const mapping = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, bob.id]);
    const aliasId = mapping.alias_folder_id;
    await app.db.run('INSERT INTO storage_mount_roots (source_id, mount_folder_id, created_at) VALUES (?, ?, ?)', ['source-a', mount.id, Date.now()]);
    await app.db.run('INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)', [mount.id, bob.id, owner.id, Date.now()]);

    await add(app.db, owner.id, mount.id, 'owner-live', 'owner.txt', 'remote/owner.txt', 'source-a');
    await add(app.db, bob.id, aliasId, 'bob-live', 'bob.txt', 'remote/bob.txt');
    await addVersion(app.db, { messageId: 'owner-live', userId: owner.id, fileId: 'private/owner-version', storageType: 'webdav', storageId: 'source-a' });
    await addVersion(app.db, { messageId: 'bob-live', userId: bob.id, fileId: 'private/bob-version', storageType: 'webdav', storageId: 'source-a' });
    await addVersion(app.db, { messageId: 'bob-live', userId: bob.id, fileId: 'private/bob-legacy-version', storageType: 'webdav' });

    const storage = recordingStorage();
    const result = await detachStorageMount(app.db, mount.id, {
        storage, clearAutoCreated: false, preserveRegistry: true
    });
    assert.deepEqual(result, { success: true, removedMounts: [], unmountedMounts: ['Auto mount'] });
    const ownerRoot = await app.db.get('SELECT mount_source_id, mount_path, storage_id, mount_auto_created FROM folders WHERE id = ?', [mount.id]);
    assert.deepEqual(ownerRoot, { mount_source_id: null, mount_path: null, storage_id: null, mount_auto_created: 1 });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [aliasId])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['owner-live', 'bob-live'])).n, 0,
        'unmount removes local mirror rows for both users');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions')).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM mount_folder_hides WHERE mount_folder_id = ?', [mount.id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM storage_mount_roots WHERE source_id = ?', ['source-a'])).n, 1,
        'preserveRegistry keeps the source mount registry entry');
    assert.deepEqual(storage.calls.flatMap(call => call.files).sort(), [
        'private/bob-legacy-version', 'private/bob-version', 'private/owner-version'
    ]);
    assert.ok(!storage.calls.flatMap(call => call.files).includes('remote/owner.txt'));
    assert.ok(!storage.calls.flatMap(call => call.files).includes('remote/bob.txt'));

    const alreadyDetached = await detachStorageMount(app.db, mount.id, { storage });
    assert.deepEqual(alreadyDetached, { success: true, removedMounts: [], unmountedMounts: [] });

    const manualMount = await createMount(app.db, owner, 'Manual unmount', 'source-b', { autoCreated: 0 });
    assert.deepEqual(await detachStorageMount(app.db, manualMount.id, {
        storage, clearAutoCreated: false, preserveRegistry: true
    }), { success: true, removedMounts: [], unmountedMounts: ['Manual unmount'] });
});

test('global mount alias repair rebuilds stale rows and normalizes sanitized names and paths', async t => {
    const app = await mountedUsers(t);
    const owner = app.accounts.owner;
    const bob = app.accounts.bob;
    const mount = await createMount(app.db, owner, 'Remote', 'source-a', { path: null });
    await app.db.run('UPDATE users SET username = ? WHERE id = ?', ['  ', owner.id]);
    await app.db.run('UPDATE folders SET name = ?, mount_path = NULL WHERE id = ?', ['  ', mount.id]);

    const conflict = await createFolder(app.db, '挂载目录', bob.rootId, bob.id);
    const ownerConflict = await createFolder(app.db, '挂载目录 - 用户', bob.rootId, bob.id);
    const staleAlias = await createFolder(app.db, 'Old alias', bob.rootId, bob.id);
    await app.db.run(
        'UPDATE folders SET is_deleted = 1, deleted_at = ?, mount_source_id = ?, mount_path = ? WHERE id = ?',
        [Date.now(), 'stale-source', '/stale', staleAlias.id]
    );
    await app.db.run(
        'INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at) VALUES (?, ?, ?, ?, ?)',
        [mount.id, owner.id, bob.id, staleAlias.id, Date.now()]
    );

    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 1);
    const mapping = await app.db.get(
        'SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
        [mount.id, bob.id]
    );
    assert.notEqual(mapping.alias_folder_id, staleAlias.id);
    const alias = await app.db.get(
        'SELECT name, mount_source_id, mount_path, storage_id FROM folders WHERE id = ?',
        [mapping.alias_folder_id]
    );
    assert.deepEqual(alias, {
        name: '挂载目录 - 用户 (2)', mount_source_id: 'source-a', mount_path: '/', storage_id: null
    });
    assert.ok(conflict.id > 0);
    assert.ok(ownerConflict.id > 0);

    await app.db.run('UPDATE folders SET mount_path = ?, storage_id = ? WHERE id = ?', ['/stale', 'stale-source', mapping.alias_folder_id]);
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 0);
    assert.deepEqual(await app.db.get(
        'SELECT mount_source_id, mount_path, storage_id FROM folders WHERE id = ?',
        [mapping.alias_folder_id]
    ), { mount_source_id: 'source-a', mount_path: '/', storage_id: null });
    assert.deepEqual(await removeGlobalMountAliases(app.db, mount.id), { success: true, removedAliases: 1 });
});

test('global mount alias setup is a no-op when the account has no root folder', async () => {
    assert.equal(await ensureGlobalMountAliasesForUser({ async get() { return null; } }, 999), 0);
});

test('global mount alias creation reports missing IDs and rolls back a lost mapping', async () => {
    const mount = { id: 20, name: 'Remote', user_id: 1, mount_source_id: 'source-a', mount_path: '/remote', owner_name: 'owner' };
    const base = {
        async get(sql) {
            if (sql.includes('parent_id IS NULL')) return { id: 10 };
            if (sql.includes('SELECT 1 FROM folders')) return null;
            return null;
        },
        async all() { return [mount]; },
        async run() { return { meta: { last_row_id: 0, changes: 1 } }; }
    };
    await assert.rejects(ensureGlobalMountAliasesForUser(base, 2), /创建全局挂载目录别名失败/);

    let removedFolders = 0;
    const lostMapping = {
        ...base,
        async run(sql) {
            if (sql.startsWith('INSERT INTO folders')) return { meta: { last_row_id: 99, changes: 1 } };
            if (sql.startsWith('DELETE FROM folders')) {
                removedFolders++;
                if (removedFolders === 2) throw new Error('best-effort cleanup failed');
            }
            return { meta: { changes: 1 } };
        }
    };
    await assert.rejects(ensureGlobalMountAliasesForUser(lostMapping, 2), /映射未能写入/);
    assert.equal(removedFolders, 2, 'the alias row is cleaned in both the mismatch path and catch rollback');
});

test('global mount alias setup stops when every generated name remains occupied', async () => {
    let nameLookups = 0;
    const db = {
        async get(sql) {
            if (sql.includes('parent_id IS NULL')) return { id: 10 };
            if (sql.includes('SELECT 1 FROM folders')) {
                nameLookups++;
                return { exists: 1 };
            }
            return null;
        },
        async all() {
            return [{ id: 20, name: 'Remote', user_id: 1, mount_source_id: 'source-a', mount_path: '/', owner_name: 'owner' }];
        },
        async run() { return { meta: { changes: 1 } }; }
    };
    await assert.rejects(ensureGlobalMountAliasesForUser(db, 2), /无法为全局挂载目录生成唯一名称/);
    assert.ok(nameLookups > 1000);
});

test('storage-source removal deletes auto-created mount roots but preserves manually created directories', async t => {
    const app = await mountedUsers(t, ['owner']);
    const owner = app.accounts.owner;
    const auto = await createMount(app.db, owner, 'Auto', 'source-a', { autoCreated: 1 });
    const manual = await createMount(app.db, owner, 'Manual', 'source-a', { autoCreated: 0 });
    const storage = recordingStorage();
    const result = await detachStorageMounts(app.db, 'source-a', { storage, clearAutoCreated: true });
    assert.deepEqual(result, { success: true, removedMounts: ['Auto'], unmountedMounts: ['Manual'] });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [auto.id])).n, 0);
    assert.deepEqual(await app.db.get('SELECT mount_source_id, mount_path, storage_id, mount_auto_created FROM folders WHERE id = ?', [manual.id]), {
        mount_source_id: null, mount_path: null, storage_id: null, mount_auto_created: 0
    });
});

test('mount detachment skips stale aliases safely and rejects nested mounts before changing metadata', async t => {
    const app = await mountedUsers(t, ['owner', 'bob', 'carol']);
    const owner = app.accounts.owner;
    const mount = await createMount(app.db, owner, 'Recoverable', 'source-a');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, owner.id), 0);
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, app.accounts.bob.id), 1);
    await app.db.run(
        'INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at) VALUES (?, ?, ?, ?, ?)',
        [mount.id, owner.id, app.accounts.carol.id, 999999, Date.now()]
    );
    assert.deepEqual(await detachStorageMounts(app.db, 'source-a', { preflightOnly: true }), { success: true, checkedMounts: 1 });
    assert.deepEqual(await detachStorageMounts(app.db, 'source-a', { storage: recordingStorage() }), {
        success: true, removedMounts: [], unmountedMounts: ['Recoverable']
    });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])).n, 0,
        'dangling aliases are removed even when their folder row no longer exists');

    const nestedApp = await mountedUsers(t, ['owner']);
    const nestedOwner = nestedApp.accounts.owner;
    const rootMount = await createMount(nestedApp.db, nestedOwner, 'Root mount', 'source-a');
    const nested = await createFolder(nestedApp.db, 'Nested mount', rootMount.id, nestedOwner.id, 'source-b');
    await nestedApp.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['source-b', '/nested', 'source-b', nested.id]
    );
    await ensureGlobalMountAliasesForUser(nestedApp.db, nestedOwner.id);
    await assert.rejects(detachStorageMounts(nestedApp.db, 'source-a'), /仍有嵌套挂载/);
    assert.equal((await nestedApp.db.get('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?) AND mount_source_id IS NOT NULL', [rootMount.id, nested.id])).n, 2,
        'the rejected preflight leaves both mount roots intact');
});

test('mount detachment ignores duplicate stale mapping keys during preflight', async () => {
    const mapping = { user_id: 1, alias_folder_id: 999 };
    const root = { id: 10, user_id: 1, name: 'Remote', mount_auto_created: 0 };
    const db = {
        async all(sql) {
            if (sql.includes('SELECT user_id, alias_folder_id FROM mount_aliases')) return [mapping, { ...mapping }];
            if (sql.includes('SELECT f.id, f.user_id, f.name, f.mount_auto_created')) return [root];
            return [];
        },
        async get() { return null; },
        async run() { return { meta: { changes: 1 } }; }
    };
    assert.deepEqual(await detachStorageMounts(db, 'source-a', { preflightOnly: true }), {
        success: true, checkedMounts: 1
    });
});

test('global mount rename resolves all user conflicts, and removal cleans stale aliases without deleting live remote content', async t => {
    const app = await mountedUsers(t, ['owner', 'bob', 'carol']);
    const owner = app.accounts.owner;
    const bob = app.accounts.bob;
    const carol = app.accounts.carol;
    const mount = await createMount(app.db, owner, 'Remote', 'source-a');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 1);
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, bob.id]);

    for (const parentId of [owner.rootId, app.accounts.bob.rootId]) {
        await createFolder(app.db, 'Next', parentId, parentId === owner.rootId ? owner.id : bob.id);
        await createFolder(app.db, 'Next - owner', parentId, parentId === owner.rootId ? owner.id : bob.id);
        await createFolder(app.db, 'Next - owner (2)', parentId, parentId === owner.rootId ? owner.id : bob.id);
    }
    await app.db.run(
        'INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at) VALUES (?, ?, ?, ?, ?)',
        [mount.id, owner.id, carol.id, 999999, Date.now()]
    );
    await assert.rejects(renameGlobalMountAliases(app.db, mount.id, '  '), /挂载目录名称无效/);
    await assert.rejects(renameGlobalMountAliases(app.db, 999999, 'New'), /挂载目录不存在/);
    assert.deepEqual(await renameGlobalMountAliases(app.db, mount.id, 'Next'), { success: true, aliasesRenamed: 2 });
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [mount.id])).name, 'Next - owner (3)');
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [alias.alias_folder_id])).name, 'Next - owner (3)');

    await add(app.db, owner.id, mount.id, 'owner-live-file', 'live.txt', 'remote/live.txt', 'source-a');
    await add(app.db, bob.id, alias.alias_folder_id, 'bob-live-file', 'live.txt', 'remote/live.txt');
    await addVersion(app.db, { messageId: 'bob-live-file', userId: bob.id, fileId: 'private/bob-version', storageType: 'webdav', storageId: 'source-a' });
    await app.db.run('INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)', [mount.id, bob.id, owner.id, Date.now()]);
    await app.db.run('INSERT INTO storage_mount_roots (source_id, mount_folder_id, created_at) VALUES (?, ?, ?)', ['source-a', mount.id, Date.now()]);
    const storage = recordingStorage();

    assert.deepEqual(await removeGlobalMountAliases(app.db, mount.id, { storage }), { success: true, removedAliases: 2 });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [alias.alias_folder_id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['bob-live-file'])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['owner-live-file'])).n, 1,
        'the owner root is not treated as a removable alias');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM mount_aliases WHERE mount_folder_id = ?', [mount.id])).n, 0,
        'stale and live alias mappings are both removed');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM mount_folder_hides WHERE mount_folder_id = ?', [mount.id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM storage_mount_roots WHERE mount_folder_id = ?', [mount.id])).n, 0);
    assert.deepEqual(storage.calls.flatMap(call => call.files), ['private/bob-version']);
    assert.ok(!storage.calls.flatMap(call => call.files).includes('remote/live.txt'));
});

test('global mount rename stops after the bounded suffix search and tolerates missing owners', async () => {
    let conflictLookups = 0;
    const db = {
        async get(sql) {
            if (sql.includes('mount_source_id IS NOT NULL')) return { id: 1, user_id: 7, parent_id: 2 };
            if (sql.includes('FROM users')) return null;
            if (sql.includes('SELECT id, parent_id FROM folders')) return { id: 1, parent_id: 2 };
            if (sql.includes('SELECT 1 FROM folders WHERE parent_id IS ?')) {
                conflictLookups++;
                return { exists: 1 };
            }
            return null;
        },
        async all(sql) {
            if (sql.includes('FROM mount_aliases')) return [{ user_id: 7, alias_folder_id: 1 }];
            return [];
        },
        async run() { return { meta: { changes: 1 } }; }
    };
    await assert.rejects(renameGlobalMountAliases(db, 1, 'Target'), /无法为全局挂载目录生成唯一名称/);
    assert.ok(conflictLookups > 1000, 'the retry bound is reached instead of looping forever');
});

test('deleting a mount owner account removes aliases and private versions but never remote live objects', async t => {
    const app = await mountedUsers(t);
    const owner = app.accounts.owner;
    const bob = app.accounts.bob;
    await assert.rejects(deleteUserWithData({ async get() { return { username: 'AdMiN' }; } }, null, 1), /不能删除默认管理员账号/);
    const mount = await createMount(app.db, owner, 'Shared', 'source-a');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 1);
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, bob.id]);
    const local = await createFolder(app.db, 'Personal', owner.rootId, owner.id);
    await add(app.db, owner.id, local.id, 'owner-private-file', 'private.txt', 'owned/private.txt');
    await add(app.db, owner.id, mount.id, 'owner-mounted-file', 'remote.txt', 'remote/owner.txt', 'source-a');
    await add(app.db, bob.id, alias.alias_folder_id, 'bob-mounted-file', 'remote.txt', 'remote/bob.txt');
    await addVersion(app.db, { messageId: 'owner-mounted-file', userId: owner.id, fileId: 'versions/owner', storageType: 'webdav', storageId: 'source-a' });
    await addVersion(app.db, { messageId: 'bob-mounted-file', userId: bob.id, fileId: 'versions/bob', storageType: 'webdav', storageId: 'source-a' });

    const storage = recordingStorage();
    await assert.rejects(deleteUserWithData(app.db, storage, 999999), /用户不存在/);
    const result = await deleteUserWithData(app.db, storage, owner.id);
    assert.deepEqual(result, { success: true, deletedFiles: 2, deletedFolders: 3 });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM users WHERE id = ?', [owner.id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [alias.alias_folder_id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['owner-mounted-file', 'bob-mounted-file'])).n, 0);
    const deletedRemote = storage.calls.flatMap(call => call.files);
    assert.ok(deletedRemote.includes('owned/private.txt'));
    assert.ok(deletedRemote.includes('versions/owner'));
    assert.ok(deletedRemote.includes('versions/bob'));
    assert.ok(!deletedRemote.includes('remote/owner.txt'));
    assert.ok(!deletedRemote.includes('remote/bob.txt'));
    assert.deepEqual(await deleteUserWithData(app.db, storage, bob.id), {
        success: true, deletedFiles: 0, deletedFolders: 1
    });
});

test('purgeWebDAVMirrorRecords handles inherited ownership, path-prefix filtering, versions, and safe no-op inputs', async t => {
    const app = await mountedUsers(t);
    const owner = app.accounts.owner;
    const bob = app.accounts.bob;
    assert.deepEqual(await purgeWebDAVMirrorRecords(app.db, '', ['remote/a'], ['/remote']), { files: 0, folders: 0 });
    const mount = await createMount(app.db, owner, 'Remote', 'source-a');
    assert.equal(await ensureGlobalMountAliasesForUser(app.db, bob.id), 1);
    const alias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, bob.id]);

    const ownerSub = await createFolder(app.db, 'Sub', mount.id, owner.id, 'source-a');
    const bobSub = await createFolder(app.db, 'Sub', alias.alias_folder_id, bob.id, 'source-a');
    const nearMiss = await createFolder(app.db, 'Submarine', mount.id, owner.id, 'source-a');
    const nestedOtherSource = await createFolder(app.db, 'Other source', ownerSub.id, owner.id, 'source-b');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id IN (?, ?)', ['/remote/sub', ownerSub.id, bobSub.id]);
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/remote/submarine', nearMiss.id]);

    await add(app.db, owner.id, mount.id, 'mirror-owner', 'a.txt', 'remote/a.txt', 'source-a');
    await add(app.db, bob.id, alias.alias_folder_id, 'mirror-bob', 'a.txt', 'remote/a.txt');
    const outside = await createFolder(app.db, 'Outside', app.accounts.bob.rootId, bob.id);
    await add(app.db, bob.id, outside.id, 'mirror-outside', 'a.txt', 'remote/a.txt');
    await add(app.db, owner.id, ownerSub.id, 'nested-owner', 'nested.txt', 'remote/sub/nested.txt');
    await add(app.db, bob.id, bobSub.id, 'nested-bob', 'nested.txt', 'remote/sub/nested.txt');
    await add(app.db, owner.id, nestedOtherSource.id, 'nested-source-b', 'other.txt', 'remote/sub/other.txt');
    await add(app.db, owner.id, nearMiss.id, 'near-miss-file', 'near.txt', 'remote/submarine/near.txt');
    await add(app.db, bob.id, outside.id, 'different-source-file', 'other.txt', 'remote/a.txt', 'source-b');
    await addVersion(app.db, { messageId: 'mirror-bob', userId: bob.id, fileId: 'private/bob-version', storageType: 'webdav', storageId: 'source-a' });

    const storage = recordingStorage();
    const result = await purgeWebDAVMirrorRecords(
        app.db, 'source-a', ['remote/a.txt', 'remote/a.txt', '../unsafe'], ['/remote/sub', '/%2e%2e/unsafe'], { storage }
    );
    assert.deepEqual(result, { files: 4, folders: 2 });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['mirror-owner', 'mirror-bob'])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)', ['nested-owner', 'nested-bob'])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['mirror-outside'])).n, 1,
        'same key outside the mounted tree is not attributed to this source');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['near-miss-file'])).n, 1,
        'prefix matching does not confuse /remote/sub with /remote/submarine');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['nested-source-b'])).n, 1,
        'an inherited legacy row is attributed to its nearest source marker, not any matching ancestor');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['different-source-file'])).n, 1);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id IN (?, ?)', [ownerSub.id, bobSub.id])).n, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [nearMiss.id])).n, 1);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', ['mirror-bob'])).n, 0);
    assert.deepEqual(storage.calls.flatMap(call => call.files), ['private/bob-version']);
    assert.ok(!storage.calls.flatMap(call => call.files).some(key => key.startsWith('remote/')));
});
