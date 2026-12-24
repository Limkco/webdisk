import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, FileCtor, startFakeWebDAV } from './helpers/test-app.mjs';
import { BACKUP_LIMITS, createBackupPayload, decryptBackup, encryptBackup, getBackupDataRevision, restoreDatabase, validateBackupPayload } from '../src/backup.js';
import { BACKUP_WEBDAV_SOURCE_ID, maybeRunAutomaticBackup } from '../src/backup-service.js';

// Intentionally short: online and offline flows must share one key without an arbitrary minimum length.
const PASSPHRASE = 'x';

async function closeApp(app) {
    if (app) await app.d1.close();
}

test('encrypted backup contains user/config metadata, rejects wrong passphrases, and restore clears sessions', async () => {
    const app = await createTestApp({ config: {
        storageMode: 'webdav',
        webdav: { endpoint: 'https://dav.example.test', username: 'tester', password: 'remote-secret' }
    } });
    try {
        await app.db.run(
            `INSERT INTO mounted_folder_sync_state
             (user_id, folder_id, status, active_token, started_at, completed_token, completed_at)
             VALUES (?, ?, 'running', ?, ?, ?, ?)`,
            [app.accounts.tester.id, app.accounts.tester.rootId, 'active-sync', Date.now(), 'published-sync', Date.now()]
        );
        await app.db.run(
            `INSERT INTO storage_mount_roots (source_id, mount_folder_id, created_at, lease_until, lease_token)
             VALUES (?, ?, ?, ?, ?)`,
            ['source-1', app.accounts.tester.rootId, Date.now(), Date.now() + 60_000, 'active-lease']
        );
        const payload = await createBackupPayload(app.db, {
            config: await app.kv.get('config', { type: 'json' }),
            settings: { enabled: true, storageId: 'dav-1', path: 'private/backups', retentionCount: 7 },
            configRevision: 4,
            createdAt: 123456789
        });
        assert.ok(payload.tables.users.rows.length >= 1);
        assert.ok(payload.tables.files);
        assert.ok(payload.tables.folders);
        assert.ok(payload.tables.auth_tokens === undefined, 'session tokens must not enter backup archives');
        const lockedOutPayload = structuredClone(payload);
        const adminIndex = lockedOutPayload.tables.users.columns.indexOf('is_admin');
        const disabledIndex = lockedOutPayload.tables.users.columns.indexOf('is_disabled');
        for (const row of lockedOutPayload.tables.users.rows) {
            if (Number(row[adminIndex]) === 1) row[disabledIndex] = 1;
        }
        assert.throws(() => validateBackupPayload(lockedOutPayload), /没有可登录的管理员账户/);

        const archive = await encryptBackup(payload, PASSPHRASE);
        assert.doesNotMatch(archive, /remote-secret/, 'storage credentials must only appear as ciphertext');
        assert.doesNotMatch(archive, /password123/, 'user passwords and password hashes must only appear as ciphertext');
        await assert.rejects(decryptBackup(archive, 'incorrect-password-value'), /解密失败/);
        const restored = await decryptBackup(archive, PASSPHRASE);
        assert.equal(restored.config.webdav.password, 'remote-secret');
        assert.equal(restored.settings.retentionCount, 7);

        const beforeRevision = await getBackupDataRevision(app.db);
        await app.db.run('UPDATE users SET max_storage_bytes = ? WHERE username = ?', [12, 'tester']);
        await restoreDatabase(app.db, restored);
        const user = await app.db.get('SELECT max_storage_bytes FROM users WHERE username = ?', ['tester']);
        assert.equal(Number(user.max_storage_bytes), 1073741824, 'restore should replace user metadata from the backup');
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM auth_tokens')).n, 0, 'restore should invalidate all login sessions');
        assert.ok((await getBackupDataRevision(app.db)) > beforeRevision, 'table triggers should track restored changes');
        const syncState = await app.db.get('SELECT status, active_token, started_at, completed_token FROM mounted_folder_sync_state WHERE user_id = ?', [app.accounts.tester.id]);
        assert.deepEqual(syncState, { status: 'idle', active_token: null, started_at: null, completed_token: 'published-sync' });
        const mountRoot = await app.db.get('SELECT lease_until, lease_token FROM storage_mount_roots WHERE source_id = ?', ['source-1']);
        assert.deepEqual(mountRoot, { lease_until: null, lease_token: null }, 'restore should not revive an expired mount lease');
    } finally {
        await closeApp(app);
    }
});

test('restore normalizes legacy backups with duplicate file shares but keeps folder shares', async (t) => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const payload = await createBackupPayload(app.db, { config: {} });
    const table = payload.tables.shares;
    const columnIndex = new Map(table.columns.map((column, index) => [column, index]));
    const now = Date.now();
    const row = (token, itemType, itemId, expiresAt, createdAt) => {
        const values = Array(table.columns.length).fill(null);
        values[columnIndex.get('token')] = token;
        values[columnIndex.get('item_type')] = itemType;
        values[columnIndex.get('item_id')] = itemId;
        values[columnIndex.get('user_id')] = app.accounts.tester.id;
        values[columnIndex.get('expires_at')] = expiresAt;
        values[columnIndex.get('download_count')] = 0;
        values[columnIndex.get('view_count')] = 0;
        values[columnIndex.get('created_at')] = createdAt;
        return values;
    };
    table.rows.push(
        row('legacy-file-expired', 'file', 'legacy-file-id', now - 1, now - 3000),
        row('legacy-file-active-oldest', 'file', 'legacy-file-id', null, now - 2000),
        row('legacy-file-active-newer', 'file', 'legacy-file-id', null, now - 1000),
        row('legacy-folder-a', 'folder', '77', null, now - 2000),
        row('legacy-folder-b', 'folder', '77', null, now - 1000)
    );

    await restoreDatabase(app.db, payload);

    assert.deepEqual(await app.db.all(
        `SELECT token FROM shares WHERE item_type = 'file' AND item_id = 'legacy-file-id' ORDER BY token`
    ), [{ token: 'legacy-file-active-oldest' }]);
    assert.equal((await app.db.get(
        `SELECT COUNT(*) AS count FROM shares WHERE item_type = 'folder' AND item_id = '77'`
    )).count, 2, 'file share cleanup must not affect multiple folder shares');
});

test('failed D1 replacement rolls back every table and removes staging tables', async (t) => {
    t.mock.method(console, 'error', () => {});
    const app = await createTestApp();
    try {
        const payload = await createBackupPayload(app.db, { config: {} });
        const userTable = payload.tables.users;
        const idIndex = userTable.columns.indexOf('id');
        const duplicate = [...userTable.rows[0]];
        duplicate[idIndex] = Number(duplicate[idIndex]) + 1000;
        userTable.rows.push(duplicate); // same unique username must fail during the live-table insert

        const beforeUsers = await app.db.all('SELECT id, username FROM users ORDER BY id');
        const beforeSessions = await app.db.all('SELECT id, token FROM auth_tokens ORDER BY id');
        await assert.rejects(restoreDatabase(app.db, payload), /UNIQUE constraint failed/);
        assert.deepEqual(await app.db.all('SELECT id, username FROM users ORDER BY id'), beforeUsers);
        assert.deepEqual(await app.db.all('SELECT id, token FROM auth_tokens ORDER BY id'), beforeSessions);
        assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'backup_stage_%'")).n, 0);
    } finally {
        await closeApp(app);
    }
});

test('restore-file rejects an oversized multipart request before Hono buffers/parses its body', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());

    const requestLimit = BACKUP_LIMITS.maxEnvelopeBytes + 64 * 1024;
    const response = await app.request('/api/admin/backups/restore-file', {
        method: 'POST',
        headers: {
            'Content-Type': 'multipart/form-data; boundary=oversized',
            'Content-Length': String(requestLimit + 1)
        },
        body: 'x'
    });
    assert.equal(response.status, 413, await response.clone().text());
    assert.equal((await response.json()).message, '备份文件超过安全大小上限');
    assert.equal((await app.db.get("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'backup_stage_%'")).n, 0);
});

test('admin can export and restore with the shared short key under the Workers PBKDF2 limit', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
    t.mock.method(crypto.subtle, 'deriveKey', async (algorithm, ...args) => {
        if (algorithm?.name === 'PBKDF2' && algorithm.iterations > 100_000) {
            throw new Error(`Pbkdf2 failed: iteration counts above 100000 are not supported (requested ${algorithm.iterations})`);
        }
        return originalDeriveKey(algorithm, ...args);
    });
    assert.equal(BACKUP_LIMITS.pbkdf2Iterations, 100_000);
    const originalConfig = {
        storageMode: 'webdav',
        webdav: { endpoint: 'https://old-dav.example.test', password: 'old-storage-secret' }
    };
    const app = await createTestApp({ config: originalConfig });
    try {
        const passwordSaved = await app.json('/api/admin/backups/settings', {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: '',
            path: 'webdisk-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(passwordSaved.status, 200, await passwordSaved.clone().text());
        await app.db.run(
            `INSERT INTO users (username, password, is_admin, max_storage_bytes, permissions) VALUES (?, ?, 0, ?, ?)`,
            ['saved-user', 'hash-for-test', 2048, '{}']
        );
        const exportResponse = await app.json('/api/admin/backups/export', {});
        assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
        assert.match(exportResponse.headers.get('Content-Type'), /application\/vnd\.webdisk\.backup\+json/);
        const archive = await exportResponse.text();
        assert.equal(JSON.parse(archive).iterations, 100_000);
        const payload = await decryptBackup(archive, PASSPHRASE);
        assert.equal(payload.config.webdav.password, 'old-storage-secret');

        await app.db.run('DELETE FROM users WHERE username = ?', ['saved-user']);
        await app.kv.put('config', JSON.stringify({ storageMode: 's3', s3: { endpoint: 'https://changed.example.test' } }));
        const unconfirmedForm = new FormData();
        unconfirmedForm.append('backupFile', new FileCtor([archive], 'system-backup.wdbak', { type: 'application/json' }), 'system-backup.wdbak');
        const unconfirmedResponse = await app.request('/api/admin/backups/restore-file', { method: 'POST', body: unconfirmedForm });
        assert.equal(unconfirmedResponse.status, 400, 'file restore must require explicit replace confirmation');
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM auth_tokens')).n, 1);

        const form = new FormData();
        form.append('backupFile', new FileCtor([archive], 'system-backup.wdbak', { type: 'application/json' }), 'system-backup.wdbak');
        form.append('replace', 'true');
        const restoreResponse = await app.request('/api/admin/backups/restore-file', { method: 'POST', body: form });
        const result = await restoreResponse.json();
        assert.equal(restoreResponse.status, 200, JSON.stringify(result));
        assert.equal(result.success, true);

        assert.ok(await app.db.get('SELECT id FROM users WHERE username = ?', ['saved-user']), 'deleted users should be restored');
        const restoredConfig = await app.kv.get('config', { type: 'json' });
        assert.equal(restoredConfig.webdav.password, 'old-storage-secret');
        assert.equal(restoredConfig.storageMode, 'webdav');
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM auth_tokens')).n, 0);
    } finally {
        await closeApp(app);
    }
});

test('a shared password saved in backup settings unlocks both online and offline backup without an environment secret', async () => {
    const app = await createTestApp();
    try {
        const missingKeyResponse = await app.json('/api/admin/backups/export', {});
        const missingKey = await missingKeyResponse.json();
        assert.equal(missingKeyResponse.status, 400);
        assert.match(missingKey.message, /统一备份口令/);

        const saved = await app.json('/api/admin/backups/settings', {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: '',
            path: 'webdisk-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(saved.status, 200, await saved.clone().text());
        const response = await app.json('/api/admin/backups/export', {});
        assert.equal(response.status, 200, await response.clone().text());
        const payload = await decryptBackup(await response.text(), PASSPHRASE);
        assert.equal(payload.format, 'webdisk-system-backup');

        const dashboard = await app.request('/api/admin/backups').then(result => result.json());
        assert.equal(dashboard.encryptionConfigured, true);
        assert.equal(JSON.stringify(dashboard).includes(PASSPHRASE), false, 'the password must never be returned to the browser');
    } finally {
        await closeApp(app);
    }
});

test('shared backup passphrase cannot change during an in-flight offline export', async (t) => {
    const app = await createTestApp();
    const originalDeriveKey = crypto.subtle.deriveKey.bind(crypto.subtle);
    let signalDerivationStarted;
    let releaseDerivation;
    let paused = false;
    const derivationStarted = new Promise(resolve => { signalDerivationStarted = resolve; });
    const derivationGate = new Promise(resolve => { releaseDerivation = resolve; });
    t.mock.method(crypto.subtle, 'deriveKey', async (algorithm, ...args) => {
        if (algorithm?.name === 'PBKDF2' && !paused) {
            paused = true;
            signalDerivationStarted();
            await derivationGate;
        }
        return originalDeriveKey(algorithm, ...args);
    });

    const settings = (passphrase) => ({
        passphrase,
        enabled: false,
        storageId: '',
        path: 'system-backups',
        frequencyHours: 24,
        retentionCount: 1,
        backupOnChange: true,
        changeDebounceMinutes: 15
    });
    let exportPromise;
    try {
        const initial = await app.json('/api/admin/backups/settings', settings(PASSPHRASE));
        assert.equal(initial.status, 200, await initial.clone().text());

        exportPromise = app.json('/api/admin/backups/export', {});
        await derivationStarted;
        const rotation = await app.json('/api/admin/backups/settings', settings('new-passphrase'));
        assert.equal(rotation.status, 400, 'passphrase changes must not race an export using the old key');
        assert.match((await rotation.json()).message, /已有备份或恢复任务正在执行/);

        releaseDerivation();
        const exportResponse = await exportPromise;
        assert.equal(exportResponse.status, 200, await exportResponse.clone().text());
        const archive = await exportResponse.text();
        assert.equal((await decryptBackup(archive, PASSPHRASE)).format, 'webdisk-system-backup');

        const saved = await app.json('/api/admin/backups/settings', settings('new-passphrase'));
        assert.equal(saved.status, 200, await saved.clone().text());
        const nextExport = await app.json('/api/admin/backups/export', {});
        assert.equal(nextExport.status, 200, await nextExport.clone().text());
        assert.equal((await decryptBackup(await nextExport.text(), 'new-passphrase')).format, 'webdisk-system-backup');
    } finally {
        releaseDerivation();
        if (exportPromise) await exportPromise.catch(() => {});
        await closeApp(app);
    }
});

test('online WebDAV backup is encrypted, retains the newest configured copies, and restores from remote', async () => {
    const dav = await startFakeWebDAV();
    const config = {
        storages: [{
            id: 'backup-dav', type: 'webdav', name: 'Backup DAV', enabled: true,
            config: { endpoint: dav.endpoint, username: 'backup-user', password: 'backup-dav-secret' }
        }],
        defaultStorageId: 'backup-dav'
    };
    const app = await createTestApp({ config });
    try {
        const settings = {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: 'backup-dav',
            path: 'system/snapshots',
            frequencyHours: 24,
            retentionCount: 1,
            backupOnChange: true,
            changeDebounceMinutes: 1
        };
        const reservedPath = await app.json('/api/admin/backups/settings', { ...settings, path: '.webdisk-versions/system-backups' });
        assert.equal(reservedPath.status, 400, 'WebDAV backup must not use system-reserved paths');
        const saved = await app.json('/api/admin/backups/settings', settings);
        assert.equal(saved.status, 200, await saved.clone().text());

        const firstResponse = await app.json('/api/admin/backups/run', {});
        const first = await firstResponse.json();
        assert.equal(firstResponse.status, 200, JSON.stringify(first));
        assert.equal(first.success, true);
        assert.equal(dav.objects.size, 1);
        const firstObject = [...dav.objects.values()][0];
        const firstArchive = Buffer.from(firstObject).toString('utf8');
        const firstPayload = await decryptBackup(firstArchive, PASSPHRASE);
        assert.equal(firstPayload.config.storages[0].config.password, 'backup-dav-secret');
        const offlineResponse = await app.json('/api/admin/backups/export', {});
        assert.equal(offlineResponse.status, 200, await offlineResponse.clone().text());
        const offlinePayload = await decryptBackup(await offlineResponse.text(), PASSPHRASE);
        assert.equal(offlinePayload.format, firstPayload.format, 'offline and online archives must share the same encryption key');

        const dashboardResponse = await app.request('/api/admin/backups');
        const dashboard = await dashboardResponse.json();
        assert.equal(dashboardResponse.status, 200);
        assert.equal(dashboard.backups.length, 1);
        const backupId = dashboard.backups[0].id;
        const unconfirmedOnline = await app.json('/api/admin/backups/restore-online', { backupId, replace: false });
        assert.equal(unconfirmedOnline.status, 400, 'online restore must require explicit replace confirmation');

        await app.db.run('UPDATE users SET max_storage_bytes = ? WHERE username = ?', [999, 'tester']);
        const restoreResponse = await app.json('/api/admin/backups/restore-online', { backupId, replace: true });
        const restored = await restoreResponse.json();
        assert.equal(restoreResponse.status, 200, JSON.stringify(restored));
        assert.equal((await app.db.get('SELECT max_storage_bytes FROM users WHERE username = ?', ['tester'])).max_storage_bytes, 1073741824);
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM auth_tokens')).n, 0);

        // Re-authenticate the in-memory test account after restore cleared tokens.
        await app.db.run('INSERT INTO auth_tokens (user_id, token, expires_at) VALUES (?, ?, ?)', [app.accounts.tester.id, 'test-token', Date.now() + 3600000]);
        await app.kv.put('config', JSON.stringify(config));
        const secondResponse = await app.json('/api/admin/backups/run', {});
        assert.equal(secondResponse.status, 200, await secondResponse.clone().text());
        assert.equal(dav.objects.size, 1, 'retentionCount=1 should delete the older remote object');

        // A newer D1 revision triggers a change backup after the configured debounce window.
        const currentRevision = await getBackupDataRevision(app.db);
        const now = Date.now();
        await app.db.run('UPDATE system_backup_meta SET data_changed_at = ? WHERE id = 1', [now]);
        await app.kv.put('system_backup_settings_v1', JSON.stringify({ ...settings, enabled: true }));
        await app.kv.put('system_backup_state_v1', JSON.stringify({
            lastBackupAt: now - 60_000,
            lastDataRevision: currentRevision - 1,
            lastConfigRevision: Number(await app.kv.get('system_backup_config_revision')) || 0,
            lastAttemptAt: now - 60_000,
            lastError: null
        }));
        const earlyCheck = await maybeRunAutomaticBackup({ db: app.db, env: app.env, forceCheck: true });
        assert.equal(earlyCheck.reason, 'not-due', 'data changes should wait for the configured debounce period');
        await app.db.run('UPDATE system_backup_meta SET data_changed_at = ? WHERE id = 1', [now - 60_000]);
        const autoResult = await maybeRunAutomaticBackup({ db: app.db, env: app.env, forceCheck: true });
        assert.equal(autoResult.reason, 'change');
        assert.equal(dav.objects.size, 1, 'automatic change backup must still respect remote retention');
    } finally {
        await app.d1.close();
        await new Promise(resolve => dav.server.close(resolve));
    }
});

test('admin can add a backup-only WebDAV destination without mounting or changing default storage', async () => {
    const dav = await startFakeWebDAV();
    const app = await createTestApp();
    try {
        const passwordSaved = await app.json('/api/admin/backups/settings', {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: '',
            path: 'system-backups',
            frequencyHours: 24,
            retentionCount: 1,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(passwordSaved.status, 200, await passwordSaved.clone().text());

        const invalid = await app.json('/api/admin/backups/webdav-source', {
            name: 'Bad DAV', endpoint: 'ftp://dav.example.test', username: '', password: ''
        });
        assert.equal(invalid.status, 400);

        const addedResponse = await app.json('/api/admin/backups/webdav-source', {
            name: '隔离备份 WebDAV',
            endpoint: dav.endpoint,
            username: 'backup-user',
            password: 'backup-only-secret'
        });
        const added = await addedResponse.json();
        assert.equal(addedResponse.status, 200, JSON.stringify(added));
        assert.equal(added.source.id, BACKUP_WEBDAV_SOURCE_ID);
        assert.equal(added.settings.storageId, BACKUP_WEBDAV_SOURCE_ID);

        const config = await app.kv.get('config', { type: 'json' });
        assert.equal(config.backupWebDAV.backupOnly, true);
        assert.equal(config.backupWebDAV.config.password, 'backup-only-secret');
        assert.equal((config.storages || []).length, 0, 'backup-only target must not join normal file storage sources');
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE mount_source_id = ?', [BACKUP_WEBDAV_SOURCE_ID])).n, 0);

        const normalSources = await app.request('/api/admin/storages').then(response => response.json());
        assert.equal(normalSources.storages.length, 0);
        assert.equal(normalSources.defaultStorageId, null, 'adding a backup-only target must not change the default file storage');
        const dashboard = await app.request('/api/admin/backups').then(response => response.json());
        assert.ok(dashboard.storages.some(source => source.id === BACKUP_WEBDAV_SOURCE_ID && source.type === 'webdav'));
        assert.doesNotMatch(JSON.stringify(dashboard), /backup-only-secret/, 'dashboard must not expose WebDAV credentials');

        const runResponse = await app.json('/api/admin/backups/run', {});
        const run = await runResponse.json();
        assert.equal(runResponse.status, 200, JSON.stringify(run));
        assert.equal(dav.objects.size, 1);
        const archive = Buffer.from([...dav.objects.values()][0]).toString('utf8');
        const payload = await decryptBackup(archive, PASSPHRASE);
        assert.equal(payload.config.backupWebDAV.config.password, 'backup-only-secret');

        const secondRunResponse = await app.json('/api/admin/backups/run', {});
        assert.equal(secondRunResponse.status, 200, await secondRunResponse.clone().text());
        assert.equal(dav.objects.size, 1, 'retentionCount=1 should prune the older backup-only WebDAV object');
        const catalog = JSON.parse(await app.kv.get('system_backup_catalog_v1'));
        assert.equal(catalog.length, 1, 'pruned backup-only objects must also leave the catalog');

        await app.db.run('UPDATE users SET max_storage_bytes = ? WHERE username = ?', [999, 'tester']);
        const restoreResponse = await app.json('/api/admin/backups/restore-online', { backupId: catalog[0].id, replace: true });
        assert.equal(restoreResponse.status, 200, await restoreResponse.clone().text());
        assert.equal((await app.db.get('SELECT max_storage_bytes FROM users WHERE username = ?', ['tester'])).max_storage_bytes, 1073741824);
    } finally {
        await closeApp(app);
        await new Promise(resolve => dav.server.close(resolve));
    }
});

test('admin can repair and delete the backup-only WebDAV source without leaving a broken target', async () => {
    const dav = await startFakeWebDAV();
    const existingStorage = {
        id: 'existing-s3-backup',
        type: 's3',
        name: 'Existing S3 backup',
        enabled: true,
        config: {
            endpoint: 'https://s3.example.test', bucketName: 'webdisk-backups',
            accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key'
        }
    };
    const app = await createTestApp({ config: {
        storages: [existingStorage],
        defaultStorageId: existingStorage.id
    } });
    try {
        const initialSettings = await app.json('/api/admin/backups/settings', {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: existingStorage.id,
            path: 'system-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(initialSettings.status, 200, await initialSettings.clone().text());

        const addedResponse = await app.json('/api/admin/backups/webdav-source', {
            name: 'Offsite DAV',
            endpoint: dav.endpoint,
            username: 'backup-user',
            password: 'backup-only-secret'
        });
        const added = await addedResponse.json();
        assert.equal(addedResponse.status, 200, JSON.stringify(added));
        assert.equal(added.settings.storageId, BACKUP_WEBDAV_SOURCE_ID);

        // Editing a configured source must not silently switch a different destination back to it.
        const otherTargetResponse = await app.json('/api/admin/backups/settings', {
            enabled: false,
            storageId: existingStorage.id,
            path: 'system-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(otherTargetResponse.status, 200, await otherTargetResponse.clone().text());
        const repairedResponse = await app.json('/api/admin/backups/webdav-source', {
            name: 'Repaired Offsite DAV',
            endpoint: dav.endpoint,
            username: 'repaired-user',
            password: ''
        });
        const repaired = await repairedResponse.json();
        assert.equal(repairedResponse.status, 200, JSON.stringify(repaired));
        assert.equal(repaired.settings.storageId, existingStorage.id, 'editing must preserve another selected backup target');

        let config = await app.kv.get('config', { type: 'json' });
        assert.equal(config.backupWebDAV.name, 'Repaired Offsite DAV');
        assert.equal(config.backupWebDAV.config.endpoint, dav.endpoint);
        assert.equal(config.backupWebDAV.config.username, 'repaired-user');
        assert.equal(config.backupWebDAV.config.password, 'backup-only-secret', 'blank password keeps the saved secret');
        assert.deepEqual(config.storages, [existingStorage], 'the dedicated source remains outside normal storage config');
        assert.equal(config.defaultStorageId, existingStorage.id, 'repairing the source does not change file storage');
        const redactedDashboard = await app.request('/api/admin/backups').then(response => response.json());
        assert.equal(redactedDashboard.backupWebDAV.hasUsername, true);
        assert.equal(redactedDashboard.backupWebDAV.hasPassword, true);
        assert.doesNotMatch(JSON.stringify(redactedDashboard), /backup-only-secret|repaired-user/, 'dashboard must not disclose configured credentials');

        const clearCredentialsResponse = await app.json('/api/admin/backups/webdav-source', {
            name: 'Repaired Offsite DAV',
            endpoint: dav.endpoint,
            username: '',
            password: '',
            clearUsername: true,
            clearPassword: true
        });
        assert.equal(clearCredentialsResponse.status, 200, await clearCredentialsResponse.clone().text());
        config = await app.kv.get('config', { type: 'json' });
        assert.equal(config.backupWebDAV.config.username, '', 'the explicit clear-username control removes the saved username');
        assert.equal(config.backupWebDAV.config.password, '', 'the explicit clear-password control removes the saved secret');

        const dashboard = await app.request('/api/admin/backups').then(response => response.json());
        assert.deepEqual(dashboard.backupWebDAV, {
            id: BACKUP_WEBDAV_SOURCE_ID,
            name: 'Repaired Offsite DAV',
            endpoint: new URL(dav.endpoint).toString(),
            hasUsername: false,
            hasPassword: false
        });
        assert.doesNotMatch(JSON.stringify(dashboard), /backup-only-secret|repaired-user/, 'dashboard metadata must not expose stored credentials');

        const activeSettings = await app.json('/api/admin/backups/settings', {
            passphrase: '',
            enabled: true,
            storageId: BACKUP_WEBDAV_SOURCE_ID,
            path: 'system-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        });
        assert.equal(activeSettings.status, 200, await activeSettings.clone().text());
        const runResponse = await app.json('/api/admin/backups/run', {});
        assert.equal(runResponse.status, 200, await runResponse.clone().text());
        assert.equal(dav.objects.size, 1);

        const deletionResponse = await app.request('/api/admin/backups/webdav-source', { method: 'DELETE' });
        const deletion = await deletionResponse.json();
        assert.equal(deletionResponse.status, 200, JSON.stringify(deletion));
        assert.equal(deletion.removed, true);
        assert.equal(deletion.backupTargetCleared, true);
        assert.equal(deletion.automaticBackupDisabled, true);
        assert.equal(deletion.settings.enabled, false);
        assert.equal(deletion.settings.storageId, '');

        config = await app.kv.get('config', { type: 'json' });
        assert.equal(config.backupWebDAV, null, 'deleting the source clears its dedicated config');
        assert.deepEqual(config.storages, [existingStorage], 'deleting the dedicated source leaves regular sources unchanged');
        assert.equal(config.defaultStorageId, existingStorage.id);
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE mount_source_id = ?', [BACKUP_WEBDAV_SOURCE_ID])).n, 0);
        assert.equal(dav.objects.size, 1, 'deleting the connection config never deletes remote backup files');
        assert.equal(JSON.parse(await app.kv.get('system_backup_catalog_v1')).length, 1, 'online backup history is retained');

        const afterDelete = await app.request('/api/admin/backups').then(response => response.json());
        assert.equal(afterDelete.backupWebDAV, null);
        assert.equal(afterDelete.settings.enabled, false);
        assert.equal(afterDelete.settings.storageId, '');
        assert.equal(afterDelete.storages.some(source => source.id === BACKUP_WEBDAV_SOURCE_ID), false);
    } finally {
        await closeApp(app);
        await new Promise(resolve => dav.server.close(resolve));
    }
});

test('Telegram backup retention preserves every old message ID and archive for online restore', async () => {
    const originalFetch = globalThis.fetch;
    const uploaded = new Map();
    const downloadPaths = new Map();
    const requestedFileIds = [];
    let sendCount = 0;
    let deleteCount = 0;
    globalThis.fetch = async (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.pathname.endsWith('/sendDocument')) {
            sendCount++;
            const document = init.body?.get('document');
            assert.ok(document, 'Telegram request should upload the backup archive as a document');
            const bytes = new Uint8Array(await document.arrayBuffer());
            const fileId = `telegram-file-${sendCount}`;
            const messageId = 700 + sendCount;
            const filePath = `backups/${fileId}.wdbak`;
            uploaded.set(fileId, bytes);
            downloadPaths.set(filePath, bytes);
            return Response.json({ ok: true, result: { message_id: messageId, document: { file_id: fileId } } });
        }
        if (url.pathname.endsWith('/deleteMessages')) {
            deleteCount++;
            return Response.json({ ok: true, result: true });
        }
        if (url.pathname.endsWith('/getFile')) {
            const fileId = url.searchParams.get('file_id');
            requestedFileIds.push(fileId);
            const bytes = uploaded.get(fileId);
            if (!bytes) return Response.json({ ok: false, description: 'file not found' }, { status: 404 });
            return Response.json({ ok: true, result: {
                file_path: `backups/${fileId}.wdbak`,
                file_size: bytes.byteLength
            } });
        }
        if (url.pathname.startsWith('/file/bot')) {
            const filePath = url.pathname.split('/').slice(-2).join('/');
            const bytes = downloadPaths.get(filePath);
            if (!bytes) return new Response('not found', { status: 404 });
            return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } });
        }
        throw new Error(`Unexpected Telegram test request: ${url}`);
    };

    const config = {
        storages: [{
            id: 'backup-telegram', type: 'telegram', name: 'Backup Telegram', enabled: true,
            config: { botToken: 'test-bot-token', chatId: 'test-chat' }
        }],
        defaultStorageId: 'backup-telegram'
    };
    const app = await createTestApp({ config });
    try {
        const settings = {
            passphrase: PASSPHRASE,
            enabled: false,
            storageId: 'backup-telegram',
            path: 'archive-label',
            frequencyHours: 24,
            retentionCount: 1,
            backupOnChange: true,
            changeDebounceMinutes: 1
        };
        const saved = await app.json('/api/admin/backups/settings', settings);
        assert.equal(saved.status, 200, await saved.clone().text());

        const firstResult = await (await app.json('/api/admin/backups/run', {})).json();
        assert.equal(firstResult.success, true, JSON.stringify(firstResult));
        const firstCatalog = JSON.parse(await app.kv.get('system_backup_catalog_v1'));
        const first = firstCatalog[0];

        const secondResult = await (await app.json('/api/admin/backups/run', {})).json();
        assert.equal(secondResult.success, true, JSON.stringify(secondResult));
        const catalog = JSON.parse(await app.kv.get('system_backup_catalog_v1'));
        assert.equal(catalog.length, 2, 'Telegram history should stay indexed even when retentionCount is one');
        assert.equal(deleteCount, 0, 'retention cleanup must never call Telegram deleteMessages');
        assert.deepEqual(catalog.map(item => item.telegramMessageId).sort(), [701, 702]);
        assert.ok(catalog.every(item => uploaded.has(item.fileId)), 'both Telegram file IDs must remain available');

        const restoreResponse = await app.json('/api/admin/backups/restore-online', { backupId: first.id, replace: true });
        const restored = await restoreResponse.json();
        assert.equal(restoreResponse.status, 200, JSON.stringify(restored));
        assert.equal(restored.success, true);
        assert.ok(requestedFileIds.includes(first.fileId), 'online restore should download the selected historical file ID');
        assert.equal(deleteCount, 0, 'restore must not remove the Telegram archive message');
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM users WHERE username = ?', ['tester'])).n, 1);
    } finally {
        globalThis.fetch = originalFetch;
        await closeApp(app);
    }
});
