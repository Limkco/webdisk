import test from 'node:test';
import assert from 'node:assert/strict';

import Database from '../src/database.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

test('旧 schema 标记不会阻止挂载别名迁移与旧 mount_shares 清理', async (t) => {
    const app = await createTestApp({ config: {}, users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'test-token' },
        { username: 'alice', password: 'password123', session: 'alice-token', permissions: DEFAULT_USER_PERMISSIONS },
        { username: 'bob', password: 'password123', session: 'bob-token' }
    ] });
    t.after(() => app.d1.close());

    const { admin, alice } = app.accounts;
    await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, is_deleted, storage_id, mount_source_id, mount_path)
         VALUES (?, ?, ?, 0, NULL, ?, ?)`,
        ['Team', admin.rootId, admin.id, 'dav-main', '/team']
    );
    const mountFolderId = (await app.db.get(
        'SELECT id FROM folders WHERE user_id = ? AND name = ?', [admin.id, 'Team']
    )).id;
    await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, is_deleted, storage_id, mount_source_id, mount_path)
         VALUES (?, ?, ?, 0, NULL, ?, ?)`,
        ['Legacy Team', alice.rootId, alice.id, 'dav-main', '/team']
    );
    const oldAliasId = (await app.db.get(
        'SELECT id FROM folders WHERE user_id = ? AND name = ?', [alice.id, 'Legacy Team']
    )).id;

    // 模拟 v5 部署留下的授权表与 schema 标记。
    app.d1.exec('DROP TABLE mount_aliases');
    app.d1.exec('DROP TABLE mount_folder_hides');
    app.d1.exec(`CREATE TABLE mount_shares (
        owner_folder_id INTEGER NOT NULL,
        owner_user_id INTEGER NOT NULL,
        shared_user_id INTEGER NOT NULL,
        shared_folder_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    )`);
    app.d1.exec(`INSERT INTO mount_shares VALUES (
        ${mountFolderId}, ${admin.id}, ${alice.id}, ${oldAliasId}, 1700000000000
    )`);
    app.d1.exec('ALTER TABLE folders DROP COLUMN mount_auto_created');
    app.d1.exec('DROP INDEX idx_files_user_file_key');
    app.d1.exec('DROP INDEX idx_files_folder_user_name');
    await app.env.CONFIG_KV.put('schema_ready_v1', `v5:${Date.now()}`);
    assert.ok(!app.d1.query('PRAGMA table_info(folders)').some(column => column.name === 'mount_auto_created'));

    // 任意一次请求都会走 ensureSchema；旧标记与当前 v13 不匹配，应当执行迁移。
    const response = await app.request('/api/admin/storages', { headers: { cookie: 'remember_me=test-token' } });
    assert.equal(response.status, 200, '不应因为旧 schema 结构而 500');

    assert.ok(app.d1.query('PRAGMA table_info(folders)').some(column => column.name === 'mount_auto_created'),
        '缺失列应被补上');
    assert.ok(app.d1.query('PRAGMA table_info(folders)').some(column => column.name === 'remote_sync_token'),
        '文件夹应新增远端同步快照标记');
    assert.ok(app.d1.query('PRAGMA table_info(files)').some(column => column.name === 'remote_sync_token'),
        '文件应新增远端同步快照标记');
    assert.ok(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mounted_folder_sync_state'").length,
        '应创建挂载目录后台同步状态表');
    assert.ok(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mounted_folder_sync_snapshots'").length,
        '应创建挂载目录已发布快照表');
    const saveOperationColumns = app.d1.query('PRAGMA table_info(file_save_operations)').map(column => column.name);
    assert.ok(saveOperationColumns.includes('active_key') && saveOperationColumns.includes('needs_restore')
        && saveOperationColumns.includes('lease_token') && saveOperationColumns.includes('new_sha256')
        && saveOperationColumns.includes('storage_type') && saveOperationColumns.includes('new_tg_message_id')
        && saveOperationColumns.includes('upload_complete'),
    'schema v16 uses the generic journal for recoverable saves across all storage adapters');
    assert.ok(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_file_save_recovery'").length,
        'schema v16 indexes expired journal leases for recovery');
    assert.equal(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webdav_save_operations'").length, 0,
        'the legacy WebDAV-specific table name is no longer exposed on a new database');
    const mappings = app.d1.query(
        'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id',
        [mountFolderId]
    );
    assert.equal(mappings.length, 3, '全局挂载迁移后每个现有用户都应获得别名');
    assert.equal(mappings.find(row => row.user_id === alice.id).alias_folder_id, oldAliasId,
        '旧共享用户应保留已有目录别名 ID');
    assert.ok(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mount_folder_hides'").length,
        '管理员隐藏例外表应被创建');
    assert.equal(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mount_shares'").length, 0,
        '旧逐用户授权表应在迁移后删除');

    const syncIndexes = app.d1.query("SELECT name FROM sqlite_master WHERE type = 'index'").map(row => row.name);
    assert.ok(syncIndexes.includes('idx_files_user_file_key'), 'schema 迁移应创建 WebDAV 对象键索引');
    assert.ok(syncIndexes.includes('idx_files_folder_user_name'), 'schema 迁移应创建目录文件列表索引');

    const permissionColumns = app.d1.query('PRAGMA table_info(users)').map(column => column.name);
    assert.ok(permissionColumns.includes('permissions'), '用户表应新增权限 JSON 列');
    assert.ok(permissionColumns.includes('is_disabled'), '用户表应新增停用状态列');
    const defaults = app.d1.query('SELECT permissions, is_disabled FROM users WHERE id = ?', [alice.id])[0];
    assert.equal(JSON.parse(defaults.permissions).storageRead, true, '旧账号迁移后默认仍可读取文件');
    assert.equal(JSON.parse(defaults.permissions).storageManage, false, '旧账号不会自动获得全局存储源管理权限');
    assert.equal(defaults.is_disabled, 0);

    const marker = await app.env.CONFIG_KV.get('schema_ready_v1');
    assert.match(String(marker), /^v16:/, `标记应升级到 v16，实际是 ${marker}`);
});

test('v14 WebDAV-named journal migrates to the generic table without losing pending recovery state', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const operationId = '11111111-1111-4111-8111-111111111111';
    const now = Date.now();
    await app.db.run(
        `INSERT INTO file_save_operations
         (operation_id, active_key, message_id, user_id, file_row_id, storage_id, storage_type, mode, state,
          needs_restore, upload_complete, old_file_id, old_size, old_date, old_tg_message_id,
          old_thumb_file_id, old_storage_id, old_storage_type, old_file_name, old_folder_id,
          target_key, staging_key, backup_key, new_file_id, new_thumb_file_id, new_tg_message_id,
          new_size, new_sha256, new_date, lease_token, lease_until, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [operationId, 'legacy:file:save', 'legacy-message', app.accounts.tester.id, 1, 'legacy-dav', 'webdav',
            'ordinary', 'rollback_pending', 0, 1, 'old-object', 3, now - 1000, null, null, 'legacy-dav',
            'webdav', 'legacy.txt', 1, 'new-object', 'new-object', null, 'new-object', null, null,
            7, 'a'.repeat(64), now, 'legacy-lease-token', now + 60_000, 'old recovery error', now - 1000, now - 500]
    );

    const columnsToRecreate = [
        'storage_type', 'upload_complete', 'old_tg_message_id', 'old_thumb_file_id',
        'old_storage_id', 'old_storage_type', 'old_file_name', 'old_folder_id',
        'new_file_id', 'new_thumb_file_id', 'new_tg_message_id'
    ];
    for (const column of columnsToRecreate) {
        app.d1.exec(`ALTER TABLE file_save_operations DROP COLUMN ${column}`);
    }
    app.d1.exec('ALTER TABLE file_save_operations RENAME TO webdav_save_operations');
    await app.env.CONFIG_KV.put('schema_ready_v1', `v15:${Date.now()}`);

    const response = await app.request('/api/admin/storages');
    assert.equal(response.status, 200, await response.clone().text());
    const columns = app.d1.query('PRAGMA table_info(file_save_operations)').map(column => column.name);
    assert.ok(columnsToRecreate.every(column => columns.includes(column)), 'v15 adapter-specific journal columns are restored');
    const migrated = app.d1.query(
        'SELECT operation_id, state, active_key, last_error FROM file_save_operations WHERE operation_id = ?',
        [operationId]
    )[0];
    assert.deepEqual(migrated, {
        operation_id: operationId,
        state: 'rollback_pending',
        active_key: 'legacy:file:save',
        last_error: 'old recovery error'
    }, 'in-flight recovery intent and diagnostics survive the table rename');
    assert.equal(app.d1.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webdav_save_operations'").length, 0,
        'the legacy table is removed only after its rows have been retained');
    const marker = await app.env.CONFIG_KV.get('schema_ready_v1');
    assert.match(String(marker), /^v16:/);
});

test('v13 迁移清理重复文件分享并建立唯一索引，同时保留文件夹多分享', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    app.d1.exec('DROP INDEX IF EXISTS idx_shares_single_file_per_user');
    const userId = app.accounts.tester.id;
    const now = Date.now();
    const insertShare = (token, itemType, itemId, expiresAt, createdAt) => app.db.run(
        `INSERT INTO shares (token, item_type, item_id, user_id, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [token, itemType, itemId, userId, expiresAt, createdAt]
    );
    await insertShare('expired-oldest', 'file', 'duplicate-file', now - 1000, now - 3000);
    await insertShare('active-oldest', 'file', 'duplicate-file', null, now - 2000);
    await insertShare('active-newer', 'file', 'duplicate-file', null, now - 1000);
    await insertShare('zero-expiry-permanent', 'file', 'zero-expiry-file', 0, now - 3000);
    await insertShare('zero-expiry-old', 'file', 'zero-expiry-file', now - 1000, now - 2000);
    await insertShare('folder-share-a', 'folder', '77', null, now - 2000);
    await insertShare('folder-share-b', 'folder', '77', null, now - 1000);

    await app.db.initDB({ silent: true });

    const fileShares = app.d1.query(
        `SELECT token FROM shares WHERE item_type = 'file' AND user_id = ? AND item_id = ?`,
        [userId, 'duplicate-file']
    );
    assert.deepEqual(fileShares, [{ token: 'active-oldest' }], '保留仍有效且最早创建的文件链接');
    assert.deepEqual(app.d1.query(
        `SELECT token FROM shares WHERE item_type = 'file' AND user_id = ? AND item_id = ?`,
        [userId, 'zero-expiry-file']
    ), [{ token: 'zero-expiry-permanent' }], 'expires_at=0 在当前分享逻辑中代表永久有效');
    assert.equal(app.d1.query(
        `SELECT COUNT(*) AS n FROM shares WHERE item_type = 'folder' AND user_id = ? AND item_id = '77'`,
        [userId]
    )[0].n, 2, '文件夹多链接不受文件唯一约束影响');
    assert.ok(app.d1.query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_shares_single_file_per_user'"
    ).length);
    assert.throws(() => app.d1.exec(`
        INSERT INTO shares (token, item_type, item_id, user_id, created_at)
        VALUES ('duplicate-again', 'file', 'duplicate-file', ${userId}, ${now})
    `), /UNIQUE constraint failed/);
});

test('并发首次请求共享 schema 迁移，不污染全局 console', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    await app.env.CONFIG_KV.delete('schema_ready_v1');

    const originalInitDB = Database.prototype.initDB;
    const originalLog = console.log;
    let initCalls = 0;
    Database.prototype.initDB = async function (options) {
        initCalls++;
        // 留出并发窗口，确保所有请求都撞上同一次冷启动迁移。
        await new Promise(resolve => setTimeout(resolve, 10));
        return originalInitDB.call(this, options);
    };
    t.after(() => { Database.prototype.initDB = originalInitDB; });

    const path = `/api/folder/${encodeURIComponent(app.encryptedRootId)}`;
    const responses = await Promise.all(Array.from({ length: 20 }, () => app.request(path)));
    assert.ok(responses.every(response => response.status === 200), '并发请求都应等待迁移完成');
    assert.equal(initCalls, 1, '同一 D1 绑定上的并发请求只执行一次迁移');
    assert.equal(console.log, originalLog, '迁移过程不能改写 isolate 的全局 logger');
    await app.settle();
});

test('v11 backup revision metadata upgrades with a changed-at column and timestamped triggers', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const oldTriggers = app.d1.query(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'system_backup_rev_%'"
    );
    for (const trigger of oldTriggers) app.d1.exec(`DROP TRIGGER "${trigger.name}"`);
    app.d1.exec('ALTER TABLE system_backup_meta DROP COLUMN data_changed_at');
    await app.env.CONFIG_KV.put('schema_ready_v1', `v11:${Date.now()}`);

    const response = await app.request('/api/admin/backups');
    assert.equal(response.status, 200);
    const columns = app.d1.query('PRAGMA table_info(system_backup_meta)').map(column => column.name);
    assert.ok(columns.includes('data_changed_at'));
    const marker = await app.env.CONFIG_KV.get('schema_ready_v1');
    assert.match(String(marker), /^v16:/);

    const before = (await app.db.get('SELECT data_revision FROM system_backup_meta WHERE id = 1')).data_revision;
    await app.db.run('UPDATE users SET max_storage_bytes = max_storage_bytes + 1 WHERE username = ?', ['tester']);
    const after = await app.db.get('SELECT data_revision, data_changed_at FROM system_backup_meta WHERE id = 1');
    assert.ok(after.data_revision > before);
    assert.ok(after.data_changed_at > 0);
});

test('迁移完成后，涉及新列的接口都能正常工作', async (t) => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    // 建源时自动挂载（用到 mount_auto_created）
    const created = await app.json('/api/admin/storages', {
        type: 'webdav',
        name: '迁移后验证',
        config: { endpoint: dav.endpoint },
        mountFolder: '目录'
    });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.ok(body.mountFolder);

    // 列表（读取 mounts + mount_auto_created）
    const list = await (await app.request('/api/admin/storages')).json();
    const source = list.storages.find(s => s.id === body.id);
    assert.equal(source.mounts.length, 1);

    // 空挂载根也会提示管理员；明确 force 后按 mount_auto_created 规则移除目录。
    const inspect = await app.request(`/api/admin/storages/${body.id}`, { method: 'DELETE' });
    assert.equal(inspect.status, 409);
    assert.equal((await inspect.json()).requiresForce, true);
    const del = await app.request(`/api/admin/storages/${body.id}?force=true`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.deepEqual((await del.json()).removedMounts, ['目录']);
});
