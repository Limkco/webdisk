const BACKUP_FORMAT = 'webdisk-system-backup';
const BACKUP_VERSION = 1;
// Cloudflare Workers Web Crypto rejects PBKDF2 iteration counts above 100,000.
const PBKDF2_ITERATIONS = 100_000;
const MIN_PBKDF2_ITERATIONS = 100_000;
const MAX_PBKDF2_ITERATIONS = 100_000;
const MAX_ENVELOPE_BYTES = 100 * 1024 * 1024;
const MAX_PLAINTEXT_BYTES = 120 * 1024 * 1024;
const MAX_BACKUP_ROWS = 500_000;
const SNAPSHOT_RETRY_MESSAGE = '数据库在生成备份时发生了变化，请稍后重试';
const AAD = new TextEncoder().encode(`${BACKUP_FORMAT}:v${BACKUP_VERSION}`);

// 包含账户、文件/目录元数据、分享、挂载关系、邀请码、审计与统计；不含登录令牌。
export const BACKUP_TABLES = Object.freeze([
    'users',
    'folders',
    'files',
    'file_versions',
    'shares',
    'mount_aliases',
    'mount_folder_hides',
    'mounted_folder_sync_state',
    'mounted_folder_sync_snapshots',
    'storage_mount_roots',
    'audit_logs',
    'invites',
    'metrics_daily'
]);

export const BACKUP_LIMITS = Object.freeze({
    pbkdf2Iterations: PBKDF2_ITERATIONS,
    maxEnvelopeBytes: MAX_ENVELOPE_BYTES,
    maxPlaintextBytes: MAX_PLAINTEXT_BYTES,
    maxRows: MAX_BACKUP_ROWS
});

export async function getBackupDataState(db) {
    const row = await db.get('SELECT data_revision, data_changed_at FROM system_backup_meta WHERE id = 1');
    if (!row) throw new Error('备份版本跟踪表尚未初始化，请刷新页面后重试');
    return {
        revision: Number(row.data_revision) || 0,
        changedAt: Number(row.data_changed_at) || 0
    };
}

export async function getBackupDataRevision(db) {
    return (await getBackupDataState(db)).revision;
}

export async function createBackupPayload(db, {
    config,
    settings = null,
    configRevision = 0,
    createdAt = Date.now()
} = {}) {
    const revisionBefore = await getBackupDataRevision(db);
    const tables = {};
    let rowCount = 0;

    for (const table of BACKUP_TABLES) {
        const info = await db.all(`PRAGMA table_info(${table})`);
        const columns = info.map(column => column.name);
        if (columns.length === 0) throw new Error(`备份失败：数据库表 ${table} 不存在`);
        const rows = await db.all(`SELECT * FROM ${table}`);
        rowCount += rows.length;
        if (rowCount > MAX_BACKUP_ROWS) throw new Error('备份包含的数据库记录过多，已超过安全上限');
        tables[table] = {
            columns,
            rows: rows.map(row => columns.map(column => row[column] === undefined ? null : row[column]))
        };
    }

    const revisionAfter = await getBackupDataRevision(db);
    if (revisionAfter !== revisionBefore) throw new Error(SNAPSHOT_RETRY_MESSAGE);

    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    const payload = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        createdAt: Number(createdAt) || Date.now(),
        dataRevision: revisionBefore,
        configRevision: Number(configRevision) || 0,
        config: safeConfig,
        settings: sanitizeBackupSettings(settings),
        tables
    };
    validateBackupPayload(payload);
    return payload;
}

export function sanitizeBackupSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
    const frequencyHours = clampInteger(settings.frequencyHours, 1, 8760, 24);
    const retentionCount = clampInteger(settings.retentionCount, 1, 100, 7);
    const changeDebounceMinutes = clampInteger(settings.changeDebounceMinutes, 1, 1440, 15);
    return {
        enabled: settings.enabled === true,
        storageId: typeof settings.storageId === 'string' ? settings.storageId : '',
        path: typeof settings.path === 'string' ? settings.path : 'webdisk-backups',
        frequencyHours,
        retentionCount,
        backupOnChange: settings.backupOnChange !== false,
        changeDebounceMinutes
    };
}

export function validateBackupPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('备份内容格式无效');
    }
    if (payload.format !== BACKUP_FORMAT || payload.version !== BACKUP_VERSION) {
        throw new Error('不支持此备份文件格式或版本');
    }
    if (!payload.config || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
        throw new Error('备份缺少有效的系统配置');
    }
    if (!payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)) {
        throw new Error('备份缺少数据库内容');
    }

    let rowCount = 0;
    for (const table of BACKUP_TABLES) {
        const data = payload.tables[table];
        if (!data || !Array.isArray(data.columns) || !Array.isArray(data.rows)) {
            throw new Error(`备份缺少数据库表 ${table}`);
        }
        if (data.columns.length === 0 || data.columns.length > 100
            || data.columns.some(column => typeof column !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column))) {
            throw new Error(`备份表 ${table} 的列定义无效或超过 D1 参数限制`);
        }
        if (new Set(data.columns).size !== data.columns.length) throw new Error(`备份表 ${table} 存在重复列`);
        for (const row of data.rows) {
            if (!Array.isArray(row) || row.length !== data.columns.length) throw new Error(`备份表 ${table} 的行数据无效`);
            if (row.some(value => value !== null && !['string', 'number'].includes(typeof value))) {
                throw new Error(`备份表 ${table} 含有不支持的数据类型`);
            }
        }
        rowCount += data.rows.length;
        if (rowCount > MAX_BACKUP_ROWS) throw new Error('备份包含的数据库记录过多，已超过安全上限');
    }

    const users = payload.tables.users;
    const isAdminColumn = users.columns.indexOf('is_admin');
    const disabledColumn = users.columns.indexOf('is_disabled');
    const hasActiveAdmin = isAdminColumn >= 0 && users.rows.some(row =>
        Number(row[isAdminColumn]) === 1
        && (disabledColumn < 0 || Number(row[disabledColumn]) !== 1)
    );
    if (!hasActiveAdmin) throw new Error('备份中没有可登录的管理员账户，拒绝恢复以避免锁定系统');
    return payload;
}

export async function encryptBackup(payload, passphrase) {
    validateBackupPayload(payload);
    const password = validatePassphrase(passphrase);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) throw new Error('备份内容超过安全大小上限');

    const compressed = await compress(plaintext);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, compressed.bytes));

    const envelope = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        cipher: 'AES-GCM',
        kdf: 'PBKDF2-SHA-256',
        iterations: PBKDF2_ITERATIONS,
        compression: compressed.compression,
        salt: toBase64(salt),
        iv: toBase64(iv),
        ciphertext: toBase64(ciphertext)
    };
    const serialized = JSON.stringify(envelope);
    if (new TextEncoder().encode(serialized).byteLength > MAX_ENVELOPE_BYTES) throw new Error('加密后的备份文件超过安全大小上限');
    return serialized;
}

export async function decryptBackup(serialized, passphrase) {
    const password = validatePassphrase(passphrase);
    if (typeof serialized !== 'string' || new TextEncoder().encode(serialized).byteLength > MAX_ENVELOPE_BYTES) {
        throw new Error('备份文件无效或超过大小上限');
    }

    let envelope;
    try { envelope = JSON.parse(serialized); } catch (e) { throw new Error('备份文件不是有效的 JSON 格式'); }
    if (!envelope || envelope.format !== BACKUP_FORMAT || envelope.version !== BACKUP_VERSION || envelope.cipher !== 'AES-GCM') {
        throw new Error('不支持此加密备份格式');
    }
    const iterations = Number(envelope.iterations);
    if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
        throw new Error('备份文件使用了当前运行环境不支持的 PBKDF2 次数');
    }

    let plaintext;
    try {
        const salt = fromBase64(envelope.salt);
        const iv = fromBase64(envelope.iv);
        const ciphertext = fromBase64(envelope.ciphertext);
        if (salt.byteLength !== 16 || iv.byteLength !== 12 || ciphertext.byteLength > MAX_ENVELOPE_BYTES) {
            throw new Error('invalid encryption metadata');
        }
        const key = await deriveKey(password, salt, iterations);
        plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, ciphertext));
    } catch (e) {
        throw new Error('解密失败：密码错误或备份文件已损坏');
    }

    const raw = await decompress(plaintext, envelope.compression);
    if (raw.byteLength > MAX_PLAINTEXT_BYTES) throw new Error('解密后的备份内容超过安全大小上限');
    let payload;
    try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch (e) { throw new Error('解密后的备份内容无效'); }
    return validateBackupPayload(payload);
}

export async function restoreDatabase(db, payload) {
    validateBackupPayload(payload);
    const stageSuffix = crypto.randomUUID().replace(/-/g, '');
    const staged = [];

    try {
        for (const table of BACKUP_TABLES) {
            const data = payload.tables[table];
            const actualColumns = (await db.all(`PRAGMA table_info(${table})`)).map(column => column.name);
            if (actualColumns.length === 0) throw new Error(`恢复失败：目标数据库缺少表 ${table}`);
            const unknown = data.columns.filter(column => !actualColumns.includes(column));
            if (unknown.length) throw new Error(`恢复失败：目标数据库表 ${table} 不支持列 ${unknown.join(', ')}`);

            const stageTable = `backup_stage_${stageSuffix}_${table}`;
            await db.run(`CREATE TABLE ${stageTable} AS SELECT * FROM ${table} WHERE 0`);
            staged.push(stageTable);

            if (data.rows.length === 0) continue;
            const columnSql = data.columns.map(column => `"${column}"`).join(', ');
            const rowsPerStatement = Math.max(1, Math.floor(100 / data.columns.length));
            const rowPlaceholders = `(${data.columns.map(() => '?').join(', ')})`;
            const insertStatements = [];
            for (let index = 0; index < data.rows.length; index += rowsPerStatement) {
                const rows = data.rows.slice(index, index + rowsPerStatement);
                insertStatements.push({
                    sql: `INSERT INTO ${stageTable} (${columnSql}) VALUES ${rows.map(() => rowPlaceholders).join(', ')}`,
                    params: rows.flat()
                });
                if (insertStatements.length === 100) {
                    await db.runBatch(insertStatements.splice(0));
                }
            }
            if (insertStatements.length) await db.runBatch(insertStatements);
        }

        // Older backups may predate the one-link-per-file constraint. Normalize their staging
        // rows before replacing live tables so legacy archives remain restorable after v13.
        const stagedShares = `backup_stage_${stageSuffix}_shares`;
        await db.run(`
            DELETE FROM ${stagedShares}
            WHERE token IN (
                SELECT token FROM (
                    SELECT token,
                           ROW_NUMBER() OVER (
                               PARTITION BY user_id, item_id
                               ORDER BY CASE WHEN expires_at IS NULL OR expires_at = 0 OR expires_at > ? THEN 0 ELSE 1 END,
                                        created_at ASC, token ASC
                           ) AS duplicate_rank
                    FROM ${stagedShares}
                    WHERE item_type = 'file'
                ) ranked
                WHERE duplicate_rank > 1
            )`, [Date.now()]);

        // D1 batch 在单次 batch 内事务化提交；先完整写入 staging，再原子替换业务表。
        const replacement = [{ sql: 'DELETE FROM auth_tokens' }];
        for (const table of [...BACKUP_TABLES].reverse()) replacement.push({ sql: `DELETE FROM ${table}` });
        for (const table of BACKUP_TABLES) {
            const columns = payload.tables[table].columns.map(column => `"${column}"`).join(', ');
            replacement.push({
                sql: `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM backup_stage_${stageSuffix}_${table}`
            });
        }
        replacement.push({
            sql: `UPDATE mounted_folder_sync_state
                  SET status = 'idle', active_token = NULL, started_at = NULL`
        });
        replacement.push({
            sql: 'UPDATE storage_mount_roots SET lease_until = NULL, lease_token = NULL'
        });
        await db.runBatch(replacement);
    } finally {
        for (const table of staged.reverse()) {
            try { await db.run(`DROP TABLE IF EXISTS ${table}`); } catch (e) { /* 留下的临时表不影响主数据 */ }
        }
    }
}

export function validatePassphrase(passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
        throw new Error('备份口令未配置');
    }
    return passphrase;
}

function clampInteger(value, minimum, maximum, fallback) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) return fallback;
    return parsed;
}

async function deriveKey(passphrase, salt, iterations) {
    const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
        { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
        material,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

function toBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return btoa(binary);
}

function fromBase64(value) {
    if (typeof value !== 'string' || value.length > MAX_ENVELOPE_BYTES * 2) throw new Error('invalid base64');
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
}

async function compress(bytes) {
    if (typeof CompressionStream !== 'function' || typeof Blob !== 'function' || typeof Response !== 'function') {
        return { bytes, compression: 'none' };
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), compression: 'gzip' };
}

async function decompress(bytes, compression) {
    if (compression === 'none') return bytes;
    if (compression !== 'gzip' || typeof DecompressionStream !== 'function' || typeof Blob !== 'function' || typeof Response !== 'function') {
        throw new Error('不支持此备份压缩格式');
    }
    try {
        let total = 0;
        const bounded = new TransformStream({
            transform(chunk, controller) {
                total += chunk.byteLength;
                if (total > MAX_PLAINTEXT_BYTES) throw new Error('decompressed backup exceeds limit');
                controller.enqueue(chunk);
            }
        });
        const stream = new Blob([bytes]).stream()
            .pipeThrough(new DecompressionStream('gzip'))
            .pipeThrough(bounded);
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e) {
        if (/exceeds limit/.test(e.message || '')) throw new Error('解密后的备份内容超过安全大小上限');
        throw new Error('备份解压失败，文件可能已损坏');
    }
}
