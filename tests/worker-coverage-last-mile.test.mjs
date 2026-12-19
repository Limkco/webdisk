import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import Database from '../src/database.js';
import { addFile, createFolder } from '../src/data.js';
import { addVersion } from '../src/versions.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const validWebDAVConfig = endpoint => ({ endpoint, username: '', password: '' });

async function createMountedRoot(app, sourceId, path = '/library', name = 'Mount root') {
    const folder = await createFolder(app.db, name, app.accounts.tester.rootId, app.accounts.tester.id);
    const response = await app.json('/api/admin/mount', { folderId: folder.id, sourceId, path });
    assert.equal(response.status, 200, await response.clone().text());
    return folder;
}

test('maintenance surfaces terminal KV failures, catches admin failures, and keeps the no-assets 404 fallback', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    await app.kv.put('last_maintenance_at', '0');

    const originalPut = app.kv.put.bind(app.kv);
    const originalError = console.error;
    const errors = [];
    let maintenanceWrites = 0;
    app.kv.put = async (key, value) => {
        if (key === 'last_maintenance_at') {
            maintenanceWrites++;
            throw new Error(maintenanceWrites === 1 ? 'maintenance marker unavailable' : '');
        }
        return originalPut(key, value);
    };
    console.error = (...args) => errors.push(args);
    try {
        const publicResponse = await app.anonymous('/api/public/share/no-such-share');
        assert.equal(publicResponse.status, 404);
        await app.settle();
        assert.ok(errors.some(args => args[0] === '[Background] 维护任务失败:'
            && /maintenance marker unavailable/.test(args[1]?.message)));

        const adminResponse = await app.json('/api/admin/maintenance', {});
        assert.equal(adminResponse.status, 500);
        assert.equal((await adminResponse.json()).message, '维护任务失败');

        app.env.ASSETS = undefined;
        const missing = await app.request('/this-route-does-not-exist');
        assert.equal(missing.status, 404);
        assert.equal(await missing.text(), 'Not Found');
        await app.settle();
    } finally {
        app.kv.put = originalPut;
        console.error = originalError;
    }
});

test('trash emptying denies an authenticated user without delete permission', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, delete: false, storageManage: false }
    }] });
    t.after(() => app.d1.close());

    const response = await app.json('/api/trash/empty', {});
    assert.equal(response.status, 403);
    assert.equal((await response.json()).message, '当前账号没有删除权限');
});

test('scheduled cleanup logs token and audit failures and uses the default trash retention window', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        storageMode: 'webdav', webdav: validWebDAVConfig(remote.endpoint)
    }, env: { TRASH_RETENTION_DAYS: '0' } });
    t.after(() => app.d1.close());

    const originalRun = Database.prototype.run;
    const originalError = console.error;
    const errors = [];
    let tokenFailureSeen = false;
    let auditFailureSeen = false;
    Database.prototype.run = async function (sql, params) {
        const statement = String(sql);
        if (!tokenFailureSeen && /DELETE FROM auth_tokens WHERE expires_at/i.test(statement)) {
            tokenFailureSeen = true;
            throw new Error('cron token cleanup unavailable');
        }
        if (!auditFailureSeen && /DELETE FROM audit_logs WHERE created_at/i.test(statement)) {
            auditFailureSeen = true;
            throw new Error('cron audit cleanup unavailable');
        }
        return originalRun.call(this, sql, params);
    };
    console.error = (...args) => errors.push(args);
    try {
        const tasks = [];
        await worker.scheduled({ cron: '0 0 * * *' }, app.env, {
            waitUntil(promise) { tasks.push(Promise.resolve(promise)); }
        });
        await Promise.all(tasks);
        assert.equal(tasks.length, 5, 'Cron schedules automatic-backup and WebDAV save-recovery work');
    } finally {
        Database.prototype.run = originalRun;
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === '[Cron] Token 清理失败:'
        && /cron token cleanup unavailable/.test(args[1]?.message)));
    assert.ok(errors.some(args => args[0] === '[Cron] 审计/统计清理失败:'
        && /cron audit cleanup unavailable/.test(args[1]?.message)));
});

test('storage source save and mount rename cover validation, rollback, and malformed mount ownership paths', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
                config: validWebDAVConfig(remote.endpoint) },
            { id: 'other', type: 'webdav', name: 'Other', enabled: true,
                config: validWebDAVConfig(remote.endpoint) }
        ]
    } });
    t.after(() => app.d1.close());

    const save = body => app.json('/api/admin/storages', body);
    assert.equal((await save({ type: 'unknown' })).status, 400);
    assert.equal((await save({ id: 'missing', type: 'webdav' })).status, 404);
    assert.equal((await save({ id: 'remote', type: 'webdav', mountFolderId: 'bad', mountFolderName: 'New' })).status, 400);

    const mount = await createMountedRoot(app, 'remote');
    const invalidRename = await save({ id: 'remote', type: 'webdav', mountFolderId: mount.id, mountFolderName: '' });
    assert.equal(invalidRename.status, 400);
    const conflictFolder = await createFolder(app.db, 'Already used', app.accounts.tester.rootId, app.accounts.tester.id);
    const duplicateRename = await save({ id: 'remote', type: 'webdav', mountFolderId: mount.id, mountFolderName: 'Already used' });
    assert.equal(duplicateRename.status, 409);

    const saved = await save({ id: 'remote', type: 'webdav', name: 'Remote renamed', mountFolderId: mount.id,
        mountFolderName: 'Mount renamed', config: { password: '' } });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal((await saved.json()).renamedMount.name, 'Mount renamed');

    const invalidMountRename = await app.json('/api/admin/mount/rename', { folderId: 'bad', name: 'x' });
    assert.equal(invalidMountRename.status, 400);
    const notMount = await app.json('/api/admin/mount/rename', { folderId: conflictFolder.id, name: 'x' });
    assert.equal(notMount.status, 404);

    const invalidStorageSource = await app.json('/api/admin/mount', { folderId: conflictFolder.id, sourceId: 'removed', path: '/library' });
    assert.equal(invalidStorageSource.status, 400);
    const otherSource = await app.json('/api/admin/mount', { folderId: mount.id, sourceId: 'removed', path: '/library' });
    assert.equal(otherSource.status, 400, 'an unknown replacement source is rejected before changing the existing root');
    const conflictingSource = await app.json('/api/admin/mount', { folderId: mount.id, sourceId: 'other', path: '/library' });
    assert.equal(conflictingSource.status, 409, 'a configured mount root cannot silently switch to a different source');

    const failingFolder = await createFolder(app.db, 'Lease metadata failure', app.accounts.tester.rootId, app.accounts.tester.id);
    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ? AND user_id = ?')) {
            throw new Error('mount metadata unavailable');
        }
        return originalRun.call(this, sql, params);
    };
    try {
        const failed = await app.json('/api/admin/mount', { folderId: failingFolder.id, sourceId: 'other', path: '/library' });
        assert.equal(failed.status, 502);
        assert.match((await failed.json()).message, /mount metadata unavailable/);
        assert.equal(await app.db.get('SELECT source_id FROM storage_mount_roots WHERE source_id = ?', ['other']), null,
            'failed metadata updates release the lease');
    } finally {
        Database.prototype.run = originalRun;
    }

    const orphanMount = await createFolder(app.db, 'Orphan mount metadata', app.accounts.tester.rootId, app.accounts.tester.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', orphanMount.id]);
    const editOrphan = await save({ id: 'remote', type: 'webdav', mountFolderId: orphanMount.id, mountFolderName: 'Orphan renamed' });
    assert.equal(editOrphan.status, 403);
    const renameOrphan = await app.json('/api/admin/mount/rename', { folderId: orphanMount.id, name: 'Orphan renamed' });
    assert.equal(renameOrphan.status, 403);
});

test('new WebDAV sources roll back empty roots for invalid, reserved, remote, and database-failing mounts', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const base = { type: 'webdav', config: validWebDAVConfig(remote.endpoint) };

    const invalidName = await app.json('/api/admin/storages', { ...base, mountFolder: '\u0000' });
    assert.equal(invalidName.status, 400);
    assert.match((await invalidName.json()).message, /挂载目录名称无效/);

    const invalidPath = await app.json('/api/admin/storages', { ...base, mountFolder: 'Invalid path', mountPath: '/../escape' });
    assert.equal(invalidPath.status, 400);
    assert.match((await invalidPath.json()).message, /挂载路径不合法/);

    const reserved = await app.json('/api/admin/storages', { ...base, mountFolder: 'Reserved path', mountPath: '/.webdisk-trash' });
    assert.equal(reserved.status, 400);
    assert.match((await reserved.json()).message, /系统保留目录/);

    remote.failNext('PROPFIND', '/offline', 503, 'remote listing offline');
    const unreachable = await app.json('/api/admin/storages', { ...base, mountFolder: 'Remote failure', mountPath: '/offline' });
    assert.equal(unreachable.status, 400);
    assert.match((await unreachable.json()).message, /无法读取 WebDAV 目录 \/offline/);

    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('INSERT INTO folders')
            && params?.[0] === 'Insert failure') throw new Error('simulated mount-folder insert failure');
        return originalRun.call(this, sql, params);
    };
    try {
        const failedCreate = await app.json('/api/admin/storages', { ...base, mountFolder: 'Insert failure' });
        assert.equal(failedCreate.status, 400);
        assert.match((await failedCreate.json()).message, /simulated mount-folder insert failure/);
    } finally {
        Database.prototype.run = originalRun;
    }

    const rootQueries = [];
    const originalGet = Database.prototype.get;
    Database.prototype.get = async function (sql, params) {
        if (String(sql).includes('SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND is_deleted = 0 ORDER BY id LIMIT 1')) {
            rootQueries.push(sql);
            return null;
        }
        return originalGet.call(this, sql, params);
    };
    try {
        const noRoot = await app.json('/api/admin/storages', { ...base, mountFolder: 'No root' });
        assert.equal(noRoot.status, 400);
        assert.match((await noRoot.json()).message, /找不到你的根目录/);
    } finally {
        Database.prototype.get = originalGet;
    }
    assert.equal(rootQueries.length, 1);
});

test('adding a source with an already registered mount root refuses to create a second root', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const stableId = 'webdav-abcdef12';
    const existingRoot = await createFolder(app.db, 'Existing duplicate root', app.accounts.tester.rootId, app.accounts.tester.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', [stableId, '/library', existingRoot.id]);

    const originalRandomUUID = globalThis.crypto.randomUUID;
    globalThis.crypto.randomUUID = () => 'abcdef12-0000-4000-8000-000000000000';
    try {
        const response = await app.json('/api/admin/storages', {
            type: 'webdav', config: validWebDAVConfig(remote.endpoint), mountFolder: 'Second root'
        });
        assert.equal(response.status, 409);
        assert.match((await response.json()).message, /已经存在配置挂载目录/);
    } finally {
        globalThis.crypto.randomUUID = originalRandomUUID;
    }
});

test('disabling a source reports a reservation owned by another in-flight update', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const now = Date.now();
    await app.db.run(
        'INSERT INTO storage_mount_roots (source_id, mount_folder_id, created_at, lease_until, lease_token) VALUES (?, ?, ?, ?, ?)',
        ['remote', -987654, now, now + 60_000, 'held-by-another-request']
    );
    const response = await app.json('/api/admin/storages/update', { id: 'remote', enabled: false });
    assert.equal(response.status, 409);
    assert.match((await response.json()).message, /另一个挂载配置正在进行/);
});

test('recording status and history-clearing errors are reported without breaking the route', async t => {
    const app = await createTestApp({ config: { auditLogEnabled: false } });
    t.after(() => app.d1.close());
    const originalGet = Database.prototype.get;
    const originalRun = Database.prototype.run;
    const originalWarn = console.warn;
    const warnings = [];
    Database.prototype.get = async function (sql, params) {
        if (String(sql).includes('SELECT COUNT(*) AS n FROM audit_logs')) throw new Error('recording count failed');
        return originalGet.call(this, sql, params);
    };
    Database.prototype.run = async function (sql, params) {
        if (String(sql) === 'DELETE FROM audit_logs') throw new Error('recording purge failed');
        return originalRun.call(this, sql, params);
    };
    console.warn = (...args) => warnings.push(args);
    try {
        const state = await app.request('/api/admin/recording');
        assert.equal(state.status, 200);
        assert.deepEqual((await state.json()).counts, {});

        const toggled = await app.json('/api/admin/recording', { flag: 'auditLogEnabled', enabled: false });
        assert.equal(toggled.status, 200);
        assert.ok(warnings.some(args => args[0] === '读取记录类统计失败:' && /recording count failed/.test(args[1])));
        assert.ok(warnings.some(args => args[0] === '[auditLogEnabled] 清空历史失败:' && /recording purge failed/.test(args[1])));
    } finally {
        Database.prototype.get = originalGet;
        Database.prototype.run = originalRun;
        console.warn = originalWarn;
    }
});

test('mounted file move rewrites mirrors for other users and resolves legacy rows by their alias source', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    }, users: [
        { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
        { username: 'viewer', password: 'password123', isAdmin: false, session: 'viewer-token' }
    ] });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const viewerId = app.accounts.viewer.id;
    const viewerAlias = await app.db.get('SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, viewerId]);
    assert.ok(viewerAlias);
    const destinationResult = await app.json('/api/folder/create', {
        name: 'Destination', parentId: app.encryptId(mount.id)
    });
    assert.equal(destinationResult.status, 200);
    const destinationId = (await destinationResult.json()).folder.id;

    const fileId = 'library/move-me.txt';
    remote.objects.set(`/${fileId}`, Buffer.from('move me'));
    await addFile(app.db, {
        message_id: 'move-primary-row', fileName: 'move-me.txt', mimetype: 'text/plain',
        file_id: fileId, date: Date.now(), size: 7
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await addFile(app.db, {
        message_id: 'move-alias-row', fileName: 'move-me.txt', mimetype: 'text/plain',
        file_id: fileId, date: Date.now(), size: 7
    }, viewerAlias.alias_folder_id, viewerId, 'webdav', 'remote');
    await addFile(app.db, {
        message_id: 'move-legacy-alias-row', fileName: 'move-me.txt', mimetype: 'text/plain',
        file_id: fileId, date: Date.now(), size: 7
    }, viewerAlias.alias_folder_id, viewerId, 'webdav', null);

    const moved = await app.json('/api/move', {
        files: ['move-primary-row'], folders: [], targetFolderId: app.encryptId(destinationId), conflictMode: 'rename'
    });
    assert.equal(moved.status, 200, await moved.clone().text());
    for (const messageId of ['move-alias-row', 'move-legacy-alias-row']) {
        assert.deepEqual(await app.db.get('SELECT file_id, storage_id FROM files WHERE message_id = ?', [messageId]), {
            file_id: 'library/Destination/move-me.txt', storage_id: 'remote'
        });
    }
});

test('mounted trash restoration chooses the remote alias path for a metadata-only file', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const fileName = 'empty-version.txt';
    await addFile(app.db, {
        message_id: 'mounted-empty-version', fileName, mimetype: 'text/plain', file_id: '',
        date: Date.now(), size: 0
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    const versionKey = '.webdisk-versions/1/mounted-empty-version/previous';
    remote.objects.set(`/${versionKey}`, Buffer.from('restored value'));
    const version = await addVersion(app.db, {
        messageId: 'mounted-empty-version', userId: app.accounts.tester.id, fileId: versionKey,
        storageType: 'webdav', storageId: 'remote', size: 14
    });

    const response = await app.json('/api/file/version/restore', { messageId: 'mounted-empty-version', versionId: version.id });
    assert.equal(response.status, 200, await response.clone().text());
    const updated = await app.db.get('SELECT file_id, size, storage_id FROM files WHERE message_id = ?', ['mounted-empty-version']);
    assert.deepEqual(updated, { file_id: 'library/empty-version.txt', size: 14, storage_id: 'remote' });
    assert.equal(remote.objects.get('/library/empty-version.txt').toString(), 'restored value');
    assert.equal(remote.objects.has(`/${versionKey}`), false);
});

test('mounted upload removes the stale remote key when an adapter returns a replacement key', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const oldKey = 'library/replaced-key.txt';
    remote.objects.set(`/${oldKey}`, Buffer.from('old contents'));
    await addFile(app.db, {
        message_id: 'replacement-key-row', fileName: 'replaced-key.txt', mimetype: 'text/plain',
        file_id: oldKey, date: Date.now(), size: 12
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');

    const originalPut = WebDAVStorage.prototype.putObject;
    const originalRemove = WebDAVStorage.prototype.remove;
    const removed = [];
    WebDAVStorage.prototype.putObject = async function (...args) {
        const result = await originalPut.apply(this, args);
        return { ...result, fileId: `${result.fileId}/adapter-replacement` };
    };
    WebDAVStorage.prototype.remove = async function (files) {
        removed.push(...files.map(file => file.file_id));
        return { success: true };
    };
    try {
        const uploaded = await app.upload([{ name: 'replaced-key.txt', content: 'new contents' }], 'overwrite', { folderId: mount.id });
        assert.equal(uploaded.status, 200, await uploaded.clone().text());
        assert.equal((await uploaded.json()).success, true);
    } finally {
        WebDAVStorage.prototype.putObject = originalPut;
        WebDAVStorage.prototype.remove = originalRemove;
    }
    assert.ok(removed.includes(oldKey));
    assert.equal((await app.db.get('SELECT file_id FROM files WHERE message_id = ?', ['replacement-key-row'])).file_id,
        `${oldKey}/adapter-replacement`);
});

test('global mount-root deletion reaches the root-specific denial when a stale preflight omits mount metadata', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const originalGet = Database.prototype.get;
    const originalAll = Database.prototype.all;
    Database.prototype.get = async function (sql, params) {
        const statement = String(sql);
        const row = await originalGet.call(this, sql, params);
        if (row && statement.includes('SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount')
            && params?.includes(mount.id)) return { ...row, mount_source_id: null };
        return row;
    };
    Database.prototype.all = async function (sql, params) {
        const rows = await originalAll.call(this, sql, params);
        if (String(sql).includes('SELECT id, parent_id, name, storage_id, mount_source_id, mount_path')
            && params?.includes(mount.id)) return rows.map(row => row.id === mount.id ? { ...row, mount_source_id: null } : row);
        return rows;
    };
    try {
        const response = await app.json('/api/delete', { files: [], folders: [mount.id] });
        assert.equal(response.status, 409);
        assert.equal((await response.json()).message, '不能删除全局挂载入口，请使用管理员的解除挂载功能');
    } finally {
        Database.prototype.get = originalGet;
        Database.prototype.all = originalAll;
    }
});

test('mounted delete refuses a corrupted mirror rooted at the WebDAV source root', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const corruptedMirror = await createFolder(app.db, 'Corrupted root mirror', mount.id, app.accounts.tester.id, 'remote');
    await app.db.run('UPDATE folders SET storage_id = ?, mount_path = ? WHERE id = ?', ['remote', '/', corruptedMirror.id]);

    const response = await app.json('/api/delete', { files: [], folders: [corruptedMirror.id] });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /不能通过删除操作清空 WebDAV 源根目录/);
});

test('malformed mount roots exercise WebDAV move root-source guards while preserving route denial for mismatches', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: validWebDAVConfig(remote.endpoint) },
            { id: 'other', type: 'webdav', name: 'Other', enabled: true, config: validWebDAVConfig(remote.endpoint) }
        ]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const destinationResult = await app.json('/api/folder/create', { name: 'Destination', parentId: app.encryptId(mount.id) });
    assert.equal(destinationResult.status, 200);
    const destinationId = (await destinationResult.json()).folder.id;

    const mismatched = await createFolder(app.db, 'Orphan mount other-source', app.accounts.tester.rootId, app.accounts.tester.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['other', '/library', mismatched.id]);
    const rejected = await app.json('/api/move', {
        files: [], folders: [mismatched.id], targetFolderId: app.encryptId(destinationId)
    });
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).message, /挂载目录.*不属于同一个存储源/);

    const sameSource = await createFolder(app.db, 'Orphan mount same-source', app.accounts.tester.rootId, app.accounts.tester.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', sameSource.id]);
    const noOp = await app.json('/api/move', {
        files: [], folders: [sameSource.id], targetFolderId: app.encryptId(destinationId)
    });
    assert.equal(noOp.status, 200, await noOp.clone().text());
});

test('trash restoration uses a generic response for an exception with no message', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    await addFile(app.db, {
        message_id: 'empty-error-restore-row', fileName: 'empty-error.txt', mimetype: 'text/plain',
        file_id: '', date: Date.now(), size: 0
    }, app.accounts.tester.rootId, app.accounts.tester.id, 'local', null);
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'empty-error-restore-row']);

    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ?')) {
            throw new Error('');
        }
        return originalRun.call(this, sql, params);
    };
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['empty-error-restore-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '还原失败');
    } finally {
        Database.prototype.run = originalRun;
    }
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['empty-error-restore-row'])).is_deleted, 1);
});

test('trash restoration leaves stale WebDAV metadata retryable when its source is no longer configured', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const folder = await createFolder(app.db, 'Stale source folder', app.accounts.tester.rootId,
        app.accounts.tester.id, 'removed-source');
    const trashKey = '.webdisk-trash/stale-source';
    remote.objects.set(`/${trashKey}`, Buffer.from('still in trash'));
    await addFile(app.db, {
        message_id: 'stale-source-trash-row', fileName: 'stale-source.txt', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 14
    }, folder.id, app.accounts.tester.id, 'webdav', 'removed-source');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'stale-source-trash-row']);

    const response = await app.json('/api/trash/restore', {
        files: ['stale-source-trash-row'], folders: [], conflictMode: 'rename'
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /原存储源不可用/);
    assert.deepEqual(await app.db.get(
        'SELECT file_id, is_deleted FROM files WHERE message_id = ?', ['stale-source-trash-row']
    ), { file_id: trashKey, is_deleted: 1 });
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'still in trash');
});

test('public folder paths stop safely if a child vanishes after its scope check', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const root = await createFolder(app.db, 'Shared path root', app.accounts.tester.rootId, app.accounts.tester.id);
    const child = await createFolder(app.db, 'Vanishing path segment', root.id, app.accounts.tester.id);
    const share = await app.json('/api/share/create', { itemType: 'folder', itemId: root.id });
    assert.equal(share.status, 200, await share.clone().text());
    const token = (await share.json()).token;

    const originalGet = Database.prototype.get;
    let childLookups = 0;
    Database.prototype.get = async function (sql, params) {
        const row = await originalGet.call(this, sql, params);
        if (row && String(sql).includes('SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount')
            && params?.includes(child.id)) {
            childLookups++;
            if (childLookups === 2) return null;
        }
        return row;
    };
    try {
        const response = await app.anonymous(`/api/public/share/${token}?folder=${child.id}`);
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).path, []);
    } finally {
        Database.prototype.get = originalGet;
    }
    assert.equal(childLookups, 2);
});

test('full downloads of metadata-only shared files still count against their quota', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const messageId = 'zero-byte-shared-file';
    await addFile(app.db, {
        message_id: messageId, fileName: 'zero-byte.txt', mimetype: 'text/plain',
        file_id: '', date: Date.now(), size: 0
    }, app.accounts.tester.rootId, app.accounts.tester.id, 'webdav', null);
    const share = await app.json('/api/share/create', {
        itemType: 'file', itemId: messageId, maxDownloads: 1
    });
    assert.equal(share.status, 200, await share.clone().text());
    const token = (await share.json()).token;

    const response = await app.anonymous(`/share/download/${token}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '');
    assert.equal((await app.db.get('SELECT download_count FROM shares WHERE token = ?', [token])).download_count, 1);
});

test('folder ZIP falls back to the shared name if its selected subfolder disappears during naming', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const root = await createFolder(app.db, 'Shared archive root', app.accounts.tester.rootId, app.accounts.tester.id);
    const child = await createFolder(app.db, 'Subfolder that vanishes', root.id, app.accounts.tester.id, 'remote');
    await addFile(app.db, {
        message_id: 'zero-byte-zip-entry', fileName: 'empty.txt', mimetype: 'text/plain',
        file_id: '', date: Date.now(), size: 0
    }, child.id, app.accounts.tester.id, 'webdav', 'remote');
    const share = await app.json('/api/share/create', { itemType: 'folder', itemId: root.id });
    assert.equal(share.status, 200, await share.clone().text());
    const token = (await share.json()).token;

    const originalGet = Database.prototype.get;
    let childLookups = 0;
    Database.prototype.get = async function (sql, params) {
        const row = await originalGet.call(this, sql, params);
        if (row && String(sql).includes('SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount')
            && params?.includes(child.id)) {
            childLookups++;
            if (childLookups === 2) return null;
        }
        return row;
    };
    try {
        const response = await app.anonymous(`/share/download-folder/${token}?folder=${child.id}`);
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-disposition') || '', /Shared%20archive%20root\.zip/);
        await response.body?.cancel();
    } finally {
        Database.prototype.get = originalGet;
    }
    assert.equal(childLookups, 2);

    const rootZip = await app.anonymous(`/share/download-folder/${token}?folder=${root.id}`);
    assert.equal(rootZip.status, 200);
    await rootZip.body?.cancel();
});

test('folder shares cannot download child files that were deleted after the share was created', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const folder = await createFolder(app.db, 'Shared folder with deleted child', app.accounts.tester.rootId,
        app.accounts.tester.id);
    const messageId = 'deleted-shared-child';
    await addFile(app.db, {
        message_id: messageId, fileName: 'deleted-child.txt', mimetype: 'text/plain',
        file_id: 'deleted-child-key', date: Date.now(), size: 13
    }, folder.id, app.accounts.tester.id, 'webdav', null);
    const share = await app.json('/api/share/create', { itemType: 'folder', itemId: folder.id });
    assert.equal(share.status, 200, await share.clone().text());
    const token = (await share.json()).token;
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), messageId]);

    const response = await app.anonymous(`/share/download/${token}/${messageId}`);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), 'File Not Found');
});

test('folder ZIP shares reject missing tokens, locked access, and invalid subfolder IDs', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const folder = await createFolder(app.db, 'ZIP share gate', app.accounts.tester.rootId, app.accounts.tester.id);
    const openShare = await app.json('/api/share/create', { itemType: 'folder', itemId: folder.id });
    assert.equal(openShare.status, 200, await openShare.clone().text());
    const openToken = (await openShare.json()).token;
    const lockedShare = await app.json('/api/share/create', {
        itemType: 'folder', itemId: folder.id, password: 'zip-secret'
    });
    assert.equal(lockedShare.status, 200, await lockedShare.clone().text());
    const lockedToken = (await lockedShare.json()).token;

    assert.equal((await app.anonymous('/share/download-folder/no-such-token')).status, 404);
    const locked = await app.anonymous(`/share/download-folder/${lockedToken}`);
    assert.equal(locked.status, 401);
    assert.equal(await locked.text(), 'Unauthorized: Password required');
    const invalidFolder = await app.anonymous(`/share/download-folder/${openToken}?folder=not-a-folder-id`);
    assert.equal(invalidFolder.status, 400);
    assert.equal((await invalidFolder.json()).message, '无效的目录');
});

test('partial shared-file downloads stream their range without consuming the full-download quota', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const messageId = 'range-shared-file';
    const objectKey = 'range-shared-file.txt';
    const contents = Buffer.from('0123456789');
    remote.objects.set(`/${objectKey}`, contents);
    await addFile(app.db, {
        message_id: messageId, fileName: 'range-shared-file.txt', mimetype: 'text/plain',
        file_id: objectKey, date: Date.now(), size: contents.length
    }, app.accounts.tester.rootId, userId, 'webdav', 'remote');
    const created = await app.json('/api/share/create', {
        itemType: 'file', itemId: messageId, maxDownloads: 1
    });
    assert.equal(created.status, 200, await created.clone().text());
    const { token } = await created.json();

    const partial = await app.anonymous(`/share/download/${token}`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(partial.status, 206);
    assert.equal(await partial.text(), '2345');
    assert.equal((await app.db.get('SELECT download_count FROM shares WHERE token = ?', [token])).download_count, 0);

    const full = await app.anonymous(`/share/download/${token}`);
    assert.equal(full.status, 200);
    assert.equal(await full.text(), contents.toString());
    assert.equal((await app.db.get('SELECT download_count FROM shares WHERE token = ?', [token])).download_count, 1);
});

test('trash restoration leaves metadata-only WebDAV rows alone when they have no remote key', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    await addFile(app.db, {
        message_id: 'metadata-only-trash-row', fileName: 'metadata-only.txt', mimetype: 'text/plain',
        file_id: '', date: Date.now(), size: 0
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'metadata-only-trash-row']);
    const requestsBefore = remote.requests.length;

    const response = await app.json('/api/trash/restore', {
        files: ['metadata-only-trash-row'], folders: [], conflictMode: 'rename'
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await app.db.get(
        'SELECT file_id, storage_id, is_deleted FROM files WHERE message_id = ?', ['metadata-only-trash-row']
    ), { file_id: '', storage_id: 'remote', is_deleted: 0 });
    assert.equal(remote.requests.length, requestsBefore, 'there is no remote object to move');
});

test('trash restoration resolves omitted source ids from the mount while checking unrelated selected folders', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const fileName = 'legacy-source-fallback.txt';
    const trashKey = '.webdisk-trash/legacy-source-fallback';
    remote.objects.set(`/${trashKey}`, Buffer.from('legacy source id'));
    await addFile(app.db, {
        message_id: 'legacy-source-fallback-row', fileName, mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 16
    }, mount.id, app.accounts.tester.id, 'webdav', null);
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'legacy-source-fallback-row']);

    const unrelated = await createFolder(app.db, 'Unrelated selected trash folder', app.accounts.tester.rootId,
        app.accounts.tester.id, 'remote');
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), unrelated.id]);
    const response = await app.json('/api/trash/restore', {
        files: ['legacy-source-fallback-row'], folders: [unrelated.id], conflictMode: 'rename'
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await app.db.get(
        'SELECT file_id, storage_id, is_deleted FROM files WHERE message_id = ?', ['legacy-source-fallback-row']
    ), { file_id: `library/${fileName}`, storage_id: 'remote', is_deleted: 0 });
    assert.equal(remote.objects.get(`/library/${fileName}`).toString(), 'legacy source id');
    assert.equal((await app.db.get('SELECT is_deleted FROM folders WHERE id = ?', [unrelated.id])).is_deleted, 0);
});

test('trash restoration rejects destination storage drift after the mount disappears post-preflight', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: validWebDAVConfig(remote.endpoint) },
            { id: 'other', type: 'webdav', name: 'Other', enabled: true, config: validWebDAVConfig(remote.endpoint) }
        ]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const trashKey = '.webdisk-trash/mount-disappeared';
    remote.objects.set(`/${trashKey}`, Buffer.from('still on source'));
    await addFile(app.db, {
        message_id: 'mount-disappeared-row', fileName: 'mount-disappeared.txt', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 16
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'mount-disappeared-row']);

    const originalRun = Database.prototype.run;
    let changed = false;
    Database.prototype.run = async function (sql, params) {
        const result = await originalRun.call(this, sql, params);
        if (!changed && String(sql).includes('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ?')) {
            changed = true;
            await originalRun.call(this,
                'UPDATE folders SET mount_source_id = NULL, mount_path = NULL, storage_id = ? WHERE id = ?',
                ['other', mount.id]
            );
        }
        return result;
    };
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['mount-disappeared-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /不能跨存储源恢复 WebDAV 文件/);
    } finally {
        Database.prototype.run = originalRun;
    }
    assert.equal(changed, true);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['mount-disappeared-row'])).is_deleted, 1);
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'still on source');
});

test('trash restoration leaves a concurrently removed row untouched at the remote trash key', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const trashKey = '.webdisk-trash/concurrently-removed';
    remote.objects.set(`/${trashKey}`, Buffer.from('concurrent delete'));
    await addFile(app.db, {
        message_id: 'concurrently-removed-row', fileName: 'concurrently-removed.txt', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 17
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'concurrently-removed-row']);

    const originalRun = Database.prototype.run;
    let removed = false;
    Database.prototype.run = async function (sql, params) {
        const result = await originalRun.call(this, sql, params);
        if (!removed && String(sql).includes('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ?')
            && String(params?.[1]) === 'concurrently-removed-row') {
            removed = true;
            await originalRun.call(this, 'DELETE FROM files WHERE message_id = ? AND user_id = ?', [params[1], params[2]]);
        }
        return result;
    };
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['concurrently-removed-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 200, await response.clone().text());
    } finally {
        Database.prototype.run = originalRun;
    }
    assert.equal(removed, true);
    assert.equal(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', ['concurrently-removed-row']), null);
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'concurrent delete');
});

test('trash restoration rolls back if its destination folder is deleted after preflight', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const trashKey = '.webdisk-trash/destination-disappeared';
    remote.objects.set(`/${trashKey}`, Buffer.from('retry destination'));
    await addFile(app.db, {
        message_id: 'destination-disappeared-row', fileName: 'destination-disappeared.txt',
        mimetype: 'text/plain', file_id: trashKey, date: Date.now(), size: 18
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'destination-disappeared-row']);

    const originalRun = Database.prototype.run;
    let deleted = false;
    Database.prototype.run = async function (sql, params) {
        const result = await originalRun.call(this, sql, params);
        if (!deleted && String(sql).includes('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ?')
            && String(params?.[1]) === 'destination-disappeared-row') {
            deleted = true;
            await originalRun.call(this, 'UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?',
                [Date.now(), mount.id]);
        }
        return result;
    };
    try {
        const response = await app.json('/api/trash/restore', {
            files: ['destination-disappeared-row'], folders: [], conflictMode: 'rename'
        });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /恢复的目标目录不存在/);
    } finally {
        Database.prototype.run = originalRun;
    }
    assert.equal(deleted, true);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['destination-disappeared-row'])).is_deleted, 1);
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'retry destination');
});

test('trash restoration rejects a reserved destination at a source-root mount', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote', '/', 'Source root mount');
    const trashKey = '.webdisk-trash/reserved-name';
    remote.objects.set(`/${trashKey}`, Buffer.from('reserved destination'));
    await addFile(app.db, {
        message_id: 'reserved-destination-row', fileName: '.webdisk-trash', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 21
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'reserved-destination-row']);

    const response = await app.json('/api/trash/restore', {
        files: ['reserved-destination-row'], folders: [], conflictMode: 'rename'
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /系统保留名称/);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['reserved-destination-row'])).is_deleted, 1);
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'reserved destination');
});

test('trash restoration rejects a malformed remote trash key without moving it', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    const trashKey = '.webdisk-trash/../outside';
    await addFile(app.db, {
        message_id: 'malformed-trash-key-row', fileName: 'malformed-trash-key.txt', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 4
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now(), 'malformed-trash-key-row']);

    const response = await app.json('/api/trash/restore', {
        files: ['malformed-trash-key-row'], folders: [], conflictMode: 'rename'
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /回收站对象路径无效/);
    assert.deepEqual(await app.db.get(
        'SELECT file_id, is_deleted FROM files WHERE message_id = ?', ['malformed-trash-key-row']
    ), { file_id: trashKey, is_deleted: 1 });
});

test('trash restoration keeps a corrupt empty destination name in the trash', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: validWebDAVConfig(remote.endpoint) }]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote', '/', 'Empty name mount');
    const trashKey = '.webdisk-trash/empty-name';
    remote.objects.set(`/${trashKey}`, Buffer.from('keep in trash'));
    await addFile(app.db, {
        message_id: 'empty-name-row', fileName: 'temporary-name.txt', mimetype: 'text/plain',
        file_id: trashKey, date: Date.now(), size: 13
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET fileName = ?, is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        ['', Date.now(), 'empty-name-row']);

    const response = await app.json('/api/trash/restore', {
        files: ['empty-name-row'], folders: [], conflictMode: 'rename'
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).message, /恢复目标路径无效/);
    assert.deepEqual(await app.db.get('SELECT fileName, file_id, is_deleted FROM files WHERE message_id = ?', ['empty-name-row']), {
        fileName: '', file_id: trashKey, is_deleted: 1
    });
    assert.equal(remote.objects.get(`/${trashKey}`).toString(), 'keep in trash');
});

test('trash restoration detects a mount source changed after its preflight check', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: validWebDAVConfig(remote.endpoint) },
            { id: 'other', type: 'webdav', name: 'Other', enabled: true, config: validWebDAVConfig(remote.endpoint) }
        ]
    } });
    t.after(() => app.d1.close());
    const mount = await createMountedRoot(app, 'remote');
    await addFile(app.db, {
        message_id: 'racing-trash-row', fileName: 'racing.txt', mimetype: 'text/plain',
        file_id: '.webdisk-trash/racing', date: Date.now(), size: 1
    }, mount.id, app.accounts.tester.id, 'webdav', 'remote');
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'racing-trash-row']);

    const originalRun = Database.prototype.run;
    let changed = false;
    Database.prototype.run = async function (sql, params) {
        const result = await originalRun.call(this, sql, params);
        if (!changed && String(sql).includes('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ?')) {
            changed = true;
            await originalRun.call(this, 'UPDATE folders SET mount_source_id = ? WHERE id = ?', ['other', mount.id]);
        }
        return result;
    };
    try {
        const response = await app.json('/api/trash/restore', { files: ['racing-trash-row'], folders: [], conflictMode: 'rename' });
        assert.equal(response.status, 400);
        assert.match((await response.json()).message, /不能跨存储源恢复 WebDAV 文件/);
    } finally {
        Database.prototype.run = originalRun;
    }
    assert.equal(changed, true);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['racing-trash-row'])).is_deleted, 1);
});
