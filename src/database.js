import { DEFAULT_USER_PERMISSIONS } from './permissions.js';

const BACKUP_REVISION_TABLES = [
    'users', 'folders', 'files', 'file_versions', 'shares', 'mount_aliases',
    'mount_folder_hides', 'mounted_folder_sync_state', 'mounted_folder_sync_snapshots',
    'storage_mount_roots', 'audit_logs', 'invites', 'metrics_daily'
];
const DEFAULT_USER_PERMISSIONS_SQL = `'${JSON.stringify(DEFAULT_USER_PERMISSIONS).replace(/'/g, "''")}'`;

function diagnosticNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function diagnosticSqlShape(sql) {
    // Only SQL text is recorded; prepared-statement parameter values are never logged.
    return String(sql || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

export default class Database {
    constructor(d1, diagnostics = null) {
        this.d1 = d1;
        this.diagnostics = diagnostics?.enabled ? {
            method: String(diagnostics.method || 'UNKNOWN').toUpperCase(),
            route: String(diagnostics.route || '/'),
            queryCount: 0,
            knownRowsRead: 0,
            rowsReadCalls: 0,
            unknownReadCalls: 0,
            returnedRows: 0,
            durationMs: 0,
            queries: new Map()
        } : null;
    }

    recordDiagnostic(operation, sql, meta, elapsedMs, returnedRows = null) {
        const summary = this.diagnostics;
        if (!summary) return;

        const rowsRead = diagnosticNumber(meta?.rows_read);
        const metadataDuration = diagnosticNumber(meta?.duration);
        const durationMs = metadataDuration ?? elapsedMs;
        const shape = diagnosticSqlShape(sql);
        const key = `${operation}:${shape}`;
        let query = summary.queries.get(key);
        if (!query) {
            query = { operation, shape, calls: 0, rowsRead: 0, rowsReadCalls: 0, returnedRows: 0, durationMs: 0 };
            summary.queries.set(key, query);
        }

        summary.queryCount += 1;
        summary.durationMs += Number.isFinite(durationMs) ? durationMs : 0;
        if (returnedRows !== null && Number.isFinite(Number(returnedRows))) {
            const count = Number(returnedRows);
            summary.returnedRows += count;
            query.returnedRows += count;
        }
        query.calls += 1;
        query.durationMs += Number.isFinite(durationMs) ? durationMs : 0;
        if (rowsRead === null) {
            if (operation === 'get' || operation === 'all') summary.unknownReadCalls += 1;
        } else {
            summary.knownRowsRead += rowsRead;
            summary.rowsReadCalls += 1;
            query.rowsRead += rowsRead;
            query.rowsReadCalls += 1;
        }
    }

    flushDiagnostics() {
        const summary = this.diagnostics;
        if (!summary || summary.queryCount === 0) return;
        const topQueries = [...summary.queries.values()]
            .sort((a, b) => b.rowsRead - a.rowsRead || b.durationMs - a.durationMs)
            .slice(0, 8)
            .map(query => ({
                ...query,
                rowsRead: query.rowsReadCalls ? query.rowsRead : null,
                durationMs: Math.round(query.durationMs * 100) / 100
            }));
        console.log('[D1_DIAGNOSTICS]', JSON.stringify({
            method: summary.method,
            route: summary.route,
            queryCount: summary.queryCount,
            knownRowsRead: summary.knownRowsRead,
            rowsReadCalls: summary.rowsReadCalls,
            unknownReadCalls: summary.unknownReadCalls,
            returnedRows: summary.returnedRows,
            durationMs: Math.round(summary.durationMs * 100) / 100,
            topQueries
        }));
        this.diagnostics = null;
    }

    async initDB({ silent = false } = {}) {
        const log = silent ? () => {} : (...args) => console.log(...args);
        // ---------------------------------------------------------------------
        // 表结构（新安装）
        // ---------------------------------------------------------------------
        await this.run(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                password TEXT NOT NULL,
                is_admin INTEGER DEFAULT 0,
                max_storage_bytes INTEGER DEFAULT 1073741824,
                permissions TEXT NOT NULL DEFAULT ${DEFAULT_USER_PERMISSIONS_SQL},
                is_disabled INTEGER NOT NULL DEFAULT 0
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS folders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                parent_id INTEGER,
                user_id INTEGER NOT NULL,
                password TEXT,
                is_deleted INTEGER DEFAULT 0,
                deleted_at INTEGER,
                share_token TEXT,
                share_expires_at INTEGER,
                share_password TEXT,
                remote_sync_token TEXT,
                created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
                UNIQUE(name, parent_id, user_id)
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL,
                fileName TEXT NOT NULL,
                mimetype TEXT,
                file_id TEXT NOT NULL,
                thumb_file_id TEXT,
                tg_message_id INTEGER,
                date INTEGER,
                size INTEGER,
                folder_id INTEGER,
                user_id INTEGER NOT NULL,
                storage_type TEXT,
                remote_sync_token TEXT,
                is_deleted INTEGER DEFAULT 0,
                deleted_at INTEGER,
                share_token TEXT,
                share_expires_at INTEGER,
                share_password TEXT
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS auth_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                token TEXT NOT NULL UNIQUE,
                expires_at INTEGER NOT NULL
            );
        `);

        // ---------------------------------------------------------------------
        // 功能扩展表：文件版本历史 / 分享链接 / 审计日志 / 邀请码 / 用量统计
        // ---------------------------------------------------------------------
        await this.run(`
            CREATE TABLE IF NOT EXISTS file_versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                file_id TEXT NOT NULL,          -- 空文件为 ''
                tg_message_id INTEGER,
                thumb_file_id TEXT,
                storage_type TEXT,
                storage_id TEXT,
                size INTEGER DEFAULT 0,
                created_at INTEGER NOT NULL
            );
        `);

        // v16 generalized the journal name. Rename the v14/v15 table in place before CREATE so
        // pending leases and uncertain Telegram operation IDs remain intact across upgrades.
        const legacySaveJournal = await this.get(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webdav_save_operations'"
        );
        const genericSaveJournal = await this.get(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_save_operations'"
        );
        if (legacySaveJournal && !genericSaveJournal) {
            await this.run('ALTER TABLE webdav_save_operations RENAME TO file_save_operations');
        }

        await this.run(`
            CREATE TABLE IF NOT EXISTS file_save_operations (
                operation_id TEXT PRIMARY KEY,
                active_key TEXT UNIQUE,
                message_id TEXT NOT NULL,
                user_id INTEGER NOT NULL,
                file_row_id INTEGER NOT NULL,
                storage_id TEXT,
                storage_type TEXT NOT NULL DEFAULT 'webdav',
                mode TEXT NOT NULL,
                state TEXT NOT NULL,
                needs_restore INTEGER NOT NULL DEFAULT 0,
                upload_complete INTEGER NOT NULL DEFAULT 0,
                old_file_id TEXT,
                old_size INTEGER NOT NULL DEFAULT 0,
                old_date INTEGER NOT NULL DEFAULT 0,
                old_tg_message_id INTEGER,
                old_thumb_file_id TEXT,
                old_storage_id TEXT,
                old_storage_type TEXT,
                old_file_name TEXT,
                old_folder_id INTEGER,
                target_key TEXT NOT NULL,
                staging_key TEXT NOT NULL,
                backup_key TEXT,
                new_file_id TEXT,
                new_thumb_file_id TEXT,
                new_tg_message_id INTEGER,
                new_size INTEGER NOT NULL,
                new_sha256 TEXT NOT NULL,
                new_date INTEGER NOT NULL,
                lease_token TEXT NOT NULL,
                lease_until INTEGER NOT NULL,
                last_error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `);
        await this.run('CREATE INDEX IF NOT EXISTS idx_file_save_recovery ON file_save_operations(state, lease_until)');

        await this.run(`
            CREATE TABLE IF NOT EXISTS shares (
                token TEXT PRIMARY KEY,
                item_type TEXT NOT NULL,        -- 'file' | 'folder'
                item_id TEXT NOT NULL,          -- files.message_id 或 folders.id（文本）
                user_id INTEGER NOT NULL,
                password TEXT,                  -- bcrypt 哈希
                expires_at INTEGER,
                max_downloads INTEGER,          -- NULL 表示不限
                download_count INTEGER DEFAULT 0,
                view_count INTEGER DEFAULT 0,
                created_at INTEGER NOT NULL
            );
        `);

        // 全局挂载目录：每个用户目录树中的挂载别名映射到同一个源目录。
        // 挂载默认对所有用户可见；mount_folder_hides 只记录管理员配置的隐藏例外。
        await this.run(`
            CREATE TABLE IF NOT EXISTS mount_aliases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                mount_folder_id INTEGER NOT NULL,
                owner_user_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                alias_folder_id INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(mount_folder_id, user_id),
                UNIQUE(alias_folder_id)
            );
        `);
        await this.run(`
            CREATE TABLE IF NOT EXISTS mount_folder_hides (
                mount_folder_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                hidden_by INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY(mount_folder_id, user_id)
            );
        `);
        await this.run(`
            CREATE TABLE IF NOT EXISTS mounted_folder_sync_state (
                user_id INTEGER NOT NULL,
                folder_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'idle',
                active_token TEXT,
                completed_token TEXT,
                started_at INTEGER,
                completed_at INTEGER,
                PRIMARY KEY(user_id, folder_id)
            );
        `);
        await this.run(`
            CREATE TABLE IF NOT EXISTS mounted_folder_sync_snapshots (
                user_id INTEGER NOT NULL,
                folder_id INTEGER NOT NULL,
                sync_token TEXT NOT NULL,
                folders_json TEXT NOT NULL,
                files_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY(user_id, folder_id, sync_token)
            );
        `);
        // Reserve one canonical mount root per source. User aliases remain separate rows in folders
        // and are intentionally not subject to this uniqueness constraint.
        await this.run(`
            CREATE TABLE IF NOT EXISTS storage_mount_roots (
                source_id TEXT PRIMARY KEY,
                mount_folder_id INTEGER NOT NULL UNIQUE,
                created_at INTEGER NOT NULL,
                lease_until INTEGER,
                lease_token TEXT
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER,
                action TEXT NOT NULL,
                target TEXT,
                detail TEXT,
                ip TEXT,
                created_at INTEGER NOT NULL
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS invites (
                code TEXT PRIMARY KEY,
                created_by INTEGER NOT NULL,
                max_uses INTEGER DEFAULT 1,
                used_count INTEGER DEFAULT 0,
                expires_at INTEGER,
                created_at INTEGER NOT NULL
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS metrics_daily (
                day TEXT NOT NULL,              -- 'YYYY-MM-DD' (UTC)
                user_id INTEGER NOT NULL,
                metric TEXT NOT NULL,           -- 'upload' | 'download' | 'share_download'
                count INTEGER DEFAULT 0,
                bytes INTEGER DEFAULT 0,
                PRIMARY KEY (day, user_id, metric)
            );
        `);

        await this.run(`
            CREATE TABLE IF NOT EXISTS system_backup_meta (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                data_revision INTEGER NOT NULL DEFAULT 0,
                data_changed_at INTEGER NOT NULL DEFAULT 0,
                lease_token TEXT,
                lease_until INTEGER
            );
        `);
        await this.run(`INSERT OR IGNORE INTO system_backup_meta (id, data_revision) VALUES (1, 0)`);
        let hasBackupChangedAt = false;
        try {
            const columns = await this.all('PRAGMA table_info(system_backup_meta)');
            hasBackupChangedAt = columns.some(column => column.name === 'data_changed_at');
        } catch (error) {
            // Fall through to ALTER for legacy databases when PRAGMA introspection is unavailable.
        }
        if (!hasBackupChangedAt) {
            try {
                await this.run('ALTER TABLE system_backup_meta ADD COLUMN data_changed_at INTEGER NOT NULL DEFAULT 0');
            } catch (error) {
                if (!/duplicate|exists/i.test(error.message || '')) throw error;
            }
        }
        await this.run(`UPDATE system_backup_meta
                        SET data_changed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
                        WHERE id = 1 AND data_changed_at = 0 AND data_revision > 0`);

        // ---------------------------------------------------------------------
        // 老版本升级：补齐缺失列（列已存在时忽略）
        // ---------------------------------------------------------------------
        const migrations = [
            ['files', 'tg_message_id', 'INTEGER'],
            ['files', 'thumb_file_id', 'TEXT'],
            ['files', 'is_deleted', 'INTEGER DEFAULT 0'],
            ['files', 'deleted_at', 'INTEGER'],
            ['files', 'share_token', 'TEXT'],
            ['files', 'share_expires_at', 'INTEGER'],
            ['files', 'share_password', 'TEXT'],
            ['files', 'starred', 'INTEGER DEFAULT 0'],
            ['files', 'tags', 'TEXT'],
            ['files', 'last_opened_at', 'INTEGER'],
            ['folders', 'password', 'TEXT'],
            ['folders', 'is_deleted', 'INTEGER DEFAULT 0'],
            ['folders', 'deleted_at', 'INTEGER'],
            ['folders', 'share_token', 'TEXT'],
            ['folders', 'share_expires_at', 'INTEGER'],
            ['folders', 'share_password', 'TEXT'],
            ['folders', 'created_at', 'INTEGER'],
            ['folders', 'starred', 'INTEGER DEFAULT 0'],
            ['users', 'max_storage_bytes', 'INTEGER DEFAULT 1073741824'],
            ['users', 'permissions', `TEXT NOT NULL DEFAULT ${DEFAULT_USER_PERMISSIONS_SQL}`],
            ['users', 'is_disabled', 'INTEGER NOT NULL DEFAULT 0'],
            ['users', 'totp_secret', 'TEXT'],
            ['users', 'totp_enabled', 'INTEGER DEFAULT 0'],
            ['users', 'totp_backup_codes', 'TEXT'],
            ['users', 'totp_last_step', 'INTEGER'],
            ['auth_tokens', 'created_at', 'INTEGER'],
            ['auth_tokens', 'user_agent', 'TEXT'],
            ['auth_tokens', 'ip', 'TEXT'],
            // 多存储源：记录对象/目录实际所属的源（id 见 config.storages[].id）。
            // 老数据为 NULL，读取时回落到 storage_type 或默认源。
            ['files', 'storage_id', 'TEXT'],
            ['files', 'remote_sync_token', 'TEXT'],
            ['folders', 'storage_id', 'TEXT'],
            ['folders', 'remote_sync_token', 'TEXT'],
            ['file_versions', 'storage_id', 'TEXT'],
            // v15 journal fields are also applied after the v16 table rename for older databases.
            ['file_save_operations', 'storage_type', "TEXT NOT NULL DEFAULT 'webdav'"],
            ['file_save_operations', 'upload_complete', 'INTEGER NOT NULL DEFAULT 0'],
            ['file_save_operations', 'old_tg_message_id', 'INTEGER'],
            ['file_save_operations', 'old_thumb_file_id', 'TEXT'],
            ['file_save_operations', 'old_storage_id', 'TEXT'],
            ['file_save_operations', 'old_storage_type', 'TEXT'],
            ['file_save_operations', 'old_file_name', 'TEXT'],
            ['file_save_operations', 'old_folder_id', 'INTEGER'],
            ['file_save_operations', 'new_file_id', 'TEXT'],
            ['file_save_operations', 'new_thumb_file_id', 'TEXT'],
            ['file_save_operations', 'new_tg_message_id', 'INTEGER'],
            // 挂载点：这个目录本身不在存储后端里，内容是某个源上某个路径的映射
            ['folders', 'mount_source_id', 'TEXT'],
            ['folders', 'mount_path', 'TEXT'],
            // 这个挂载目录是「添加存储源」时自动创建的（删除源时可以连同它一起清掉）
            ['folders', 'mount_auto_created', 'INTEGER']
        ];

        for (const [table, column, type] of migrations) {
            // 先用 PRAGMA 判断列是否存在，避免每次启动都产生 “duplicate column” 错误日志
            let exists = false;
            try {
                const columns = await this.all(`PRAGMA table_info(${table})`);
                exists = columns.some(col => col.name === column);
            } catch (e) {
                // 某些环境不支持 PRAGMA，退回 ALTER + 忽略重复错误
            }
            if (exists) continue;

            try {
                await this.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
                log(`Migration: added ${table}.${column}`);
            } catch (e) {
                const message = String(e.message || '');
                if (!/duplicate|exists/i.test(message)) {
                    console.warn(`Migration Warning (${table}.${column}):`, message);
                }
            }
        }

        // A previous interrupted deployment may have created both names. Copy every legacy
        // operation before dropping the old table; retain active leases and avoid a unique-key
        // collision by assigning a temporary lease key only in that exceptional duplicate case.
        const remainingLegacySaveJournal = await this.get(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'webdav_save_operations'"
        );
        if (remainingLegacySaveJournal) {
            const sourceColumns = new Set((await this.all('PRAGMA table_info(webdav_save_operations)'))
                .map(column => column.name));
            const targetColumns = (await this.all('PRAGMA table_info(file_save_operations)'))
                .map(column => column.name);
            const fields = targetColumns.filter(column => sourceColumns.has(column));
            const legacyRows = await this.all('SELECT * FROM webdav_save_operations');
            for (const row of legacyRows) {
                const existing = await this.get(
                    'SELECT operation_id FROM file_save_operations WHERE operation_id = ?',
                    [row.operation_id]
                );
                if (existing) continue;
                const values = fields.map(field => row[field] ?? null);
                const activeKeyIndex = fields.indexOf('active_key');
                if (activeKeyIndex >= 0 && values[activeKeyIndex]) {
                    const activeConflict = await this.get(
                        'SELECT operation_id FROM file_save_operations WHERE active_key = ?',
                        [values[activeKeyIndex]]
                    );
                    if (activeConflict) values[activeKeyIndex] = `${values[activeKeyIndex]}:legacy:${row.operation_id}`;
                }
                const placeholders = fields.map(() => '?').join(', ');
                await this.run(
                    `INSERT OR IGNORE INTO file_save_operations (${fields.join(', ')}) VALUES (${placeholders})`,
                    values
                );
                const copied = await this.get(
                    'SELECT operation_id FROM file_save_operations WHERE operation_id = ?',
                    [row.operation_id]
                );
                if (!copied) throw new Error(`保存操作日志迁移未能保留 ${row.operation_id}`);
            }
            const unmerged = await this.get(
                `SELECT COUNT(*) AS count FROM webdav_save_operations legacy
                 WHERE NOT EXISTS (SELECT 1 FROM file_save_operations current
                                   WHERE current.operation_id = legacy.operation_id)`
            );
            if (Number(unmerged?.count || 0) !== 0) {
                throw new Error('保存操作日志迁移未完成，旧表保留以避免丢失恢复记录');
            }
            await this.run('DROP TABLE webdav_save_operations');
        }
        await this.run('DROP INDEX IF EXISTS idx_webdav_save_recovery');
        await this.run('CREATE INDEX IF NOT EXISTS idx_file_save_recovery ON file_save_operations(state, lease_until)');

        // ---------------------------------------------------------------------
        // 旧挂载目录逐用户授权 → 全局挂载别名映射。
        // 原已授权用户保留现有根目录别名；新表不再表达授权，未配置隐藏例外的用户都可见。
        // 迁移完成后移除旧授权表，避免旧数据继续影响访问判断。
        // ---------------------------------------------------------------------
        try {
            const legacyMountShares = await this.get(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mount_shares'"
            );
            if (legacyMountShares) {
                const rows = await this.all(
                    `SELECT owner_folder_id, owner_user_id, shared_user_id, shared_folder_id, created_at
                     FROM mount_shares`
                );
                for (const row of rows) {
                    const source = await this.get(
                        'SELECT id FROM folders WHERE id = ? AND user_id = ? AND mount_source_id IS NOT NULL',
                        [row.owner_folder_id, row.owner_user_id]
                    );
                    const alias = await this.get(
                        'SELECT id FROM folders WHERE id = ? AND user_id = ?',
                        [row.shared_folder_id, row.shared_user_id]
                    );
                    if (!source || !alias) continue;
                    await this.run(
                        `INSERT OR IGNORE INTO mount_aliases
                         (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
                         VALUES (?, ?, ?, ?, ?)`,
                        [row.owner_folder_id, row.owner_user_id, row.shared_user_id, row.shared_folder_id, row.created_at || Date.now()]
                    );
                }
                await this.run('DROP TABLE mount_shares');
                log(`Migration: 已将 ${rows.length} 条旧挂载授权转换为全局挂载别名`);
            }
        } catch (e) {
            console.warn('Migration Warning (legacy mount shares):', e.message);
        }

        // ---------------------------------------------------------------------
        // 旧版分享链接迁移：files/folders 上的 share_* 列 → shares 表（每个项目一条）
        // 迁移完成后清空旧列，保证重复执行不会把已撤销的链接“复活”。
        // ---------------------------------------------------------------------
        try {
            const legacyFiles = await this.all(
                `SELECT share_token, CAST(message_id AS TEXT) AS item_id, user_id, share_password, share_expires_at
                 FROM files WHERE share_token IS NOT NULL AND share_token != ''`
            );
            const legacyFolders = await this.all(
                `SELECT share_token, CAST(id AS TEXT) AS item_id, user_id, share_password, share_expires_at
                 FROM folders WHERE share_token IS NOT NULL AND share_token != ''`
            );
            const now = Date.now();
            for (const row of legacyFiles) {
                await this.run(
                    `INSERT OR IGNORE INTO shares (token, item_type, item_id, user_id, password, expires_at, created_at)
                     VALUES (?, 'file', ?, ?, ?, ?, ?)`,
                    [row.share_token, row.item_id, row.user_id, row.share_password, row.share_expires_at, now]
                );
            }
            for (const row of legacyFolders) {
                await this.run(
                    `INSERT OR IGNORE INTO shares (token, item_type, item_id, user_id, password, expires_at, created_at)
                     VALUES (?, 'folder', ?, ?, ?, ?, ?)`,
                    [row.share_token, row.item_id, row.user_id, row.share_password, row.share_expires_at, now]
                );
            }
            if (legacyFiles.length > 0 || legacyFolders.length > 0) {
                await this.run(`UPDATE files SET share_token = NULL, share_expires_at = NULL, share_password = NULL WHERE share_token IS NOT NULL`);
                await this.run(`UPDATE folders SET share_token = NULL, share_expires_at = NULL, share_password = NULL WHERE share_token IS NOT NULL`);
                log(`Migration: 已迁移 ${legacyFiles.length + legacyFolders.length} 条旧版分享链接`);
            }
        } catch (e) {
            console.warn('Migration Warning (legacy shares):', e.message);
        }

        // 文件分享现在限定每个文件一条；优先保留未过期的最早链接，全部过期时保留最早一条。
        const duplicateShares = await this.run(`
            DELETE FROM shares
            WHERE token IN (
                SELECT token FROM (
                    SELECT token,
                           ROW_NUMBER() OVER (
                               PARTITION BY user_id, item_id
                               ORDER BY CASE WHEN expires_at IS NULL OR expires_at = 0 OR expires_at > ? THEN 0 ELSE 1 END,
                                        created_at ASC, token ASC
                           ) AS duplicate_rank
                    FROM shares
                    WHERE item_type = 'file'
                ) ranked
                WHERE duplicate_rank > 1
            )`, [Date.now()]);
        if (duplicateShares?.meta?.changes) {
            log(`Migration: 已清理 ${duplicateShares.meta.changes} 条重复文件分享链接`);
        }
        // This index enforces a product invariant, so failure must abort schema initialization.
        await this.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_single_file_per_user ON shares(user_id, item_id) WHERE item_type = 'file'");

        // ---------------------------------------------------------------------
        // 索引（此前 schema.js 中定义但从未执行；现在真正创建）
        // ---------------------------------------------------------------------
        const indexes = [
            'CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_user_file_key ON files(user_id, file_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_folder_user_name ON files(folder_id, user_id, is_deleted, deleted_at, fileName)',
            'CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(is_deleted)',
            'CREATE INDEX IF NOT EXISTS idx_files_share ON files(share_token)',
            'CREATE INDEX IF NOT EXISTS idx_files_starred ON files(user_id, starred)',
            'CREATE INDEX IF NOT EXISTS idx_files_opened ON files(user_id, last_opened_at)',
            'CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id)',
            'CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_folders_deleted ON folders(is_deleted)',
            'CREATE INDEX IF NOT EXISTS idx_folders_share ON folders(share_token)',
            'CREATE INDEX IF NOT EXISTS idx_auth_tokens_token ON auth_tokens(token)',
            'CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_versions_file ON file_versions(message_id)',
            'CREATE INDEX IF NOT EXISTS idx_shares_item ON shares(item_type, item_id)',
            'CREATE INDEX IF NOT EXISTS idx_shares_user ON shares(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_mount_aliases_source ON mount_aliases(mount_folder_id, owner_user_id)',
            'CREATE INDEX IF NOT EXISTS idx_mount_aliases_user ON mount_aliases(user_id, alias_folder_id)',
            'CREATE INDEX IF NOT EXISTS idx_mount_folder_hides_user ON mount_folder_hides(user_id, mount_folder_id)',
            'CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at)',
            'CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at)',
            'CREATE INDEX IF NOT EXISTS idx_metrics_day ON metrics_daily(day)'
        ];
        for (const sql of indexes) {
            try {
                await this.run(sql);
            } catch (e) {
                console.warn('Index creation failed:', e.message);
            }
        }

        // 自动备份按业务数据修订号判断变化，避免每个请求都扫描所有表。
        for (const table of BACKUP_REVISION_TABLES) {
            for (const [operation, suffix] of [['INSERT', 'insert'], ['UPDATE', 'update'], ['DELETE', 'delete']]) {
                const trigger = `system_backup_rev_${table}_${suffix}`;
                await this.run(`DROP TRIGGER IF EXISTS ${trigger}`);
                await this.run(`
                    CREATE TRIGGER ${trigger}
                    AFTER ${operation} ON ${table}
                    BEGIN
                        UPDATE system_backup_meta
                        SET data_revision = data_revision + 1,
                            data_changed_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
                        WHERE id = 1;
                    END
                `);
            }
        }

        log('Database initialized.');
    }

    // 封装 D1 的 prepare 和 bind
    async run(sql, params = []) {
        const startedAt = performance.now();
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            const result = await stmt.run();
            this.recordDiagnostic('run', sql, result?.meta, performance.now() - startedAt, result?.results?.length ?? null);
            return result;
        } catch (e) {
            this.recordDiagnostic('run', sql, null, performance.now() - startedAt);
            console.error(`SQL 执行错误: ${sql}`, e);
            throw new Error('数据库操作失败: ' + e.message);
        }
    }

    async get(sql, params = []) {
        const startedAt = performance.now();
        let row = null;
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            row = await stmt.first();
            return row;
        } catch (e) {
            console.error(`SQL 查询错误 (get): ${sql}`, e);
            throw e;
        } finally {
            // D1 first() does not expose result metadata; this records its count and latency only.
            this.recordDiagnostic('get', sql, null, performance.now() - startedAt, row ? 1 : 0);
        }
    }

    async all(sql, params = []) {
        const startedAt = performance.now();
        let result = null;
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            result = await stmt.all();
            return result.results || [];
        } catch (e) {
            console.error(`SQL 查询错误 (all): ${sql}`, e);
            throw e;
        } finally {
            this.recordDiagnostic('all', sql, result?.meta, performance.now() - startedAt, result?.results?.length ?? 0);
        }
    }

    // 批量执行 (用于事务或迁移)
    async batch(statements) {
        try {
            return await this.d1.batch(statements);
        } catch (e) {
            console.error('批量操作失败', e);
            throw e;
        }
    }

    // 将 SQL/参数描述转换为 D1 prepared statements，再通过一次 batch 往返提交。
    async runBatch(statements) {
        const prepared = statements.map(({ sql, params = [] }) =>
            this.d1.prepare(sql).bind(...params)
        );
        const startedAt = performance.now();
        const results = await this.batch(prepared);
        const elapsedMs = (performance.now() - startedAt) / Math.max(1, statements.length);
        for (let index = 0; index < statements.length; index += 1) {
            const statement = statements[index];
            const result = results?.[index];
            this.recordDiagnostic('batch', statement.sql, result?.meta, elapsedMs, result?.results?.length ?? null);
        }
        return results;
    }
}
