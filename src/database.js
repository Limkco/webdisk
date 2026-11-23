export default class Database {
    constructor(d1) {
        this.d1 = d1;
    }

    async initDB() {
        // ---------------------------------------------------------------------
        // 表结构（新安装）
        // ---------------------------------------------------------------------
        await this.run(`
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                password TEXT NOT NULL,
                is_admin INTEGER DEFAULT 0,
                max_storage_bytes INTEGER DEFAULT 1073741824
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
            ['folders', 'password', 'TEXT'],
            ['folders', 'is_deleted', 'INTEGER DEFAULT 0'],
            ['folders', 'deleted_at', 'INTEGER'],
            ['folders', 'share_token', 'TEXT'],
            ['folders', 'share_expires_at', 'INTEGER'],
            ['folders', 'share_password', 'TEXT'],
            ['folders', 'created_at', 'INTEGER'],
            ['users', 'max_storage_bytes', 'INTEGER DEFAULT 1073741824']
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
                console.log(`Migration: added ${table}.${column}`);
            } catch (e) {
                const message = String(e.message || '');
                if (!/duplicate|exists/i.test(message)) {
                    console.warn(`Migration Warning (${table}.${column}):`, message);
                }
            }
        }

        // ---------------------------------------------------------------------
        // 索引（此前 schema.js 中定义但从未执行；现在真正创建）
        // ---------------------------------------------------------------------
        const indexes = [
            'CREATE INDEX IF NOT EXISTS idx_files_folder ON files(folder_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_user ON files(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(is_deleted)',
            'CREATE INDEX IF NOT EXISTS idx_files_share ON files(share_token)',
            'CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_id)',
            'CREATE INDEX IF NOT EXISTS idx_folders_user ON folders(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_folders_deleted ON folders(is_deleted)',
            'CREATE INDEX IF NOT EXISTS idx_folders_share ON folders(share_token)',
            'CREATE INDEX IF NOT EXISTS idx_auth_tokens_token ON auth_tokens(token)',
            'CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens(user_id)'
        ];
        for (const sql of indexes) {
            try {
                await this.run(sql);
            } catch (e) {
                console.warn('Index creation failed:', e.message);
            }
        }

        console.log('Database initialized.');
    }

    // 封装 D1 的 prepare 和 bind
    async run(sql, params = []) {
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            return await stmt.run();
        } catch (e) {
            console.error(`SQL 执行错误: ${sql}`, e);
            throw new Error('数据库操作失败: ' + e.message);
        }
    }

    async get(sql, params = []) {
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            return await stmt.first();
        } catch (e) {
            console.error(`SQL 查询错误 (get): ${sql}`, e);
            throw e;
        }
    }

    async all(sql, params = []) {
        try {
            const stmt = this.d1.prepare(sql).bind(...params);
            const result = await stmt.all();
            return result.results || [];
        } catch (e) {
            console.error(`SQL 查询错误 (all): ${sql}`, e);
            throw e;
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
}
