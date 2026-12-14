import { encrypt, decrypt } from './crypto.js';
import { normalizeMountPath, toSafeStorageKey } from './storage/keys.js';
import { defaultStorageId, listStorages } from './storage/index.js';
import { DEFAULT_USER_PERMISSIONS, normalizeUserPermissions } from './permissions.js';

// [修复] 增加 tg_message_id 字段
// storage_id：多存储源下对象实际所属的源（老数据为 NULL，读取时回落到 storage_type）
export const ALL_FILE_COLUMNS = `
    fileName, mimetype, file_id, thumb_file_id, tg_message_id, date, size, folder_id, user_id, storage_type, storage_id, is_deleted, deleted_at, starred, tags, last_opened_at
`;

export const SAFE_SELECT_MESSAGE_ID = `CAST(message_id AS TEXT) AS message_id`;
const SAFE_SELECT_ID_AS_TEXT = `CAST(message_id AS TEXT) AS id`;

// =================================================================================
// 1. 辅助功能
// =================================================================================

export async function getUniqueName(db, folderId, originalName, userId, type) {
    const table = type === 'file' ? 'files' : 'folders';
    const col = type === 'file' ? 'fileName' : 'name';
    const parentCol = type === 'file' ? 'folder_id' : 'parent_id';
    
    // 基础检查
    const exists = await db.get(
        `SELECT 1 as exists_flag FROM ${table} WHERE ${col} = ? AND ${parentCol} = ? AND user_id = ? AND deleted_at IS NULL`, 
        [originalName, folderId, userId]
    );
    
    if (!exists) return originalName;

    // 生成新名字
    let name = originalName;
    let ext = '';
    if (type === 'file') {
        const lastDotIndex = originalName.lastIndexOf('.');
        if (lastDotIndex !== -1 && lastDotIndex !== 0) {
            name = originalName.substring(0, lastDotIndex);
            ext = originalName.substring(lastDotIndex);
        }
    }

    let counter = 1;
    while (true) {
        const newName = `${name} (${counter})${ext}`;
        const check = await db.get(
            `SELECT 1 as exists_flag FROM ${table} WHERE ${col} = ? AND ${parentCol} = ? AND user_id = ? AND deleted_at IS NULL`, 
            [newName, folderId, userId]
        );
        if (!check) return newName;
        counter++;
    }
}

function formatSize(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// =================================================================================
// 通用校验：安全的文件/文件夹名
// - 禁止路径分隔符、控制字符、Windows 保留字符、"." / ".."
// - 统一 NFC，去掉首尾空白，限制长度
// =================================================================================
const MAX_NAME_LENGTH = 200;
// Cloudflare D1 每条查询最多 100 个绑定参数（https://developers.cloudflare.com/d1/platform/limits/）。
// IN (...) 列表还要再加 1-2 个固定参数，所以分块大小取 90，留出余量。
export const SQL_CHUNK_SIZE = 90;

function chunkArray(items, size = SQL_CHUNK_SIZE) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

export function sanitizeName(name) {
    if (typeof name !== 'string') return null;

    let value = name.normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    // 路径分隔符与平台非法字符统一替换，避免存储 Key / ZIP 路径穿越
    value = value.replace(/[\\/:*?"<>|]/g, '_');
    value = value.replace(/\s+/g, ' ').trim();
    value = value.replace(/^\.+$/, '_');

    if (value.length > MAX_NAME_LENGTH) {
        const dot = value.lastIndexOf('.');
        const ext = dot > 0 ? value.slice(dot) : '';
        value = value.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
    }

    if (!value || value === '.' || value === '..') return null;
    return value;
}

// 返回“最近的已锁定祖先目录”（含自身），用于统一访问控制。
// 以已访问 ID 集合检测脏数据中的环，而不是在固定深度处停止，否则深层目录可能绕过锁定。
export async function findLockedAncestor(db, folderId, userId) {
    if (!folderId) return null;
    return await db.get(
        `
        WITH RECURSIVE chain(id, parent_id, password, name, depth, visited) AS (
            SELECT id, parent_id, password, name, 0, printf(',%d,', id)
            FROM folders WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT f.id, f.parent_id, f.password, f.name, chain.depth + 1,
                   chain.visited || printf('%d,', f.id)
            FROM folders f
            JOIN chain ON f.id = chain.parent_id
            WHERE f.user_id = ? AND instr(chain.visited, printf(',%d,', f.id)) = 0
        )
        SELECT id, name FROM chain
        WHERE password IS NOT NULL AND password != ''
        ORDER BY depth ASC
        LIMIT 1
        `,
        [folderId, userId, userId]
    );
}

// 判断 nodeId 是否位于 ancestorId 的子树中（用于阻止把目录移动到自己的子孙里）。
// UNION 对已经访问过的祖先去重，既能遍历任意深度，也能在脏数据有环时终止。
export async function isDescendant(db, ancestorId, nodeId, userId) {
    if (!ancestorId || !nodeId) return false;
    if (Number(ancestorId) === Number(nodeId)) return true;

    const row = await db.get(
        `
        WITH RECURSIVE chain(id, parent_id) AS (
            SELECT id, parent_id FROM folders WHERE id = ? AND user_id = ?
            UNION
            SELECT f.id, f.parent_id
            FROM folders f
            JOIN chain ON f.id = chain.parent_id
            WHERE f.user_id = ?
        )
        SELECT 1 AS found FROM chain WHERE id = ? LIMIT 1
        `,
        [nodeId, userId, userId, ancestorId]
    );
    return !!row;
}

// 检查一组目录（含全部子孙）中是否存在受密码保护的目录。
// 删除 / 移动 / 合并前必须调用，避免绕过子目录锁。
export async function findLockedDescendantName(db, folderIds, userId) {
    for (const folderId of (folderIds || [])) {
        if (!folderId) continue;
        const row = await db.get(
            `
            WITH RECURSIVE sub(id, parent_id, password, name) AS (
                SELECT id, parent_id, password, name
                FROM folders WHERE id = ? AND user_id = ?
                UNION
                SELECT f.id, f.parent_id, f.password, f.name
                FROM folders f
                JOIN sub ON f.parent_id = sub.id
                WHERE f.user_id = ?
            )
            SELECT name FROM sub
            WHERE password IS NOT NULL AND password != ''
            LIMIT 1
            `,
            [folderId, userId, userId]
        );
        if (row) return row.name;
    }
    return null;
}

// 处理因“软删除”文件导致的唯一约束冲突
async function handleTrashConflict(db, table, nameCol, parentCol, nameVal, parentVal, userId) {
    const idCol = table === 'files' ? 'message_id' : 'id';
    const row = await db.get(
        `SELECT ${idCol} AS pk FROM ${table} WHERE ${nameCol} = ? AND ${parentCol} = ? AND user_id = ? AND deleted_at IS NOT NULL`,
        [nameVal, parentVal, userId]
    );

    if (row) {
        const trashName = `${nameVal}_deleted_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        await db.run(`UPDATE ${table} SET ${nameCol} = ? WHERE ${idCol} = ?`, [trashName, row.pk]);
        return true;
    }
    return false; 
}

// =================================================================================
// 2. 用户管理
// =================================================================================

export async function createUser(db, username, hashedPassword) {
    const sql = `INSERT INTO users (username, password, is_admin, max_storage_bytes) VALUES (?, ?, 0, 1073741824)`;
    const result = await db.run(sql, [username, hashedPassword]);
    let newId = result?.meta?.last_row_id;
    if (!newId) {
        const u = await findUserByName(db, username);
        newId = u.id;
    }
    return { id: newId, username };
}

export async function findUserByName(db, username) {
    return await db.get("SELECT * FROM users WHERE username = ?", [username]);
}

export async function findUserById(db, id) {
    return await db.get("SELECT * FROM users WHERE id = ?", [id]);
}

export async function setUserPermissions(db, userId, permissions, isDisabled) {
    const normalized = normalizeUserPermissions(permissions);
    const result = await db.run(
        'UPDATE users SET permissions = ?, is_disabled = ? WHERE id = ?',
        [JSON.stringify(normalized), isDisabled ? 1 : 0, userId]
    );
    if (!(result?.meta?.changes > 0)) return { success: false };
    if (isDisabled) await deleteAuthTokensForUser(db, userId);
    return { success: true, permissions: normalized, isDisabled: !!isDisabled };
}

export async function changeUserPassword(db, userId, newHashedPassword) {
    const sql = `UPDATE users SET password = ? WHERE id = ?`;
    const result = await db.run(sql, [newHashedPassword, userId]);
    return { success: true, changes: result.meta.changes };
}

export async function listAllUsers(db) {
    const sql = `SELECT id, username FROM users ORDER BY username ASC`;
    return await db.all(sql);
}

export async function deleteUser(db, userId) {
    const sql = `DELETE FROM users WHERE id = ? AND LOWER(username) != 'admin'`;
    const result = await db.run(sql, [userId]);
    return { success: true, changes: result.meta.changes };
}

export async function deleteAuthTokensForUser(db, userId, exceptToken = null) {
    if (exceptToken) {
        await db.run('DELETE FROM auth_tokens WHERE user_id = ? AND token != ?', [userId, exceptToken]);
    } else {
        await db.run('DELETE FROM auth_tokens WHERE user_id = ?', [userId]);
    }
    return { success: true };
}

// 收集用户目录树中的文件夹 ID（用于识别共享挂载点的本地镜像记录）。
export async function collectFolderSubtreeIds(db, userId, rootFolderIds = []) {
    const rows = await db.all('SELECT id, parent_id FROM folders WHERE user_id = ?', [userId]);
    const children = new Map();
    for (const row of rows) {
        const parentKey = row.parent_id == null ? '' : String(row.parent_id);
        if (!children.has(parentKey)) children.set(parentKey, []);
        children.get(parentKey).push(String(row.id));
    }

    const collected = new Set();
    const queue = rootFolderIds.map(String);
    while (queue.length > 0) {
        const current = queue.pop();
        if (!current || collected.has(current)) continue;
        collected.add(current);
        for (const child of children.get(current) || []) queue.push(child);
    }
    return collected;
}

// 删除用户及其全部数据（先清理个人存储对象，再删除数据库行）。
// 全局挂载中的镜像记录只删元数据，不能因此删除其他用户仍在使用的远端内容。
export async function deleteUserWithData(db, storage, userId, resolveStorage = null) {
    const user = await findUserById(db, userId);
    if (!user) throw new Error('用户不存在');
    if (String(user.username).toLowerCase() === 'admin') throw new Error('不能删除默认管理员账号');

    const ownedMountRoots = await db.all(`
        SELECT f.id FROM folders f
        WHERE f.user_id = ? AND f.mount_source_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM mount_aliases ma
              WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
          )
    `, [userId]);
    const mappedMountRoots = await db.all(
        `SELECT alias_folder_id AS id FROM mount_aliases WHERE user_id = ?
         UNION SELECT id FROM folders WHERE user_id = ? AND mount_source_id IS NOT NULL`,
        [userId, userId]
    );
    const globalFolderIds = await collectFolderSubtreeIds(db, userId, mappedMountRoots.map(row => row.id));

    // 删除挂载拥有者账号会移除其他用户的挂载入口和镜像元数据，但保留远端对象。
    // 先读取并清理该账号的私有对象；若存储删除失败，保留其挂载与数据库记录供重试。
    const files = await db.all(
        `SELECT ${SAFE_SELECT_MESSAGE_ID}, file_id, tg_message_id, thumb_file_id, storage_type, storage_id, folder_id FROM files WHERE user_id = ?`,
        [userId]
    );
    const folders = await db.all(`SELECT id FROM folders WHERE user_id = ?`, [userId]);
    const ownedFiles = files.filter(file => !globalFolderIds.has(String(file.folder_id)));
    const ownedFolders = folders.filter(folder => !globalFolderIds.has(String(folder.id)));
    const { getVersionsForFiles, deleteVersionsForUser } = await import('./versions.js');
    const versions = ownedFiles.length > 0
        ? await getVersionsForFiles(db, ownedFiles.map(f => f.message_id), userId)
        : [];
    const mountedFiles = files.filter(file => globalFolderIds.has(String(file.folder_id)));
    const mountedVersions = mountedFiles.length > 0
        ? await getVersionsForFiles(db, mountedFiles.map(file => file.message_id), userId)
        : [];

    await removeStoredObjects(storage, ownedFiles, ownedFolders, userId, resolveStorage);
    await removeStoredObjects(storage, versions, [], userId, resolveStorage);
    // Version objects are private to this account even when their source file is mounted.
    // Remove them without touching the shared live objects.
    await removeStoredObjects(storage, mountedVersions, [], userId, resolveStorage);

    for (const mount of ownedMountRoots) {
        await removeGlobalMountAliases(db, mount.id, { storage, resolveStorage });
    }

    await deleteVersionsForUser(db, userId);
    // A deleted administrator's historic hide decisions remain in effect; hidden_by is audit metadata, not access state.
    await db.run('DELETE FROM mount_folder_hides WHERE user_id = ?', [userId]);
    await db.run('DELETE FROM mount_aliases WHERE user_id = ? OR owner_user_id = ?', [userId, userId]);
    await db.run(`DELETE FROM shares WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM audit_logs WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM metrics_daily WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM invites WHERE created_by = ?`, [userId]);
    await db.run(`DELETE FROM files WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM folders WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM auth_tokens WHERE user_id = ?`, [userId]);
    await db.run(`DELETE FROM users WHERE id = ?`, [userId]);

    return { success: true, deletedFiles: files.length, deletedFolders: folders.length };
}

// =================================================================================
// 3. 配额管理
// =================================================================================

export async function getUserQuota(db, userId) {
    const user = await db.get("SELECT max_storage_bytes FROM users WHERE id = ?", [userId]);
    // 挂载目录中的文件镜像也属于当前用户可访问的内容，纳入个人配额；共享源总用量另由源级统计去重。
    const usage = await db.get(`
        SELECT COALESCE(SUM(size), 0) AS total_size
        FROM files
        WHERE user_id = ? AND COALESCE(is_deleted, 0) = 0 AND deleted_at IS NULL
    `, [userId]);

    let maxStorage = 1073741824;
    if (user && user.max_storage_bytes !== null && user.max_storage_bytes !== undefined) {
        maxStorage = user.max_storage_bytes;
    }

    return {
        max: maxStorage,
        used: Number(usage?.total_size) || 0
    };
}

export async function checkQuota(db, userId, incomingSize) {
    const quota = await getUserQuota(db, userId);
    if (quota.max === 0) return true; 
    return (quota.used + incomingSize) <= quota.max;
}

// =============================================================================
// 源级配额 / 统计
// -----------------------------------------------------------------------------
// 文件所属的源 = 它所在目录的实际归属（目录可继承父目录的源，挂载点取所挂的源）。
// 一张递归 CTE 就能从 folders 推出「每个目录最终属于哪个源」，再按文件聚合。
// 老单源部署：folders.storage_id 全为 NULL → 归到 fallbackStorageId（默认源）。
// =============================================================================

// 递归 CTE：目录 → 源。挂载点优先取 mount_source_id，否则继承父目录，最后回落默认源。
const FOLDER_SOURCE_CTE = `
    WITH RECURSIVE resolved(id, source_id) AS (
        SELECT f.id,
               CASE
                   WHEN f.mount_source_id IS NOT NULL THEN f.mount_source_id
                   WHEN f.storage_id IS NOT NULL THEN f.storage_id
                   WHEN f.parent_id IS NULL THEN ?
                   ELSE NULL
               END
        FROM folders f
        WHERE f.parent_id IS NULL
        UNION ALL
        SELECT f.id,
               CASE
                   WHEN f.mount_source_id IS NOT NULL THEN f.mount_source_id
                   WHEN f.storage_id IS NOT NULL THEN f.storage_id
                   ELSE r.source_id
               END
        FROM folders f
        JOIN resolved r ON f.parent_id = r.id
    )
`;

/**
 * 每个源的实际占用（只算未删除、未进回收站的文件；版本历史不计入，与全局配额口径一致）。
 * @returns {Map<string, {bytes:number, files:number}>}
 */
export async function getSourceUsage(db, fallbackStorageId = null) {
    const rows = await db.all(
        `${FOLDER_SOURCE_CTE}
         SELECT source_id, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
         FROM (
             SELECT COALESCE(fi.storage_id, r.source_id, ?) AS source_id,
                    CASE WHEN fi.file_id IS NULL OR fi.file_id = ''
                         THEN 'message:' || CAST(fi.message_id AS TEXT)
                         ELSE 'object:' || fi.file_id END AS object_key,
                    MAX(COALESCE(fi.size, 0)) AS size
             FROM files fi
             JOIN resolved r ON fi.folder_id = r.id
             WHERE fi.is_deleted = 0 AND fi.deleted_at IS NULL
             GROUP BY source_id, object_key
         ) physical_files
         GROUP BY source_id`,
        // 占位符顺序：递归 CTE 1 个 + 文件源回退 1 个。
        [fallbackStorageId, fallbackStorageId]
    );
    const usage = new Map();
    for (const row of rows) {
        usage.set(row.source_id, { bytes: Number(row.bytes) || 0, files: Number(row.files) || 0 });
    }
    return usage;
}

/** 汇总所有已配置存储源的占用与容量上限；任一源不限额时总上限为 0（表示无限）。 */
export async function getStorageUsageSummary(db, sources, fallbackStorageId = null) {
    const uniqueSources = new Map();
    if (Array.isArray(sources)) {
        for (const source of sources) {
            if (source && source.id) uniqueSources.set(String(source.id), source);
        }
    }
    const configuredSources = [...uniqueSources.values()];
    if (configuredSources.length === 0) return { max: null, used: 0 };

    const usage = await getSourceUsage(db, fallbackStorageId);
    let totalUsed = 0;
    let totalMax = 0;
    let hasUnlimitedSource = false;

    for (const source of configuredSources) {
        const sourceUsage = usage.get(String(source.id));
        const bytes = Number(sourceUsage?.bytes);
        if (Number.isFinite(bytes) && bytes > 0) totalUsed += bytes;

        const sourceMax = Number(source.quotaBytes);
        if (!Number.isFinite(sourceMax) || sourceMax <= 0) {
            hasUnlimitedSource = true;
        } else {
            totalMax += sourceMax;
        }
    }

    return { max: hasUnlimitedSource ? 0 : totalMax, used: totalUsed };
}

/** 单个源的实际占用 */
export async function getSingleSourceUsage(db, sourceId, fallbackStorageId = sourceId) {
    // 按物理对象去重：同一 WebDAV 路径被多个用户共享时，只计一次源占用。
    const row = await db.get(
        `${FOLDER_SOURCE_CTE}
         SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes
         FROM (
             SELECT COALESCE(fi.storage_id, r.source_id, ?) AS resolved_source_id,
                    CASE WHEN fi.file_id IS NULL OR fi.file_id = ''
                         THEN 'message:' || CAST(fi.message_id AS TEXT)
                         ELSE 'object:' || fi.file_id END AS object_key,
                    MAX(COALESCE(fi.size, 0)) AS size
             FROM files fi
             JOIN resolved r ON fi.folder_id = r.id
             WHERE fi.is_deleted = 0 AND fi.deleted_at IS NULL
             GROUP BY resolved_source_id, object_key
         ) physical_files
         WHERE resolved_source_id = ?`,
        [fallbackStorageId, fallbackStorageId, sourceId]
    );
    return { bytes: Number(row?.bytes) || 0, files: Number(row?.files) || 0 };
}

/**
 * 源级配额检查：quotaBytes 为空/0 表示不限。
 * @returns {{allowed:boolean, used:number, max:number}}
 */
export async function checkSourceQuota(db, sourceId, incomingBytes, quotaBytes, fallbackStorageId = sourceId) {
    const max = Number(quotaBytes) || 0;
    if (max <= 0) return { allowed: true, used: 0, max: 0 };
    if (incomingBytes <= 0) return { allowed: true, used: 0, max };
    const { bytes } = await getSingleSourceUsage(db, sourceId, fallbackStorageId);
    return { allowed: bytes + incomingBytes <= max, used: bytes, max };
}

export async function listAllUsersWithQuota(db) {
    const sql = `SELECT id, username, is_admin, max_storage_bytes, permissions, is_disabled FROM users ORDER BY is_admin DESC, username ASC`;
    const users = await db.all(sql);
    if (users.length === 0) return [];
    const userIds = users.map(u => u.id);
    const usageMap = new Map();
    // 用户很多时同样要分块，避免超过 D1 的绑定参数上限
    for (const chunk of chunkArray(userIds)) {
        const placeholders = chunk.map(() => '?').join(',');
        const usageSql = `
            SELECT user_id, COALESCE(SUM(size), 0) AS total_size
            FROM files
            WHERE user_id IN (${placeholders})
              AND COALESCE(is_deleted, 0) = 0 AND deleted_at IS NULL
            GROUP BY user_id`;
        const usageData = await db.all(usageSql, chunk);
        for (const row of usageData) usageMap.set(row.user_id, Number(row.total_size) || 0);
    }
    
    return users.map(user => {
        let maxBytes = 1073741824;
        if (user.max_storage_bytes !== null && user.max_storage_bytes !== undefined) {
            maxBytes = user.max_storage_bytes;
        }

        return {
            id: user.id, 
            username: user.username, 
            is_admin: user.is_admin,
            max_storage_bytes: maxBytes,
            permissions: normalizeUserPermissions(user.permissions),
            is_disabled: !!user.is_disabled,
            used_storage_bytes: usageMap.get(user.id) || 0
        };
    });
}

export async function setMaxStorageForUser(db, userId, maxBytes) {
    const value = Number(maxBytes);
    if (!Number.isFinite(value) || value < 0) {
        throw new Error('配额必须是非负数字（0 表示无限制）');
    }
    const sql = `UPDATE users SET max_storage_bytes = ? WHERE id = ?`;
    const result = await db.run(sql, [Math.floor(value), userId]);
    return { success: result.meta.changes > 0, changes: result.meta.changes };
}

// =================================================================================
// 4. 文件操作
// =================================================================================

export async function addFile(db, fileData, folderId = 1, userId, storageType, storageId = null) {
    const { message_id, mimetype, file_id, thumb_file_id, tg_message_id, date, size } = fileData;
    const fileName = sanitizeName(fileData.fileName);
    if (!fileName) throw new Error('文件名无效');
    
    const sql = `INSERT INTO files (message_id, fileName, mimetype, file_id, thumb_file_id, tg_message_id, date, size, folder_id, user_id, storage_type, storage_id, is_deleted)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`;
    
    try {
        const result = await db.run(sql, [message_id, fileName, mimetype, file_id, thumb_file_id ?? null, tg_message_id ?? null, date, size, folderId, userId, storageType, storageId]);
        return { success: true, id: result.meta.last_row_id || 0, fileId: message_id };
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
            const resolved = await handleTrashConflict(db, 'files', 'fileName', 'folder_id', fileName, folderId, userId);
            if (resolved) {
                const retryResult = await db.run(sql, [message_id, fileName, mimetype, file_id, thumb_file_id ?? null, tg_message_id ?? null, date, size, folderId, userId, storageType, storageId]);
                return { success: true, id: retryResult.meta.last_row_id || 0, fileId: message_id };
            }
        }
        throw err;
    }
}

export async function updateFile(db, fileId, updates, userId) {
    if (updates && updates.fileName !== undefined) {
        updates = { ...updates, fileName: sanitizeName(updates.fileName) };
        if (!updates.fileName) throw new Error('文件名无效');
    }
    const fields = []; const values = [];
    const validKeys = ['fileName', 'mimetype', 'file_id', 'thumb_file_id', 'tg_message_id', 'size', 'date', 'message_id', 'storage_type', 'storage_id', 'starred', 'tags', 'last_opened_at'];
    // 只有内容相关字段被更新时才算“触碰内容”
    const contentKeys = new Set(['fileName', 'mimetype', 'file_id', 'thumb_file_id', 'tg_message_id', 'size', 'date', 'message_id', 'storage_type', 'storage_id']);
    let touchesContent = false;
    for (const key in updates) {
        if (Object.hasOwnProperty.call(updates, key) && validKeys.includes(key)) {
            fields.push(`${key} = ?`);
            values.push(updates[key]);
            if (contentKeys.has(key)) touchesContent = true;
        }
    }
    // 仅更新元数据（收藏/标签/最近访问）时不要顺带还原回收站中的项目
    if (touchesContent) {
        fields.push('is_deleted = 0');
        fields.push('deleted_at = NULL');
    }
    
    if (fields.length === 0) return { success: true, changes: 0 };
    values.push(fileId, userId);
    const sql = `UPDATE files SET ${fields.join(', ')} WHERE message_id = ? AND user_id = ?`;
    const result = await db.run(sql, values);
    return { success: true, changes: result.meta.changes };
}

export async function getFilesByIds(db, messageIds, userId, { includeDeleted = false, allowHiddenMounts = false } = {}) {
    if (!messageIds || messageIds.length === 0) return [];
    const results = [];
    const deletedFilter = includeDeleted
        ? '1 = 1'
        : 'fi.is_deleted = 0 AND fi.deleted_at IS NULL AND fs.is_path_deleted = 0';
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    for (const chunk of chunkArray(messageIds)) {
        const placeholders = chunk.map(() => '?').join(',');
        const sql = VISIBLE_FOLDER_CTE + `
            SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}
            FROM files fi JOIN folder_status fs ON fs.id = fi.folder_id
            WHERE fi.message_id IN (${placeholders}) AND fi.user_id = ?
              AND ${deletedFilter} AND ${hiddenFilter}`;
        results.push(...await db.all(sql, [userId, userId, ...chunk, userId]));
    }
    return results;
}

export async function checkFileExist(db, folderId, fileName, userId) {
    const result = await db.get(
        "SELECT 1 FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL", 
        [folderId, fileName, userId]
    );
    return !!result;
}

// =================================================================================
// 5. 文件夹操作
// =================================================================================

export async function createFolder(db, name, parentId, userId, storageId = null, options = {}) {
    // 根目录在数据库中以 "/" 作为名称，不能走 sanitizeName（会变成 "_"）
    if (name !== '/') {
        name = sanitizeName(name);
        if (!name) throw new Error('文件夹名称无效');
    }

    const mountPath = options?.mountPath ?? null;
    const remoteSyncToken = options?.remoteSyncToken ?? null;
    const sql = `INSERT INTO folders
                 (name, parent_id, user_id, storage_id, mount_path, remote_sync_token, is_deleted)
                 VALUES (?, ?, ?, ?, ?, ?, 0)`;
    const insertParams = [name, parentId, userId, storageId, mountPath, remoteSyncToken];
    try {
        const result = await db.run(sql, insertParams);
        let newId = result?.meta?.last_row_id;
        if (!newId) {
            let querySql = ""; let params = [];
            if (parentId === null) { querySql = "SELECT id FROM folders WHERE name = ? AND parent_id IS NULL AND user_id = ?"; params = [name, userId]; } 
            else { querySql = "SELECT id FROM folders WHERE name = ? AND parent_id = ? AND user_id = ?"; params = [name, parentId, userId]; }
            const row = await db.get(querySql, params);
            if (row) newId = row.id;
        }
        return { success: true, id: newId };
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
            const whereClause = parentId === null ? "parent_id IS NULL" : "parent_id = ?";
            const params = parentId === null ? [name, userId] : [name, parentId, userId];
            const row = await db.get(`SELECT id, deleted_at FROM folders WHERE name = ? AND ${whereClause} AND user_id = ?`, params); 
            
            if (row) {
                if (row.deleted_at !== null) {
                    const trashName = `${name}_deleted_${Date.now()}`;
                    await db.run("UPDATE folders SET name = ? WHERE id = ?", [trashName, row.id]);
                    const retryResult = await db.run(sql, insertParams);
                    return { success: true, id: retryResult.meta.last_row_id };
                } else {
                    throw new Error('文件夹已存在');
                }
            } 
            throw err;
        }
        throw err;
    }
}

// 为用户根目录补齐所有全局挂载目录的本地映射。别名只承载该用户的目录树/镜像元数据，
// 实际内容仍指向拥有者的同一存储源路径；是否隐藏由 mount_folder_hides 单独决定。
export async function ensureGlobalMountAliasesForUser(db, userId) {
    const root = await db.get(
        'SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND is_deleted = 0 AND deleted_at IS NULL ORDER BY id LIMIT 1',
        [userId]
    );
    if (!root) return 0;

    const mounts = await db.all(`
        SELECT f.id, f.name, f.user_id, f.mount_source_id, f.mount_path, u.username AS owner_name
        FROM folders f JOIN users u ON u.id = f.user_id
        WHERE f.mount_source_id IS NOT NULL AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM mount_aliases existing_alias
              WHERE existing_alias.alias_folder_id = f.id
                AND existing_alias.user_id = f.user_id
                AND existing_alias.mount_folder_id != f.id
          )
        ORDER BY f.id
    `);
    let createdCount = 0;

    for (const mount of mounts) {
        let mapping = await db.get(
            'SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
            [mount.id, userId]
        );
        if (mapping) {
            const alias = await db.get(
                'SELECT id, mount_source_id, mount_path, is_deleted, deleted_at FROM folders WHERE id = ? AND user_id = ?',
                [mapping.alias_folder_id, userId]
            );
            if (alias && !alias.is_deleted && !alias.deleted_at) {
                if (Number(mount.user_id) !== Number(userId)
                    && (alias.mount_source_id !== mount.mount_source_id || alias.mount_path !== mount.mount_path)) {
                    await db.run(
                        `UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL
                         WHERE id = ? AND user_id = ?`,
                        [mount.mount_source_id, mount.mount_path || '/', alias.id, userId]
                    );
                }
                continue;
            }
            await db.run(
                'DELETE FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
                [mount.id, userId]
            );
            mapping = null;
        }

        if (Number(mount.user_id) === Number(userId)) {
            await db.run(
                `INSERT OR IGNORE INTO mount_aliases
                 (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
                 VALUES (?, ?, ?, ?, ?)`,
                [mount.id, mount.user_id, userId, mount.id, Date.now()]
            );
            continue;
        }

        const baseName = sanitizeName(mount.name) || '挂载目录';
        const ownerName = sanitizeName(mount.owner_name) || '用户';
        let aliasName = baseName;
        const exists = async (name) => !!(await db.get(
            `SELECT 1 FROM folders
             WHERE parent_id = ? AND user_id = ? AND name = ? AND is_deleted = 0 AND deleted_at IS NULL
             LIMIT 1`,
            [root.id, userId, name]
        ));
        if (await exists(aliasName)) {
            aliasName = sanitizeName(`${baseName} - ${ownerName}`) || baseName;
            let suffix = 2;
            while (await exists(aliasName)) {
                aliasName = sanitizeName(`${baseName} - ${ownerName} (${suffix++})`) || `${baseName} (${suffix})`;
                if (suffix > 1002) throw new Error('无法为全局挂载目录生成唯一名称');
            }
        }

        let aliasId = null;
        try {
            const created = await createFolder(db, aliasName, root.id, userId, null);
            aliasId = created?.id;
            if (!aliasId) throw new Error('创建全局挂载目录别名失败');
            await db.run(
                `UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL,
                                    mount_auto_created = 0
                 WHERE id = ? AND user_id = ?`,
                [mount.mount_source_id, mount.mount_path || '/', aliasId, userId]
            );
            await db.run(
                `INSERT OR IGNORE INTO mount_aliases
                 (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
                 VALUES (?, ?, ?, ?, ?)`,
                [mount.id, mount.user_id, userId, aliasId, Date.now()]
            );
            mapping = await db.get(
                'SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
                [mount.id, userId]
            );
            if (!mapping || String(mapping.alias_folder_id) !== String(aliasId)) {
                await db.run('DELETE FROM folders WHERE id = ? AND user_id = ?', [aliasId, userId]);
                if (!mapping) throw new Error('创建全局挂载目录别名时映射未能写入');
            } else {
                createdCount++;
            }
        } catch (error) {
            if (aliasId) {
                try { await db.run('DELETE FROM folders WHERE id = ? AND user_id = ?', [aliasId, userId]); }
                catch (cleanupError) { /* best-effort rollback of an orphan alias */ }
            }
            const concurrentMapping = await db.get(
                'SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
                [mount.id, userId]
            );
            if (!concurrentMapping) throw error;
        }
    }
    return createdCount;
}

export async function ensureGlobalMountAliasesForAllUsers(db) {
    const users = await db.all('SELECT id FROM users ORDER BY id');
    let created = 0;
    for (const user of users) created += await ensureGlobalMountAliasesForUser(db, user.id);
    return created;
}

// 找到当前用户目录树中最近的挂载根。全局别名只暴露挂载入口；
// 外部挂载的内容仍归挂载拥有者，调用方可据此拒绝跨用户访问。
export async function getMountContext(db, folderId, userId) {
    if (!folderId || !userId) return null;
    const row = await db.get(`
        WITH RECURSIVE ancestors(id, parent_id, depth, visited) AS (
            SELECT id, parent_id, 0, printf(',%d,', id) FROM folders WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT parent.id, parent.parent_id, ancestors.depth + 1,
                   ancestors.visited || printf('%d,', parent.id)
            FROM folders parent JOIN ancestors ON parent.id = ancestors.parent_id
            WHERE parent.user_id = ? AND instr(ancestors.visited, printf(',%d,', parent.id)) = 0
        )
        SELECT ma.mount_folder_id, ma.owner_user_id, ma.user_id, ma.alias_folder_id,
               source.name AS mount_name, source.mount_source_id, source.mount_path,
               EXISTS(
                   SELECT 1 FROM mount_folder_hides mh
                   WHERE mh.mount_folder_id = ma.mount_folder_id AND mh.user_id = ma.user_id
               ) AS is_hidden
        FROM ancestors
        JOIN mount_aliases ma ON ma.alias_folder_id = ancestors.id AND ma.user_id = ?
        LEFT JOIN folders source ON source.id = ma.mount_folder_id AND source.user_id = ma.owner_user_id
        ORDER BY ancestors.depth ASC
        LIMIT 1`,
        [folderId, userId, userId, userId]
    );
    if (!row) return null;
    return {
        mountFolderId: Number(row.mount_folder_id),
        ownerUserId: Number(row.owner_user_id),
        userId: Number(row.user_id),
        aliasFolderId: Number(row.alias_folder_id),
        name: row.mount_name || null,
        sourceId: row.mount_source_id || null,
        mountPath: row.mount_path || null,
        isHidden: !!row.is_hidden,
        isOwner: Number(row.owner_user_id) === Number(userId)
    };
}

function folderVisibilityExpressions(alias) {
    return `(${alias}.is_deleted OR EXISTS(
                SELECT 1 FROM mount_aliases ma
                JOIN folders source_mount
                  ON source_mount.id = ma.mount_folder_id AND source_mount.user_id = ma.owner_user_id
                WHERE ma.alias_folder_id = ${alias}.id AND ma.user_id = ${alias}.user_id
                  AND (source_mount.is_deleted = 1 OR source_mount.deleted_at IS NOT NULL)
            )) AS is_deleted,
            EXISTS(
                SELECT 1 FROM mount_aliases ma
                JOIN mount_folder_hides mh
                  ON mh.mount_folder_id = ma.mount_folder_id AND mh.user_id = ma.user_id
                WHERE ma.alias_folder_id = ${alias}.id AND ma.user_id = ${alias}.user_id
            ) AS is_hidden,
            EXISTS(
                SELECT 1 FROM mount_aliases ma
                WHERE ma.alias_folder_id = ${alias}.id AND ma.user_id = ${alias}.user_id
                  AND ma.owner_user_id != ${alias}.user_id
            ) AS is_foreign_mount`;
}

// 目录列表只需要目标目录的祖先链与本层子项状态；不要像跨目录搜索那样展开用户整棵目录树。
// 用 UNION（而非 UNION ALL）让脏数据中存在的父目录环也能安全终止。
const TARGET_FOLDER_VISIBILITY_CTE = `
    WITH RECURSIVE target_folder_ancestry(id, parent_id, user_id, is_deleted, is_hidden, is_foreign_mount) AS (
        SELECT f.id, f.parent_id, f.user_id, ${folderVisibilityExpressions('f')}
        FROM folders f
        WHERE f.id = ? AND f.user_id = ?
        UNION
        SELECT parent.id, parent.parent_id, parent.user_id, ${folderVisibilityExpressions('parent')}
        FROM folders parent
        JOIN target_folder_ancestry child
          ON child.parent_id = parent.id AND child.user_id = parent.user_id
    ),
    target_folder_status AS (
        SELECT COUNT(*) AS ancestor_count,
               COALESCE(MAX(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END), 0) AS reaches_root,
               COALESCE(MAX(is_deleted), 0) AS is_path_deleted,
               COALESCE(MAX(is_hidden), 0) AS is_path_hidden,
               COALESCE(MAX(is_foreign_mount), 0) AS is_path_foreign_mount
        FROM target_folder_ancestry
    )
`;

export async function getFolder(db, folderId, userId, { allowHiddenMounts = false } = {}) {
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'status.is_path_hidden = 0';
    return await db.get(TARGET_FOLDER_VISIBILITY_CTE + `
        SELECT f.*, status.is_path_foreign_mount AS is_foreign_mount,
               COALESCE(ma.owner_user_id, f.user_id) AS mount_owner_user_id,
               mount_owner.username AS mount_owner_name
        FROM target_folder_status status
        JOIN folders f ON f.id = ? AND f.user_id = ?
        LEFT JOIN mount_aliases ma ON ma.alias_folder_id = f.id AND ma.user_id = f.user_id
        LEFT JOIN users mount_owner ON mount_owner.id = ma.owner_user_id
        WHERE status.ancestor_count > 0 AND status.reaches_root = 1
          AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND ${hiddenFilter} AND status.is_path_deleted = 0
        LIMIT 1`,
        [folderId, userId, folderId, userId]
    );
}

export async function getFolderContents(db, folderId, userId, { allowHiddenMounts = false, includeRemoteSyncToken = false } = {}) {
    const targetHiddenFilter = allowHiddenMounts ? '1 = 1' : 'status.is_path_hidden = 0';
    const childHiddenFilter = allowHiddenMounts ? '1 = 1' : `NOT EXISTS(
        SELECT 1 FROM mount_aliases ma
        JOIN mount_folder_hides mh
          ON mh.mount_folder_id = ma.mount_folder_id AND mh.user_id = ma.user_id
        WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id
    )`;
    const syncTokenColumn = includeRemoteSyncToken ? ', f.remote_sync_token' : '';
    const sqlFolders = TARGET_FOLDER_VISIBILITY_CTE + `
        SELECT f.id, f.name, f.parent_id, f.storage_id, f.starred, 'folder' as type,
               (f.password IS NOT NULL AND f.password != '') as is_locked,
               f.mount_source_id, f.mount_path${syncTokenColumn},
               CASE WHEN ma.owner_user_id IS NOT NULL AND ma.owner_user_id != f.user_id THEN 1 ELSE 0 END AS is_foreign_mount,
               COALESCE(ma.owner_user_id, f.user_id) AS mount_owner_user_id,
               mount_owner.username AS mount_owner_name
        FROM target_folder_status status
        JOIN folders f ON f.parent_id = ? AND f.user_id = ?
        LEFT JOIN mount_aliases ma ON ma.alias_folder_id = f.id AND ma.user_id = f.user_id
        LEFT JOIN users mount_owner ON mount_owner.id = ma.owner_user_id
        WHERE status.ancestor_count > 0 AND status.reaches_root = 1
          AND status.is_path_deleted = 0 AND ${targetHiddenFilter}
          AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND NOT EXISTS(
              SELECT 1 FROM mount_aliases ma
              JOIN folders source_mount
                ON source_mount.id = ma.mount_folder_id AND source_mount.user_id = ma.owner_user_id
              WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id
                AND (source_mount.is_deleted = 1 OR source_mount.deleted_at IS NOT NULL)
          )
          AND ${childHiddenFilter}
        ORDER BY f.name ASC`;
    const sqlFiles = TARGET_FOLDER_VISIBILITY_CTE + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT},
               f.fileName as name, 'file' as type${syncTokenColumn}
        FROM target_folder_status status
        JOIN files f ON f.folder_id = ? AND f.user_id = ?
        WHERE status.ancestor_count > 0 AND status.reaches_root = 1
          AND status.is_path_deleted = 0 AND ${targetHiddenFilter}
          AND f.is_deleted = 0 AND f.deleted_at IS NULL
        ORDER BY f.fileName ASC`;

    const [folders, files] = await Promise.all([
        db.all(sqlFolders, [folderId, userId, folderId, userId]),
        db.all(sqlFiles, [folderId, userId, folderId, userId])
    ]);
    return {
        folders: folders.map(f => ({ ...f, encrypted_id: encrypt(f.id) })),
        files
    };
}

// 公开分享使用的字段白名单（绝不返回 user_id / file_id / tg_message_id 等内部字段）
export async function getPublicFolderContents(db, folderId, userId) {
    const sqlFolders = VISIBLE_FOLDER_CTE + `
        SELECT f.id, f.name, 'folder' as type
        FROM folders f JOIN folder_status fs ON fs.id = f.id
        WHERE f.parent_id = ? AND f.user_id = ? AND f.deleted_at IS NULL AND f.is_deleted = 0
          AND fs.is_path_deleted = 0 AND fs.is_path_hidden = 0
          AND (f.password IS NULL OR f.password = '')
        ORDER BY f.name ASC
    `;
    const sqlFiles = VISIBLE_FOLDER_CTE + `
        SELECT CAST(f.message_id AS TEXT) AS id,
               f.fileName,
               f.fileName AS name,
               f.mimetype,
               f.size,
               f.date,
               'file' as type
        FROM files f JOIN folder_status fs ON fs.id = f.folder_id
        WHERE f.folder_id = ? AND f.user_id = ? AND f.deleted_at IS NULL AND f.is_deleted = 0
          AND fs.is_path_deleted = 0 AND fs.is_path_hidden = 0
        ORDER BY f.fileName ASC
    `;
    const [folders, files] = await Promise.all([
        db.all(sqlFolders, [userId, userId, folderId, userId]),
        db.all(sqlFiles, [userId, userId, folderId, userId])
    ]);
    return { folders, files };
}

export async function getRootFolder(db, userId) {
    return await db.get(
        "SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND is_deleted = 0 AND deleted_at IS NULL ORDER BY id ASC LIMIT 1",
        [userId]
    );
}

export async function getFolderPath(db, folderId, userId) {
    const pathArr = [];
    const visited = new Set();
    let currentId = folderId;

    while (currentId && !visited.has(String(currentId))) {
        visited.add(String(currentId));

        const folder = await db.get(
            "SELECT id, name, parent_id FROM folders WHERE id = ? AND user_id = ?",
            [currentId, userId]
        );
        if (!folder) break;

        pathArr.unshift({ id: folder.id, name: folder.name, encrypted_id: encrypt(folder.id) });
        currentId = folder.parent_id;
    }
    return pathArr;
}

// =================================================================================
// 判断文件夹或项是否处于已加密路径（路径上任一祖先目录存在非空 password）
// =================================================================================

export async function isFolderPathLocked(db, folderId, userId) {
    if (!folderId) return false;
    const row = await db.get(
        `
        WITH RECURSIVE anc(id, parent_id, is_locked) AS (
            SELECT id, parent_id, (password IS NOT NULL AND password != '') AS is_locked
            FROM folders WHERE id = ? AND user_id = ?
            UNION
            SELECT f.id, f.parent_id, (f.password IS NOT NULL AND f.password != '')
            FROM folders f JOIN anc ON f.id = anc.parent_id
            WHERE f.user_id = ?
        )
        SELECT 1 AS locked FROM anc WHERE is_locked = 1 LIMIT 1
        `,
        [folderId, userId, userId]
    );
    return !!row;
}

export async function isItemLocked(db, itemId, itemType, userId) {
    if (!itemId) return false;
    if (itemType === 'file') {
        const row = await db.get("SELECT folder_id FROM files WHERE message_id = ? AND user_id = ?", [itemId, userId]);
        if (!row) return false;
        return await isFolderPathLocked(db, row.folder_id, userId);
    } else {
        const fid = parseInt(itemId, 10);
        if (isNaN(fid)) return false;
        return await isFolderPathLocked(db, fid, userId);
    }
}

export async function getAllFolders(db, userId, { allowHiddenMounts = false, allowLocked = false } = {}) {
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const lockedFilter = allowLocked ? '1 = 1' : 'fs.is_path_locked = 0';
    const sql = VISIBLE_FOLDER_CTE + `
        SELECT f.id, f.name, f.parent_id,
               CASE WHEN ma.owner_user_id IS NOT NULL AND ma.owner_user_id != f.user_id THEN 1 ELSE 0 END AS is_foreign_mount,
               COALESCE(ma.owner_user_id, f.user_id) AS mount_owner_user_id,
               mount_owner.username AS mount_owner_name
        FROM folders f
        JOIN folder_status fs ON fs.id = f.id
        LEFT JOIN mount_aliases ma ON ma.alias_folder_id = f.id AND ma.user_id = f.user_id
        LEFT JOIN users mount_owner ON mount_owner.id = ma.owner_user_id
        WHERE f.user_id = ? AND f.deleted_at IS NULL AND f.is_deleted = 0
          AND fs.is_path_deleted = 0 AND ${hiddenFilter} AND ${lockedFilter}
        ORDER BY f.parent_id, f.name ASC`;
    const rows = await db.all(sql, [userId, userId, userId]);
    return rows.map(folder => ({ ...folder, encrypted_id: encrypt(folder.id) }));
}

// =================================================================================
// 6. 搜索
// =================================================================================

export async function searchItems(db, query, userId, { allowHiddenMounts = false, allowLocked = false } = {}) {
    const searchQuery = `%${query}%`;
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const lockedFilter = allowLocked ? '1 = 1' : 'fs.is_path_locked = 0';
    const sqlFiles = VISIBLE_FOLDER_CTE + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT}, f.fileName as name, 'file' as type
        FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.fileName LIKE ? AND f.user_id = ? AND ${lockedFilter}
          AND fs.is_path_deleted = 0 AND ${hiddenFilter}
          AND f.deleted_at IS NULL AND f.is_deleted = 0
        ORDER BY f.date DESC;
    `;
    const sqlFolders = VISIBLE_FOLDER_CTE + `
        SELECT f.id, f.name, f.parent_id, f.starred, 'folder' as type,
               (f.password IS NOT NULL AND f.password != '') as is_locked
        FROM folders f JOIN folder_status fs ON f.id = fs.id
        WHERE f.name LIKE ? AND f.user_id = ? AND ${lockedFilter}
          AND fs.is_path_deleted = 0 AND ${hiddenFilter}
          AND f.deleted_at IS NULL AND f.is_deleted = 0 AND f.parent_id IS NOT NULL
        ORDER BY f.name ASC;
    `;
    const folders = await db.all(sqlFolders, [userId, userId, searchQuery, userId]);
    const files = await db.all(sqlFiles, [userId, userId, searchQuery, userId]);
    return { folders: folders.map(f => ({ ...f, encrypted_id: encrypt(f.id) })), files };
}

// =================================================================================
// 7. 回收站与删除
// =================================================================================

// 按对象实际所在的存储后端分组后删除。
// resolveStorage(row) 可选：切换过存储后端时，旧文件/旧版本要交给原来的后端回收。
export async function removeStoredObjects(storage, rows, folders, userId, resolveStorage = null) {
    const files = rows || [];
    const dirs = folders || [];
    if (files.length === 0 && dirs.length === 0) return;

    const groups = new Map();
    const ensureGroup = (target) => {
        if (!groups.has(target)) groups.set(target, { files: [], folders: [] });
        return groups.get(target);
    };
    const resolveTarget = (row) => {
        let target = storage;
        if (resolveStorage) {
            try { target = resolveStorage(row) || storage; }
            catch (e) {
                throw new Error(`解析存储后端失败，未删除本地记录: ${e.message || '未知错误'}`, { cause: e });
            }
        }
        if (!target || typeof target.remove !== 'function') {
            throw new Error('存储后端不支持删除，未删除本地记录');
        }
        return target;
    };

    for (const row of files) {
        const group = ensureGroup(resolveTarget(row));
        group.files.push({ file_id: row.file_id, tg_message_id: row.tg_message_id ?? null });
        // 独立缩略图对象也要回收（Telegram 的缩略图随消息删除，缺少 tg_message_id 的行会被忽略）
        if (row.thumb_file_id) group.files.push({ file_id: row.thumb_file_id, tg_message_id: null });
    }
    for (const folder of dirs) {
        const sourceId = folder.storage_id || folder.mount_source_id || null;
        if (!sourceId && !folder.mount_path) continue;
        const row = { ...folder, storage_id: sourceId };
        ensureGroup(resolveTarget(row)).folders.push({
            id: folder.id,
            mount_path: folder.mount_path || null,
            storage_id: sourceId
        });
    }

    for (const [target, group] of groups) {
        await target.remove(group.files, group.folders, userId);
    }
}

export async function unifiedDelete(db, storage, itemId, itemType, userId, explicitFileIds = null, explicitFolderIds = null, resolveStorage = null, options = {}) {
    const { allowLocked = false, allowHiddenMounts = false } = options;
    const requestedFiles = [...new Set((explicitFileIds || (itemType === 'file' && itemId ? [itemId] : [])).map(String))];
    if (requestedFiles.length) {
        const visibleFiles = await getFilesByIds(db, requestedFiles, userId, { includeDeleted: true, allowHiddenMounts });
        if (visibleFiles.length !== requestedFiles.length) throw new Error('文件不存在或无权永久删除');
    }

    const requestedFolders = [...new Set((explicitFolderIds || (itemType === 'folder' && itemId ? [itemId] : []))
        .map(id => parseInt(id, 10)).filter(Number.isInteger))];
    for (const folderId of requestedFolders) {
        const folder = await db.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', [folderId, userId]);
        if (!folder) throw new Error('目录不存在或无权永久删除');
        const mountContext = await getMountContext(db, folderId, userId);
        if (mountContext?.isHidden && !allowHiddenMounts) {
            throw new Error('目录不存在或无权永久删除');
        }
        const deletionData = await getFolderDeletionData(db, folderId, userId);
        if (deletionData.folders.some(item => item.mount_source_id)) {
            throw new Error('目录中包含挂载点，请先解除挂载后再永久删除');
        }
    }

    let checkIds = [];
    if (explicitFolderIds && explicitFolderIds.length > 0) {
        checkIds = explicitFolderIds;
    } else if (itemType === 'folder' && itemId) {
        checkIds = [itemId];
    }

    if (!allowLocked && checkIds.length > 0) {
        for (const folderId of checkIds) {
            const ancestor = await findLockedAncestor(db, folderId, userId);
            if (ancestor) {
                throw new Error(`文件夹 "${ancestor.name}" 已加密保护，无法永久删除。请先移除密码。`);
            }
        }
        const lockedName = await findLockedDescendantName(db, checkIds, userId);
        if (lockedName) {
            throw new Error(`文件夹 "${lockedName}" 已加密保护，无法永久删除。请先移除密码。`);
        }
    }

    if (!allowLocked && explicitFileIds && explicitFileIds.length > 0) {
        for (const chunk of chunkArray(explicitFileIds)) {
            const placeholders = chunk.map(() => '?').join(',');
            const rows = await db.all(
                `SELECT fileName, folder_id FROM files WHERE message_id IN (${placeholders}) AND user_id = ?`,
                [...chunk, userId]
            );
            for (const row of rows) {
                if (row.folder_id && await isFolderPathLocked(db, row.folder_id, userId)) {
                    throw new Error(`文件 "${row.fileName}" 位于已加密目录，无法永久删除。`);
                }
            }
        }
    }

    let filesForStorage = []; let foldersForStorage = [];
    if (explicitFileIds || explicitFolderIds) {
        if (explicitFileIds && explicitFileIds.length > 0) filesForStorage.push(...await getFilesByIds(db, explicitFileIds, userId, { includeDeleted: true, allowHiddenMounts }));
        if (explicitFolderIds && explicitFolderIds.length > 0) {
             for(const fid of explicitFolderIds) {
                 const deletionData = await getFolderDeletionData(db, fid, userId);
                 filesForStorage.push(...deletionData.files);
                 foldersForStorage.push(...deletionData.folders);
             }
        }
    } else {
        if (itemType === 'folder') {
            const deletionData = await getFolderDeletionData(db, itemId, userId);
            filesForStorage.push(...deletionData.files);
            foldersForStorage.push(...deletionData.folders);
        } else {
            filesForStorage.push(...await getFilesByIds(db, [itemId], userId, { includeDeleted: true }));
        }
    }
    await removeStoredObjects(storage, filesForStorage, foldersForStorage, userId, resolveStorage);

    const fileIdsToDelete = filesForStorage.map(f => f.message_id);

    // 版本历史：先回收旧对象，再删记录
    const { getVersionsForFiles, deleteVersionsForFiles } = await import('./versions.js');
    if (fileIdsToDelete.length > 0) {
        const versionRows = await getVersionsForFiles(db, fileIdsToDelete, userId);
        await removeStoredObjects(storage, versionRows, [], userId, resolveStorage);
        await deleteVersionsForFiles(db, fileIdsToDelete, userId);
    }

    // 彻底删除后，指向这些项目的分享链接一并作废
    const { deleteSharesForItems } = await import('./shares.js');
    await deleteSharesForItems(db, 'file', fileIdsToDelete, userId);
    await deleteSharesForItems(db, 'folder', foldersForStorage.map(f => f.id), userId);
    let folderIdsToDelete = foldersForStorage.map(f => f.id);
    if (explicitFolderIds) folderIdsToDelete = [...new Set([...folderIdsToDelete, ...explicitFolderIds])];
    else if (itemType === 'folder') folderIdsToDelete.push(itemId);
    await executeDeletion(db, fileIdsToDelete, folderIdsToDelete, userId);
}

export async function getFolderDeletionData(db, folderId, userId) {
    let filesToDelete = []; let foldersToDeleteIds = [folderId];
    const visited = new Set();
    async function findContentsRecursive(currentFolderId) {
        const key = String(currentFolderId || '');
        if (!key || visited.has(key)) return;
        visited.add(key);

        const sqlFiles = `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS} FROM files WHERE folder_id = ? AND user_id = ?`;
        const files = await db.all(sqlFiles, [currentFolderId, userId]);
        filesToDelete.push(...files);
        const sqlFolders = `SELECT id FROM folders WHERE parent_id = ? AND user_id = ?`;
        const subFolders = await db.all(sqlFolders, [currentFolderId, userId]);
        for (const subFolder of subFolders) {
            const subKey = String(subFolder.id);
            if (visited.has(subKey)) continue;
            foldersToDeleteIds.push(subFolder.id);
            await findContentsRecursive(subFolder.id);
        }
    }
    await findContentsRecursive(folderId);
    const foldersToDelete = [];
    for (const ids of chunkArray([...new Set(foldersToDeleteIds)])) {
        const placeholders = ids.map(() => '?').join(',');
        foldersToDelete.push(...await db.all(
            `SELECT id, parent_id, name, storage_id, mount_source_id, mount_path
             FROM folders WHERE id IN (${placeholders}) AND user_id = ?`,
            [...ids, userId]
        ));
    }
    return { files: filesToDelete, folders: foldersToDelete };
}

export async function executeDeletion(db, fileIds, folderIds, userId) {
    if (fileIds.length === 0 && folderIds.length === 0) return { success: true };

    for (const chunk of chunkArray(fileIds)) {
        const place = chunk.map(() => '?').join(',');
        await db.run(`DELETE FROM files WHERE message_id IN (${place}) AND user_id = ?`, [...chunk, userId]);
    }

    const uniqueFolderIds = Array.from(new Set(folderIds));
    for (const chunk of chunkArray(uniqueFolderIds)) {
        const place = chunk.map(() => '?').join(',');
        await db.run(`DELETE FROM folders WHERE id IN (${place}) AND user_id = ?`, [...chunk, userId]);
    }
    return { success: true };
}

// 删除已从共享 WebDAV 源移除的对象在所有用户目录树中的镜像记录。
// fileKeys/folderPaths 必须来自已经校验过的远端操作，不能把此函数当作授权检查使用。
export async function purgeWebDAVMirrorRecords(db, sourceId, fileKeys = [], folderPaths = [], {
    storage = null,
    resolveStorage = null,
    config = {}
} = {}) {
    if (!sourceId) return { files: 0, folders: 0 };
    const fileIdsByUser = new Map();
    const folderIdsByUser = new Map();
    const addIds = (map, userId, ids) => {
        const key = String(userId);
        if (!map.has(key)) map.set(key, new Set());
        for (const id of ids) map.get(key).add(String(id));
    };
    const safeKeys = [...new Set(fileKeys.map(key => toSafeStorageKey(key || '')).filter(Boolean))];
    const chunkSize = Math.max(1, Math.min(SQL_CHUNK_SIZE, 90));

    const nearestFolderSourceId = async (folderId, userId) => {
        let current = folderId;
        const visited = new Set();
        while (current != null) {
            const key = String(current);
            if (visited.has(key)) return null;
            visited.add(key);
            const folder = await db.get(
                'SELECT parent_id, storage_id, mount_source_id FROM folders WHERE id = ? AND user_id = ?',
                [current, userId]
            );
            // A broken/cross-owner parent chain cannot establish source ownership.
            if (!folder) return null;
            if (folder.mount_source_id) return folder.mount_source_id;
            if (folder.storage_id) return folder.storage_id;
            current = folder.parent_id;
        }
        return defaultStorageId(config);
    };
    const fileBelongsToSource = async (file) => {
        if (file.storage_id) return String(file.storage_id) === String(sourceId);
        if (file.storage_type !== 'webdav') return false;
        const inherited = await nearestFolderSourceId(file.folder_id, file.user_id);
        return String(inherited || '') === String(sourceId);
    };

    for (let i = 0; i < safeKeys.length; i += chunkSize) {
        const chunk = safeKeys.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(',');
        const rows = await db.all(
            `SELECT ${SAFE_SELECT_MESSAGE_ID}, user_id, folder_id, storage_id, storage_type
             FROM files WHERE file_id IN (${placeholders})
               AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))`,
            [...chunk, sourceId]
        );
        for (const row of rows) {
            if (await fileBelongsToSource(row)) addIds(fileIdsByUser, row.user_id, [row.message_id]);
        }
    }

    const paths = [...new Set(folderPaths.map(path => normalizeMountPath(path)).filter(path => path !== null))];
    if (paths.length) {
        const folders = await db.all(
            `SELECT id, user_id, mount_path FROM folders
             WHERE storage_id = ? AND mount_source_id IS NULL AND mount_path IS NOT NULL`,
            [sourceId]
        );
        for (const folder of folders) {
            const mountedPath = normalizeMountPath(folder.mount_path);
            if (mountedPath === null) continue;
            if (paths.some(path => path === '/' || mountedPath === path || mountedPath.startsWith(`${path}/`))) {
                addIds(folderIdsByUser, folder.user_id, [folder.id]);
            }
        }
    }

    for (const [userId, folderIds] of folderIdsByUser) {
        const ids = [...folderIds];
        for (let i = 0; i < ids.length; i += chunkSize) {
            const chunk = ids.slice(i, i + chunkSize);
            const placeholders = chunk.map(() => '?').join(',');
            const rows = await db.all(
                `SELECT ${SAFE_SELECT_MESSAGE_ID}, user_id, folder_id, storage_id, storage_type
                 FROM files WHERE user_id = ? AND folder_id IN (${placeholders})
                   AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))`,
                [userId, ...chunk, sourceId]
            );
            for (const row of rows) {
                if (await fileBelongsToSource(row)) addIds(fileIdsByUser, row.user_id, [row.message_id]);
            }
        }
    }

    let removedFiles = 0;
    let removedFolders = 0;
    const { getVersionsForFiles, deleteVersionsForFiles } = await import('./versions.js');
    const { deleteSharesForItems } = await import('./shares.js');
    const mirrorFilesByUser = [...fileIdsByUser].map(([userId, ids]) => [userId, [...ids]]);

    // Remove every alias's private version objects before deleting any mirror rows.
    // If one upstream delete fails, all aliases remain addressable so the operation can be retried.
    for (const [userId, ids] of mirrorFilesByUser) {
        const versionRows = await getVersionsForFiles(db, ids, userId);
        await removeStoredObjects(storage, versionRows, [], userId, resolveStorage);
    }
    for (const [userId, ids] of mirrorFilesByUser) {
        await deleteVersionsForFiles(db, ids, userId);
        await deleteSharesForItems(db, 'file', ids, userId);
        for (let i = 0; i < ids.length; i += chunkSize) {
            const chunk = ids.slice(i, i + chunkSize);
            const placeholders = chunk.map(() => '?').join(',');
            await db.run(`DELETE FROM files WHERE user_id = ? AND message_id IN (${placeholders})`, [userId, ...chunk]);
        }
        removedFiles += ids.length;
    }
    for (const [userId, ids] of folderIdsByUser) {
        const list = [...ids].map(Number).filter(Number.isInteger);
        await deleteSharesForItems(db, 'folder', list, userId);
        for (let i = 0; i < list.length; i += chunkSize) {
            const chunk = list.slice(i, i + chunkSize);
            const placeholders = chunk.map(() => '?').join(',');
            await db.run(`DELETE FROM folders WHERE user_id = ? AND id IN (${placeholders})`, [userId, ...chunk]);
        }
        removedFolders += list.length;
    }
    return { files: removedFiles, folders: removedFolders };
}

// 移除某个全局挂载的用户别名及镜像元数据，不删除远端对象。
// 解除挂载、删除源或删除挂载拥有者账号都会走这条路径。
export async function renameGlobalMountAliases(db, mountFolderId, newName) {
    const safeName = sanitizeName(newName);
    if (!safeName) throw new Error('挂载目录名称无效');
    const mount = await db.get(
        'SELECT id, user_id, parent_id FROM folders WHERE id = ? AND mount_source_id IS NOT NULL AND is_deleted = 0 AND deleted_at IS NULL',
        [mountFolderId]
    );
    if (!mount) throw new Error('挂载目录不存在');

    const owner = await findUserById(db, mount.user_id);
    const ownerName = sanitizeName(owner?.username) || '用户';
    const mappings = await db.all(
        'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id',
        [mountFolderId]
    );
    if (!mappings.some(row => String(row.user_id) === String(mount.user_id)
        && String(row.alias_folder_id) === String(mountFolderId))) {
        mappings.unshift({ user_id: mount.user_id, alias_folder_id: mountFolderId });
    }

    const plans = [];
    for (const mapping of mappings) {
        const alias = await db.get(
            'SELECT id, parent_id FROM folders WHERE id = ? AND user_id = ?',
            [mapping.alias_folder_id, mapping.user_id]
        );
        if (!alias) continue;

        // The folders uniqueness constraint includes soft-deleted rows, so check the full
        // namespace here; otherwise a trashed folder can make a later alias update fail.
        const hasConflict = async (name) => !!(await db.get(
            `SELECT 1 FROM folders WHERE parent_id IS ? AND user_id = ? AND name = ?
             AND id != ? LIMIT 1`,
            [alias.parent_id, mapping.user_id, name, alias.id]
        ));
        const withSuffix = (suffix) => {
            const tail = suffix.slice(-(MAX_NAME_LENGTH - 1));
            const prefix = safeName.slice(0, Math.max(1, MAX_NAME_LENGTH - tail.length)).trimEnd();
            return sanitizeName(`${prefix}${tail}`) || safeName;
        };
        let aliasName = safeName;
        if (await hasConflict(aliasName)) {
            aliasName = withSuffix(` - ${ownerName}`);
            let suffix = 2;
            while (await hasConflict(aliasName)) {
                aliasName = withSuffix(` - ${ownerName} (${suffix++})`);
                if (suffix > 1002) throw new Error('无法为全局挂载目录生成唯一名称');
            }
        }
        plans.push({ aliasId: alias.id, userId: mapping.user_id, name: aliasName });
    }

    for (const plan of plans) {
        await db.run('UPDATE folders SET name = ? WHERE id = ? AND user_id = ?', [plan.name, plan.aliasId, plan.userId]);
    }
    return { success: true, aliasesRenamed: plans.length };
}

export async function removeGlobalMountAliases(db, mountFolderId, { storage = null, resolveStorage = null } = {}) {
    const aliases = await db.all(
        `SELECT user_id, alias_folder_id FROM mount_aliases
         WHERE mount_folder_id = ? AND alias_folder_id != ?`,
        [mountFolderId, mountFolderId]
    );
    const { getVersionsForFiles, deleteVersionsForFiles } = await import('./versions.js');
    const { deleteSharesForItems } = await import('./shares.js');
    const plans = [];

    for (const alias of aliases) {
        const aliasFolder = await db.get(
            'SELECT id FROM folders WHERE id = ? AND user_id = ?',
            [alias.alias_folder_id, alias.user_id]
        );
        if (!aliasFolder) {
            plans.push({ alias, fileIds: [], folderIds: [], versions: [] });
            continue;
        }
        const deletion = await getFolderDeletionData(db, aliasFolder.id, alias.user_id);
        const fileIds = [...new Set(deletion.files.map(file => String(file.message_id)))];
        const folderIds = [...new Set(deletion.folders.map(folder => Number(folder.id)))];
        const versions = fileIds.length ? await getVersionsForFiles(db, fileIds, alias.user_id) : [];
        plans.push({ alias, fileIds, folderIds, versions });
    }

    // Alias rows can be safely removed only after all per-user version objects are gone.
    // If a remote cleanup fails, every alias and its version metadata remains available for retry.
    for (const plan of plans) {
        if (plan.versions.length) {
            await removeStoredObjects(storage, plan.versions, [], plan.alias.user_id, resolveStorage);
        }
    }
    for (const plan of plans) {
        const { alias, fileIds, folderIds } = plan;
        if (fileIds.length) {
            await deleteVersionsForFiles(db, fileIds, alias.user_id);
            await deleteSharesForItems(db, 'file', fileIds, alias.user_id);
        }
        if (folderIds.length) await deleteSharesForItems(db, 'folder', folderIds, alias.user_id);
        if (fileIds.length || folderIds.length) await executeDeletion(db, fileIds, folderIds, alias.user_id);
        await db.run(
            'DELETE FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?',
            [mountFolderId, alias.user_id]
        );
    }

    await db.run('DELETE FROM mount_aliases WHERE mount_folder_id = ?', [mountFolderId]);
    await db.run('DELETE FROM mount_folder_hides WHERE mount_folder_id = ?', [mountFolderId]);
    await db.run('DELETE FROM storage_mount_roots WHERE mount_folder_id = ?', [mountFolderId]);
    return { success: true, removedAliases: aliases.length };
}

// Shared cleanup for unmounting one root or removing all roots before source deletion.
// Remote live files are deliberately preserved; only private version objects and local mirrors are removed.
// All version objects are deleted first so a failed remote delete leaves every mapping and mirror retryable.
export async function detachStorageMount(db, mountFolderId, {
    storage = null,
    resolveStorage = null,
    clearAutoCreated = true,
    preserveRegistry = false
} = {}) {
    const mount = await db.get('SELECT mount_source_id FROM folders WHERE id = ?', [mountFolderId]);
    if (!mount?.mount_source_id) return { success: true, removedMounts: [], unmountedMounts: [] };
    return detachStorageMounts(db, mount.mount_source_id, {
        storage,
        resolveStorage,
        mountFolderId,
        preserveOwnerRoot: true,
        clearAutoCreated,
        preserveRegistry
    });
}

export async function detachStorageMounts(db, sourceId, {
    storage = null,
    resolveStorage = null,
    mountFolderId = null,
    preserveOwnerRoot = false,
    clearAutoCreated = false,
    preserveRegistry = false,
    preflightOnly = false
} = {}) {
    const rootFilter = mountFolderId == null ? '' : 'AND f.id = ?';
    const rootParams = mountFolderId == null ? [sourceId] : [sourceId, mountFolderId];
    const roots = await db.all(`
        SELECT f.id, f.user_id, f.name, f.mount_auto_created
        FROM folders f
        WHERE f.mount_source_id = ? ${rootFilter}
          AND NOT EXISTS (
              SELECT 1 FROM mount_aliases ma
              WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
          )
        ORDER BY f.id
    `, rootParams);
    const { getVersionsForFiles, deleteVersionsForFiles } = await import('./versions.js');
    const { deleteSharesForItems } = await import('./shares.js');
    const plans = [];

    for (const root of roots) {
        const mappings = await db.all(
            'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id',
            [root.id]
        );
        if (!mappings.some(row => String(row.user_id) === String(root.user_id)
            && String(row.alias_folder_id) === String(root.id))) {
            mappings.unshift({ user_id: root.user_id, alias_folder_id: root.id });
        }
        const seen = new Set();
        for (const mapping of mappings) {
            const mappingKey = `${mapping.user_id}:${mapping.alias_folder_id}`;
            if (seen.has(mappingKey)) continue;
            seen.add(mappingKey);
            const aliasFolder = await db.get(
                'SELECT id FROM folders WHERE id = ? AND user_id = ?',
                [mapping.alias_folder_id, mapping.user_id]
            );
            if (!aliasFolder) {
                plans.push({ root, userId: mapping.user_id, aliasFolderId: mapping.alias_folder_id,
                    isOwnerRoot: String(mapping.user_id) === String(root.user_id)
                        && String(mapping.alias_folder_id) === String(root.id),
                    fileIds: [], folderIds: [], versions: [] });
                continue;
            }
            const deletion = await getFolderDeletionData(db, aliasFolder.id, mapping.user_id);
            const nestedMount = deletion.folders.find(folder =>
                String(folder.id) !== String(aliasFolder.id) && folder.mount_source_id
            );
            if (nestedMount) {
                throw new Error(`挂载目录中仍有嵌套挂载「${nestedMount.name}」，请先解除该挂载后重试`);
            }
            const fileIds = [...new Set(deletion.files.map(file => String(file.message_id)))];
            const folderIds = [...new Set(deletion.folders.map(folder => Number(folder.id)))];
            const versions = fileIds.length ? await getVersionsForFiles(db, fileIds, mapping.user_id) : [];
            plans.push({
                root,
                userId: mapping.user_id,
                aliasFolderId: aliasFolder.id,
                isOwnerRoot: String(mapping.user_id) === String(root.user_id)
                    && String(aliasFolder.id) === String(root.id),
                fileIds,
                folderIds,
                versions: versions.map(version => ({
                    ...version,
                    storage_id: version.storage_id || sourceId
                }))
            });
        }
    }

    if (preflightOnly) {
        return { success: true, checkedMounts: roots.length };
    }

    for (const plan of plans) {
        if (plan.versions.length) {
            await removeStoredObjects(storage, plan.versions, [], plan.userId, resolveStorage);
        }
    }

    const ownerPlans = [];
    for (const plan of plans) {
        if (plan.fileIds.length) {
            await deleteVersionsForFiles(db, plan.fileIds, plan.userId);
            await deleteSharesForItems(db, 'file', plan.fileIds, plan.userId);
        }
        if (plan.folderIds.length) await deleteSharesForItems(db, 'folder', plan.folderIds, plan.userId);

        // Keep the owner root row until all aliases and hide records are removed. This makes a retry
        // discoverable even if a later database cleanup statement fails.
        const folderIdsToDelete = plan.isOwnerRoot
            ? plan.folderIds.filter(id => String(id) !== String(plan.aliasFolderId))
            : plan.folderIds;
        if (plan.fileIds.length || folderIdsToDelete.length) {
            await executeDeletion(db, plan.fileIds, folderIdsToDelete, plan.userId);
        }
        if (plan.isOwnerRoot) ownerPlans.push(plan);
    }

    for (const root of roots) {
        await db.run('DELETE FROM mount_aliases WHERE mount_folder_id = ?', [root.id]);
        await db.run('DELETE FROM mount_folder_hides WHERE mount_folder_id = ?', [root.id]);
        if (!preserveRegistry) {
            await db.run(
                'DELETE FROM storage_mount_roots WHERE source_id = ? AND mount_folder_id = ?',
                [sourceId, root.id]
            );
        }
    }

    for (const plan of ownerPlans) {
        const keepOwnerRoot = preserveOwnerRoot || !Number(plan.root.mount_auto_created);
        if (keepOwnerRoot) {
            const autoCreated = preserveOwnerRoot && !clearAutoCreated
                ? (Number(plan.root.mount_auto_created) || 0)
                : 0;
            await db.run(
                `UPDATE folders SET mount_source_id = NULL, mount_path = NULL, storage_id = NULL,
                                    mount_auto_created = ?
                 WHERE id = ? AND user_id = ?`,
                [autoCreated, plan.aliasFolderId, plan.userId]
            );
        } else {
            await executeDeletion(db, [], [plan.aliasFolderId], plan.userId);
        }
    }

    return {
        success: true,
        removedMounts: roots.filter(root => !preserveOwnerRoot && Number(root.mount_auto_created)).map(root => root.name),
        unmountedMounts: roots.filter(root => preserveOwnerRoot || !Number(root.mount_auto_created)).map(root => root.name)
    };
}

// 强制删除存储源时清理源拥有的本地索引、分享和私有版本对象；
// 当前文件对象本身不在这里删除，远端实时文件必须保留以便重新添加源后扫描导入。
export async function purgeStorageSourceRecords(db, source, {
    storage = null,
    resolveStorage = null,
    includeLegacy = false,
    includeDefaultFallback = false
} = {}) {
    const sourceId = String(source?.id || '');
    if (!sourceId) return { files: 0, folders: 0, retainedFolders: 0, versions: 0 };
    const includeOldRows = includeLegacy || !!source.legacy;
    const fileRows = await db.all(
        `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, fi.id AS row_id
         FROM files fi
         WHERE fi.storage_id = ?
            OR (? = 1 AND fi.storage_id IS NULL AND fi.storage_type = ?)
            OR (? = 1 AND fi.storage_id IS NULL
                AND (fi.storage_type IS NULL OR fi.storage_type = '' OR fi.storage_type = 'imported'))`,
        [sourceId, includeOldRows ? 1 : 0, source.type, includeDefaultFallback ? 1 : 0]
    );
    const fileIdsByUser = new Map();
    for (const row of fileRows) {
        const key = String(row.user_id);
        if (!fileIdsByUser.has(key)) fileIdsByUser.set(key, { userId: row.user_id, ids: new Set() });
        fileIdsByUser.get(key).ids.add(String(row.message_id));
    }

    // 先收集每个文件的全部历史版本，并补上当前源的孤立版本行。
    // 所有版本对象都成功回收前，不触碰任何本地索引或分享，失败时可原样重试。
    const { getVersionsForFiles } = await import('./versions.js');
    const versionRowsByUser = new Map();
    const addVersion = (userId, row) => {
        const key = String(userId);
        if (!versionRowsByUser.has(key)) versionRowsByUser.set(key, { userId, rows: new Map() });
        const version = { ...row, user_id: userId, storage_id: row.storage_id || sourceId };
        versionRowsByUser.get(key).rows.set(String(version.id), version);
    };
    for (const group of fileIdsByUser.values()) {
        if (!group.ids.size) continue;
        const rows = await getVersionsForFiles(db, [...group.ids], group.userId);
        for (const row of rows) addVersion(group.userId, row);
    }
    const sourceVersions = await db.all(
        `SELECT id, message_id, user_id, file_id, tg_message_id, thumb_file_id, storage_type, storage_id
         FROM file_versions
         WHERE storage_id = ?
            OR (? = 1 AND storage_id IS NULL AND storage_type = ?)
            OR (? = 1 AND storage_id IS NULL
                AND (storage_type IS NULL OR storage_type = '' OR storage_type = 'imported'))`,
        [sourceId, includeOldRows ? 1 : 0, source.type, includeDefaultFallback ? 1 : 0]
    );
    for (const row of sourceVersions) addVersion(row.user_id, row);
    for (const group of versionRowsByUser.values()) {
        if (group.rows.size) {
            await removeStoredObjects(storage, [...group.rows.values()], [], group.userId, resolveStorage);
        }
    }

    const folderRows = await db.all(
        `WITH RECURSIVE source_folders(user_id, id) AS (
             SELECT user_id, id FROM folders
             WHERE storage_id = ? AND mount_source_id IS NULL
             UNION
             SELECT child.user_id, child.id
             FROM folders child
             JOIN source_folders parent ON child.parent_id = parent.id AND child.user_id = parent.user_id
             WHERE child.mount_source_id IS NULL
               AND (child.storage_id IS NULL OR child.storage_id = ?)
         ),
         source_files(user_id, row_id) AS (
             SELECT fi.user_id, fi.id FROM files fi
             WHERE fi.storage_id = ?
                OR (? = 1 AND fi.storage_id IS NULL AND fi.storage_type = ?)
                OR (? = 1 AND fi.storage_id IS NULL
                    AND (fi.storage_type IS NULL OR fi.storage_type = '' OR fi.storage_type = 'imported'))
         )
         SELECT f.id, f.user_id, f.parent_id, f.storage_id,
                EXISTS(
                    SELECT 1 FROM folders child
                    WHERE child.user_id = f.user_id AND child.parent_id = f.id
                      AND NOT EXISTS (
                          SELECT 1 FROM source_folders sf
                          WHERE sf.user_id = child.user_id AND sf.id = child.id
                      )
                ) AS has_foreign_child,
                EXISTS(
                    SELECT 1 FROM files file
                    WHERE file.user_id = f.user_id AND file.folder_id = f.id
                      AND NOT EXISTS (
                          SELECT 1 FROM source_files sf
                          WHERE sf.user_id = file.user_id AND sf.row_id = file.id
                      )
                ) AS has_foreign_file
         FROM source_folders sf
         JOIN folders f ON f.id = sf.id AND f.user_id = sf.user_id`,
        [sourceId, sourceId, sourceId, includeOldRows ? 1 : 0, source.type, includeDefaultFallback ? 1 : 0]
    );
    const foldersByUser = new Map();
    for (const row of folderRows) {
        const key = String(row.user_id);
        if (!foldersByUser.has(key)) foldersByUser.set(key, { userId: row.user_id, rows: [] });
        foldersByUser.get(key).rows.push(row);
    }

    const { deleteVersionsForFiles } = await import('./versions.js');
    const { deleteSharesForItems } = await import('./shares.js');
    let removedFiles = 0;
    let removedFolders = 0;
    let retainedFolders = 0;
    for (const group of fileIdsByUser.values()) {
        const ids = [...group.ids];
        await deleteSharesForItems(db, 'file', ids, group.userId);
        for (const idChunk of chunkArray(ids)) {
            if (!idChunk.length) continue;
            await deleteVersionsForFiles(db, idChunk, group.userId);
        }
        removedFiles += fileRows.filter(row => String(row.user_id) === String(group.userId)).length;
    }
    for (const group of versionRowsByUser.values()) {
        const ids = [...group.rows.keys()];
        for (const idChunk of chunkArray(ids)) {
            if (!idChunk.length) continue;
            const placeholders = idChunk.map(() => '?').join(',');
            await db.run(
                `DELETE FROM file_versions WHERE user_id = ? AND id IN (${placeholders})`,
                [group.userId, ...idChunk]
            );
        }
    }
    for (const group of foldersByUser.values()) {
        const rowsById = new Map(group.rows.map(row => [String(row.id), row]));
        const retained = new Set(group.rows
            .filter(row => Number(row.has_foreign_child) || Number(row.has_foreign_file))
            .map(row => String(row.id)));
        // Keep ancestors of any retained directory too, so rows for another source never lose a parent.
        const queue = [...retained];
        while (queue.length) {
            const row = rowsById.get(queue.pop());
            const parentKey = row?.parent_id == null ? '' : String(row.parent_id);
            if (parentKey && rowsById.has(parentKey) && !retained.has(parentKey)) {
                retained.add(parentKey);
                queue.push(parentKey);
            }
        }
        const allFolderIds = group.rows.map(row => Number(row.id)).filter(Number.isInteger);
        const deletableFolderIds = allFolderIds.filter(id => !retained.has(String(id)));
        const deletable = new Set(deletableFolderIds.map(String));
        const retainedFolderIds = allFolderIds.filter(id => !deletable.has(String(id)));
        if (allFolderIds.length) await deleteSharesForItems(db, 'folder', allFolderIds, group.userId);
        retainedFolders += retainedFolderIds.length;
        removedFolders += deletableFolderIds.length;
        const fileIds = [...(fileIdsByUser.get(String(group.userId))?.ids || [])];
        await executeDeletion(db, fileIds, deletableFolderIds, group.userId);
        for (const idChunk of chunkArray(retainedFolderIds)) {
            if (!idChunk.length) continue;
            const placeholders = idChunk.map(() => '?').join(',');
            await db.run(
                `UPDATE folders SET storage_id = NULL, mount_path = NULL
                 WHERE user_id = ? AND id IN (${placeholders})`,
                [group.userId, ...idChunk]
            );
        }
    }
    // 文件可位于普通目录（该目录本身不归属此源），因此也要删除未落入待删目录组的源文件行。
    for (const group of fileIdsByUser.values()) {
        if (foldersByUser.has(String(group.userId))) continue;
        await executeDeletion(db, [...group.ids], [], group.userId);
    }

    return {
        files: removedFiles,
        folders: removedFolders,
        retainedFolders,
        versions: [...versionRowsByUser.values()].reduce((total, group) => total + group.rows.size, 0)
    };
}

export async function softDeleteItems(db, fileIds = [], folderIds = [], userId, options = {}) {
    const { allowLocked = false, allowHiddenMounts = false } = options;
    fileIds = [...new Set((fileIds || []).map(String))];
    folderIds = [...new Set((folderIds || []).map(id => parseInt(id, 10)).filter(Number.isInteger))];
    const visibleFiles = await getFilesByIds(db, fileIds, userId, { allowHiddenMounts });
    if (visibleFiles.length !== fileIds.length) throw new Error('文件不存在或无权删除');
    for (const folderId of folderIds) {
        if (!await getFolder(db, folderId, userId, { allowHiddenMounts })) throw new Error('目录不存在或无权删除');
        const subtree = await getFolderDeletionData(db, folderId, userId);
        if (subtree.folders.some(folder => folder.mount_source_id)) {
            throw new Error('目录中包含挂载点，请先解除挂载后再删除');
        }
    }

    if (!allowLocked && folderIds && folderIds.length > 0) {
        // 祖先目录被锁定 → 不允许删除（避免删除加密目录内的内容）
        for (const folderId of folderIds) {
            const ancestor = await findLockedAncestor(db, folderId, userId);
            if (ancestor) {
                throw new Error(`文件夹 "${ancestor.name}" 已加密保护，无法删除。请先移除密码（解密）。`);
            }
        }
        // 子树中存在锁定目录 → 同样不允许
        const lockedName = await findLockedDescendantName(db, folderIds, userId);
        if (lockedName) {
            throw new Error(`文件夹 "${lockedName}" 已加密保护，无法删除。请先移除密码（解密）。`);
        }
    }

    if (!allowLocked && fileIds && fileIds.length > 0) {
        for (const chunk of chunkArray(fileIds)) {
            const placeholders = chunk.map(() => '?').join(',');
            const rows = await db.all(
                `SELECT fileName, folder_id FROM files WHERE message_id IN (${placeholders}) AND user_id = ? AND is_deleted = 0`,
                [...chunk, userId]
            );
            for (const row of rows) {
                if (row.folder_id && await isFolderPathLocked(db, row.folder_id, userId)) {
                    throw new Error(`文件 "${row.fileName}" 位于已加密目录，无法删除。`);
                }
            }
        }
    }

    const now = Date.now();
    let targetFileIds = new Set(fileIds || []);
    let targetFolderIds = new Set(folderIds || []);

    if (folderIds && folderIds.length > 0) {
        for (const folderId of folderIds) {
            const data = await getFolderDeletionData(db, folderId, userId);
            data.files.forEach(f => targetFileIds.add(f.message_id));
            data.folders.forEach(f => targetFolderIds.add(f.id));
        }
    }

    const finalFileIds = Array.from(targetFileIds);
    const finalFolderIds = Array.from(targetFolderIds);

    // 软删除时同步撤销分享：避免“已删除文件仍可通过旧链接下载”
    // 选中项可能很多，必须分块，否则会超过 D1 的绑定参数上限
    for (const chunk of chunkArray(finalFileIds)) {
        if (chunk.length === 0) continue;
        const place = chunk.map(() => '?').join(',');
        await db.run(
            `UPDATE files SET is_deleted = 1, deleted_at = ?, share_token = NULL, share_expires_at = NULL, share_password = NULL
             WHERE message_id IN (${place}) AND user_id = ?`,
            [now, ...chunk, userId]
        );
    }
    for (const chunk of chunkArray(finalFolderIds)) {
        if (chunk.length === 0) continue;
        const place = chunk.map(() => '?').join(',');
        await db.run(
            `UPDATE folders SET is_deleted = 1, deleted_at = ?, share_token = NULL, share_expires_at = NULL, share_password = NULL
             WHERE id IN (${place}) AND user_id = ?`,
            [now, ...chunk, userId]
        );
    }

    // 分享记录现在存放在独立的 shares 表中，需要一并撤销
    const { deleteSharesForItems } = await import('./shares.js');
    await deleteSharesForItems(db, 'file', finalFileIds, userId);
    await deleteSharesForItems(db, 'folder', finalFolderIds, userId);
    return { success: true };
}

// ---------------------------------------------------------------------------------
// 递归合并函数 (Internal Helper)
// ---------------------------------------------------------------------------------
async function mergeFolders(db, sourceId, targetId, userId, visited = new Set()) {
    if (sourceId === targetId) return;
    const sourceKey = String(sourceId);
    if (visited.has(sourceKey)) throw new Error('目录结构存在循环，无法继续合并');
    visited.add(sourceKey);
    // This helper is called only from moveItems' overwrite-conflict path.
    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, fileName FROM files WHERE folder_id = ? AND user_id = ? AND deleted_at IS NULL`, [sourceId, userId]);

    for (const file of files) {
        const existing = await db.get(`SELECT ${SAFE_SELECT_MESSAGE_ID} FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, file.fileName, userId]);

        if (existing) {
            const trashName = `${file.fileName}_overwritten_${Date.now()}`;
            await db.run(`UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?`,
                [Date.now(), trashName, existing.message_id, userId]);
            await db.run(`UPDATE files SET folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
        } else {
            try {
                await db.run(`UPDATE files SET folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
            } catch (e) {
                if (e.message && e.message.includes('UNIQUE')) {
                    await handleTrashConflict(db, 'files', 'fileName', 'folder_id', file.fileName, targetId, userId);
                    await db.run(`UPDATE files SET folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
                } else throw e;
            }
        }
    }

    // Merge nested folders recursively. A stale trashed name is renamed aside before the move.
    const folders = await db.all(`SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL`, [sourceId, userId]);

    for (const folder of folders) {
        const existing = await db.get(`SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, folder.name, userId]);

        if (existing) {
            await mergeFolders(db, folder.id, existing.id, userId, visited);

            const remainingFiles = await db.get(`SELECT 1 FROM files WHERE folder_id = ? AND deleted_at IS NULL LIMIT 1`, [folder.id]);
            const remainingFolders = await db.get(`SELECT 1 FROM folders WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1`, [folder.id]);

            if (!remainingFiles && !remainingFolders) {
                await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [folder.id, userId]);
            }
        } else {
            try {
                await db.run(`UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?`, [targetId, folder.id, userId]);
            } catch (e) {
                if (e.message && e.message.includes('UNIQUE')) {
                    await handleTrashConflict(db, 'folders', 'name', 'parent_id', folder.name, targetId, userId);
                    await db.run(`UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?`, [targetId, folder.id, userId]);
                } else throw e;
            }
        }
    }
}

// =================================================================================
// 10. 移动与重命名 (Exports)
// =================================================================================

// 移动前的跨源检查：所有要移动的项目必须与目标目录属于同一个存储源。
// 返回 true 表示“没有需要移动的项目”（调用方可直接返回成功）。
async function assertSameStorageSource(db, config, targetId, fileIds, folderIds, userId) {
    const { lookupFolderStorageId, listStorages, findStorage } = await import('./storage/index.js');
    const sources = listStorages(config);
    // 没有多源配置时不需要检查（单源部署行为完全不变）
    if (sources.length === 0) return fileIds.length === 0 && folderIds.length === 0;

    const targetSourceId = await lookupFolderStorageId(db, targetId, config);
    const sourceName = (id) => {
        const found = findStorage(config, id);
        return found ? found.name : String(id || '默认源');
    };

    const describe = (id) => `「${sourceName(id)}」`;

    // 文件：位置由它所在目录决定
    for (const fileId of fileIds) {
        const file = await db.get(
            'SELECT fileName, folder_id FROM files WHERE message_id = ? AND user_id = ? AND is_deleted = 0',
            [fileId, userId]
        );
        if (!file) continue; // 交给后续逻辑报“文件不存在”
        if (String(file.folder_id) === String(targetId)) continue;
        const fileSourceId = await lookupFolderStorageId(db, file.folder_id, config);
        if (fileSourceId !== targetSourceId) {
            throw new Error(`不能跨存储源移动：文件「${file.fileName}」在 ${describe(fileSourceId)}，目标是 ${describe(targetSourceId)}。请先在同一个源内移动。`);
        }
    }

    // 目录：自身归属（或挂载点挂的源）决定；被移动的整个子树上不能有别的源
    for (const fid of folderIds) {
        const folder = await db.get(
            'SELECT id, name, parent_id, storage_id, mount_source_id FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0',
            [fid, userId]
        );
        if (!folder) continue;
        const folderSourceId = folder.mount_source_id || (await lookupFolderStorageId(db, fid, config));
        if (folderSourceId !== targetSourceId) {
            throw new Error(`不能跨存储源移动：文件夹「${folder.name}」在 ${describe(folderSourceId)}，目标是 ${describe(targetSourceId)}。`);
        }
        // 子树里如果有别的源（挂载点或后期指定的源），移动会导致归属错乱
        const foreign = await db.get(
            `WITH RECURSIVE subtree(id) AS (
                 SELECT id FROM folders WHERE id = ? AND user_id = ?
                 UNION ALL
                 SELECT f.id FROM folders f JOIN subtree s ON f.parent_id = s.id WHERE f.user_id = ?
             )
             SELECT g.name, COALESCE(g.mount_source_id, g.storage_id) AS src
             FROM folders g JOIN subtree s ON g.id = s.id
             WHERE COALESCE(g.mount_source_id, g.storage_id) IS NOT NULL
               AND COALESCE(g.mount_source_id, g.storage_id) != ?
             LIMIT 1`,
            [fid, userId, userId, targetSourceId]
        );
        if (foreign) {
            throw new Error(`不能跨存储源移动：文件夹「${folder.name}」里包含属于 ${describe(foreign.src)} 的内容（${foreign.name}），请先处理。`);
        }
    }

    return fileIds.length === 0 && folderIds.length === 0;
}

export async function moveItems(db, storage, fileIds = [], folderIds = [], targetFolderId, userId, conflictMode = 'rename', options = {}) {
    const targetId = parseInt(targetFolderId, 10);
    if (!Number.isInteger(targetId)) throw new Error('无效的目标文件夹');

    const { allowLocked = false, allowHiddenMounts = false } = options;
    const target = await getFolder(db, targetId, userId, { allowHiddenMounts });
    if (!target) throw new Error('目标文件夹不存在或无权访问');

    fileIds = [...new Set((fileIds || []).map(String))];
    folderIds = [...new Set((folderIds || []).map(id => parseInt(id, 10)).filter(Number.isInteger))];
    const visibleFiles = await getFilesByIds(db, fileIds, userId, { allowHiddenMounts });
    if (visibleFiles.length !== fileIds.length) throw new Error('文件不存在或无权访问');
    for (const folderId of folderIds) {
        if (!await getFolder(db, folderId, userId, { allowHiddenMounts })) throw new Error('文件夹不存在或无权访问');
    }
    if (!allowLocked && folderIds.length > 0) {
        const lockedName = await findLockedDescendantName(db, folderIds, userId);
        if (lockedName) throw new Error(`源文件夹中包含受密码保护的目录「${lockedName}」，无法移动`);
    }

    // 禁止跨存储源移动：移动只改元数据（folder_id / parent_id），对象仍留在原源上。
    // 若目标目录属于另一个源，数据库记录与实际对象位置会分离（读得到但位置错乱），
    // 因此这里直接拒绝。真正搬运对象需要“读+写+删”，大文件会超时，单独做比较稳妥。
    const config = options.config || {};
    if (await assertSameStorageSource(db, config, targetId, fileIds, folderIds, userId)) return { success: true };

    // 1. 处理文件移动
    for (const fileId of fileIds) {
        const file = await db.get(
            "SELECT fileName, folder_id FROM files WHERE message_id = ? AND user_id = ? AND is_deleted = 0",
            [fileId, userId]
        );
        if (!file) throw new Error('文件不存在或无权访问');
        if (file.folder_id == targetId) continue;
        if (!allowLocked && await isFolderPathLocked(db, file.folder_id, userId)) {
            throw new Error(`文件 "${file.fileName}" 位于已加密目录，无法移动`);
        }

        let finalName = file.fileName;
        const existing = await db.get(
            "SELECT message_id, fileName FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL",
            [targetId, file.fileName, userId]
        );

        if (existing) {
            if (conflictMode === 'overwrite') {
                const trashName = `${existing.fileName}_overwritten_${Date.now()}`;
                await db.run("UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?", 
                    [Date.now(), trashName, existing.message_id, userId]);
            } else if (conflictMode === 'skip') {
                continue; 
            } else {
                finalName = await getUniqueName(db, targetId, file.fileName, userId, 'file');
            }
        }
        
        try {
            await db.run("UPDATE files SET folder_id = ?, fileName = ? WHERE message_id = ? AND user_id = ?", [targetId, finalName, fileId, userId]);
        } catch (err) {
            if (err.message && err.message.includes('UNIQUE')) {
                 const resolved = await handleTrashConflict(db, 'files', 'fileName', 'folder_id', finalName, targetId, userId);
                 if (resolved) await db.run("UPDATE files SET folder_id = ?, fileName = ? WHERE message_id = ? AND user_id = ?", [targetId, finalName, fileId, userId]);
                 else throw err;
            } else throw err;
        }
    }

    // 2. 处理文件夹移动
    for (const fid of folderIds) {
        if (fid === targetId) continue;

        const folder = await db.get(
            "SELECT name, id, password, parent_id FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0",
            [fid, userId]
        );
        if (!folder) throw new Error('文件夹不存在或无权访问');
        if (String(folder.parent_id) === String(targetId)) continue;

        const sourceAncestor = allowLocked ? null : await findLockedAncestor(db, fid, userId);
        if (sourceAncestor) {
            throw new Error(`文件夹 "${sourceAncestor.name}" 已加密，无法移动`);
        }

        // 阻止把目录移动到自身或自身的子孙目录中（否则会形成环）
        if (await isDescendant(db, fid, targetId, userId)) {
            throw new Error(`不能将文件夹 "${folder.name}" 移动到其自身或子目录中`);
        }

        const existingFolder = await db.get(
            "SELECT id, name FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL",
            [targetId, folder.name, userId]
        );

        if (existingFolder) {
            if (conflictMode === 'overwrite') {
                await mergeFolders(db, fid, existingFolder.id, userId);

                const remainingFiles = await db.get(`SELECT 1 FROM files WHERE folder_id = ? AND deleted_at IS NULL LIMIT 1`, [fid]);
                const remainingFolders = await db.get(`SELECT 1 FROM folders WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1`, [fid]);
                if (!remainingFiles && !remainingFolders) {
                    await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [fid, userId]);
                }
            } else if (conflictMode === 'skip') {
                continue;
            } else {
                const finalName = await getUniqueName(db, targetId, folder.name, userId, 'folder');
                await db.run("UPDATE folders SET parent_id = ?, name = ? WHERE id = ? AND user_id = ?", [targetId, finalName, fid, userId]);
            }
        } else {
            try {
                await db.run("UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?", [targetId, fid, userId]);
            } catch (err) {
                if (err.message && err.message.includes('UNIQUE')) {
                    const resolved = await handleTrashConflict(db, 'folders', 'name', 'parent_id', folder.name, targetId, userId);
                    if (resolved) await db.run("UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?", [targetId, fid, userId]);
                    else throw err;
                } else throw err;
            }
        }
    }
    return { success: true };
}

// 递归还原并合并 (Restore & Merge Helper)
async function restoreAndMergeFolder(db, sourceId, targetId, userId, visited = new Set()) {
    if (sourceId === targetId) return;
    const sourceKey = String(sourceId);
    if (visited.has(sourceKey)) throw new Error('目录结构存在循环，无法继续还原');
    visited.add(sourceKey);
    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, fileName FROM files WHERE folder_id = ? AND user_id = ?`, [sourceId, userId]);

    for (const file of files) {
        const existing = await db.get(`SELECT ${SAFE_SELECT_MESSAGE_ID} FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, file.fileName, userId]);

        if (existing) {
            const trashName = `${file.fileName}_overwritten_${Date.now()}`;
            await db.run(`UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?`,
                [Date.now(), trashName, existing.message_id, userId]);
            await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL, folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
        } else {
            await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL, folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
        }
    }

    const folders = await db.all(`SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ?`, [sourceId, userId]);

    for (const folder of folders) {
        const existing = await db.get(`SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, folder.name, userId]);

        if (existing) {
            await restoreAndMergeFolder(db, folder.id, existing.id, userId, visited);
            await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [folder.id, userId]);
        } else {
            await db.run(`UPDATE folders SET is_deleted = 0, deleted_at = NULL, parent_id = ? WHERE id = ? AND user_id = ?`, [targetId, folder.id, userId]);
            await cascadeRestore(db, folder.id, userId);
        }
    }
}

async function cascadeRestore(db, folderId, userId, visited = new Set()) {
    const folderKey = String(folderId || '');
    if (!folderKey || visited.has(folderKey)) return;
    visited.add(folderKey);

    await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL WHERE folder_id = ? AND user_id = ?`, [folderId, userId]);
    const subs = await db.all(`SELECT id FROM folders WHERE parent_id = ? AND user_id = ?`, [folderId, userId]);
    for (const sub of subs) {
        const subKey = String(sub.id);
        if (visited.has(subKey)) continue;
        await db.run(`UPDATE folders SET is_deleted = 0, deleted_at = NULL WHERE id = ? AND user_id = ?`, [sub.id, userId]);
        await cascadeRestore(db, sub.id, userId, visited);
    }
}

// =================================================================================
// [核心新增] 检查还原冲突 (Check Restore Conflicts)
// =================================================================================
export async function checkRestoreConflicts(db, fileIds = [], folderIds = [], userId) {
    const conflicts = [];
    const root = await getRootFolder(db, userId);
    const rootId = root ? root.id : null;

    // 1. 检查文件夹冲突
    for (const id of (folderIds || [])) {
        const folder = await db.get("SELECT id, name, parent_id FROM folders WHERE id = ? AND user_id = ?", [id, userId]);
        if (!folder) continue;

        let targetParentId = folder.parent_id;
        if (targetParentId) {
            const parent = await db.get("SELECT is_deleted FROM folders WHERE id = ?", [targetParentId]);
            if (!parent || parent.is_deleted) {
                targetParentId = rootId;
            }
        } else {
            targetParentId = rootId;
        }

        const existing = await db.get(
            "SELECT 1 FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL",
            [targetParentId, folder.name, userId]
        );
        if (existing) {
            conflicts.push(folder.name);
        }
    }

    // 2. 检查文件冲突
    for (const id of (fileIds || [])) {
        const file = await db.get("SELECT message_id, fileName, folder_id FROM files WHERE message_id = ? AND user_id = ?", [id, userId]);
        if (!file) continue;

        let targetFolderId = file.folder_id;
        if (targetFolderId) {
            const parent = await db.get("SELECT is_deleted FROM folders WHERE id = ? AND user_id = ?", [targetFolderId, userId]);
            if (!parent || parent.is_deleted) {
                targetFolderId = rootId;
            }
        } else {
            targetFolderId = rootId;
        }

        const existing = await db.get(
            "SELECT 1 FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL",
            [targetFolderId, file.fileName, userId]
        );
        if (existing) {
            conflicts.push(file.fileName);
        }
    }

    return conflicts;
}

export async function restoreItems(db, storage, fileIds = [], folderIds = [], userId, conflictMode = 'rename') {
    for (const id of (folderIds || [])) {
        const folder = await db.get("SELECT id, name, parent_id FROM folders WHERE id = ? AND user_id = ?", [id, userId]);
        if (!folder) continue;

        let targetParentId = folder.parent_id;
        const parent = targetParentId
            ? await db.get("SELECT is_deleted FROM folders WHERE id = ? AND user_id = ?", [targetParentId, userId])
            : null;
        if (!targetParentId || !parent || parent.is_deleted) {
            const root = await getRootFolder(db, userId);
            if (!root) throw new Error('根目录不存在，无法还原');
            targetParentId = root.id;
        }

        const existingFolder = await db.get(
            "SELECT id, name FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL", 
            [targetParentId, folder.name, userId]
        );

        if (existingFolder) {
            if (conflictMode === 'overwrite') {
                await restoreAndMergeFolder(db, id, existingFolder.id, userId);
                await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [id, userId]);
            } else if (conflictMode === 'skip') {
                continue; 
            } else {
                const newName = await getUniqueName(db, targetParentId, folder.name, userId, 'folder');
                await db.run("UPDATE folders SET name = ?, parent_id = ?, is_deleted = 0, deleted_at = NULL WHERE id = ? AND user_id = ?", 
                    [newName, targetParentId, id, userId]);
                await cascadeRestore(db, id, userId);
            }
        } else {
            try {
                await db.run("UPDATE folders SET parent_id = ?, is_deleted = 0, deleted_at = NULL WHERE id = ? AND user_id = ?", 
                    [targetParentId, id, userId]);
            } catch(e) {
                if (e.message && e.message.includes('UNIQUE')) {
                    await handleTrashConflict(db, 'folders', 'name', 'parent_id', folder.name, targetParentId, userId);
                    await db.run("UPDATE folders SET parent_id = ?, is_deleted = 0, deleted_at = NULL WHERE id = ? AND user_id = ?", 
                        [targetParentId, id, userId]);
                } else throw e;
            }
            await cascadeRestore(db, id, userId);
        }
    }

    for (const id of (fileIds || [])) {
        const file = await db.get("SELECT message_id, fileName, folder_id FROM files WHERE message_id = ? AND user_id = ?", [id, userId]);
        if (!file) continue;

        let targetFolderId = file.folder_id;
        const parent = targetFolderId
            ? await db.get("SELECT is_deleted FROM folders WHERE id = ? AND user_id = ?", [targetFolderId, userId])
            : null;
        if (!targetFolderId || !parent || parent.is_deleted) {
            const root = await getRootFolder(db, userId);
            if (!root) throw new Error('根目录不存在，无法还原');
            targetFolderId = root.id;
        }

        const existingFile = await db.get(
            "SELECT message_id, fileName FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL",
            [targetFolderId, file.fileName, userId]
        );

        if (existingFile) {
            if (conflictMode === 'overwrite') {
                const trashName = `${existingFile.fileName}_overwritten_${Date.now()}`;
                await db.run("UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?",
                    [Date.now(), trashName, existingFile.message_id, userId]);
                await db.run("UPDATE files SET is_deleted = 0, deleted_at = NULL, folder_id = ? WHERE message_id = ? AND user_id = ?",
                    [targetFolderId, id, userId]);
            } else if (conflictMode === 'skip') {
                continue; 
            } else {
                const newName = await getUniqueName(db, targetFolderId, file.fileName, userId, 'file');
                await db.run("UPDATE files SET fileName = ?, folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ? AND user_id = ?",
                    [newName, targetFolderId, id, userId]);
            }
        } else {
             try {
                await db.run("UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ? AND user_id = ?",
                    [targetFolderId, id, userId]);
             } catch(e) {
                 if (e.message && e.message.includes('UNIQUE')) {
                     await handleTrashConflict(db, 'files', 'fileName', 'folder_id', file.fileName, targetFolderId, userId);
                     await db.run("UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL WHERE message_id = ? AND user_id = ?",
                        [targetFolderId, id, userId]);
                 } else throw e;
             }
        }
    }

    return { success: true };
}

// =================================================================================
// 8. 回收站内容
// =================================================================================

export async function getTrashContents(db, userId, { allowHiddenMounts = false, allowLocked = false } = {}) {
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const lockedFilter = allowLocked ? '1 = 1' : 'fs.is_path_locked = 0';
    const sqlFolders = VISIBLE_FOLDER_CTE + `
        SELECT f.id, f.name, f.deleted_at, 'folder' as type
        FROM folders f
        JOIN folder_status fs ON fs.id = f.id
        LEFT JOIN folders p ON f.parent_id = p.id AND p.user_id = f.user_id
        WHERE f.user_id = ? AND f.is_deleted = 1
          AND (f.parent_id IS NULL OR p.is_deleted = 0 OR p.is_deleted IS NULL)
          AND ${hiddenFilter} AND ${lockedFilter}
        ORDER BY f.deleted_at DESC
    `;
    const sqlFiles = VISIBLE_FOLDER_CTE + `
        SELECT CAST(f.message_id AS TEXT) AS message_id, CAST(f.message_id AS TEXT) AS id,
               f.folder_id, f.fileName as name, f.size, f.deleted_at, 'file' as type
        FROM files f
        JOIN folder_status fs ON fs.id = f.folder_id
        LEFT JOIN folders p ON f.folder_id = p.id AND p.user_id = f.user_id
        WHERE f.user_id = ? AND f.is_deleted = 1
          AND (p.is_deleted = 0 OR p.is_deleted IS NULL)
          AND ${hiddenFilter} AND ${lockedFilter}
        ORDER BY f.deleted_at DESC
    `;
    const folders = await db.all(sqlFolders, [userId, userId, userId]);
    const files = await db.all(sqlFiles, [userId, userId, userId]);
    
    return { 
        folders: folders.map(f => ({ ...f, encrypted_id: encrypt(f.id) })),
        files 
    };
}

async function permanentlyDeleteMountMetadata(db, storage, mountFolderId, userId, resolveStorage = null) {
    const deletion = await getFolderDeletionData(db, mountFolderId, userId);
    const fileIds = [...new Set(deletion.files.map(file => String(file.message_id)))];
    const folderIds = [...new Set(deletion.folders.map(folder => Number(folder.id)))];
    const { getVersionsForFiles, deleteVersionsForFiles } = await import('./versions.js');
    const { deleteSharesForItems } = await import('./shares.js');

    if (fileIds.length) {
        const versionRows = await getVersionsForFiles(db, fileIds, userId);
        await removeStoredObjects(storage, versionRows, [], userId, resolveStorage);
        await deleteVersionsForFiles(db, fileIds, userId);
        await deleteSharesForItems(db, 'file', fileIds, userId);
    }
    if (folderIds.length) await deleteSharesForItems(db, 'folder', folderIds, userId);

    // The mounted objects belong to the external storage source; deleting the local mount
    // must remove only this user's mirror rows and aliases, never the remote source content.
    await removeGlobalMountAliases(db, mountFolderId, { storage, resolveStorage });
    await executeDeletion(db, fileIds, folderIds, userId);
}

export async function emptyTrash(db, storage, userId, resolveStorage = null, options = {}) {
    const { allowLocked = false, allowHiddenMounts = false } = options;
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const files = await db.all(VISIBLE_FOLDER_CTE + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, f.file_id, f.folder_id, fs.is_path_locked
        FROM files f JOIN folder_status fs ON fs.id = f.folder_id
        LEFT JOIN folders p ON p.id = f.folder_id AND p.user_id = f.user_id
        WHERE f.user_id = ? AND f.is_deleted = 1
          AND (p.is_deleted = 0 OR p.is_deleted IS NULL)
          AND ${hiddenFilter}
    `, [userId, userId, userId]);
    const folders = await db.all(VISIBLE_FOLDER_CTE + `
        SELECT f.id, f.mount_source_id, fs.is_path_locked
        FROM folders f JOIN folder_status fs ON fs.id = f.id
        LEFT JOIN folders p ON p.id = f.parent_id AND p.user_id = f.user_id
        WHERE f.user_id = ? AND f.is_deleted = 1
          AND (f.parent_id IS NULL OR p.is_deleted = 0 OR p.is_deleted IS NULL)
          AND ${hiddenFilter}
    `, [userId, userId, userId]);
    if (!allowLocked) {
        const lockedFile = files.find(file => file.is_path_locked);
        if (lockedFile) throw new Error('回收站中包含已加密路径内的文件，无法清空');
        if (folders.some(folder => folder.is_path_locked)
            || await findLockedDescendantName(db, folders.map(folder => folder.id), userId)) {
            throw new Error('回收站中包含受密码保护的目录，无法清空');
        }
    }
    const fileIds = files.map(file => String(file.message_id));
    const mountRoots = folders.filter(folder => folder.mount_source_id);
    const folderIds = folders.filter(folder => !folder.mount_source_id).map(folder => folder.id);
    if (fileIds.length === 0 && folderIds.length === 0 && mountRoots.length === 0) return { success: true };

    // Delete ordinary file/folder objects first. If their backend fails, keep trashed mount
    // roots and aliases intact rather than partially emptying the user's trash.
    if (fileIds.length || folderIds.length) {
        await unifiedDelete(db, storage, null, null, userId, fileIds, folderIds, resolveStorage, { allowLocked, allowHiddenMounts });
    }
    for (const folder of mountRoots) {
        await permanentlyDeleteMountMetadata(db, storage, folder.id, userId, resolveStorage);
    }
    return { success: true };
}

// =================================================================================
// 9. 文件夹加密
// =================================================================================

export async function setFolderPassword(db, folderId, password, userId) {
    const finalPassword = (password && password.length > 0) ? password : null;
    const result = await db.run(`UPDATE folders SET password = ? WHERE id = ? AND user_id = ?`, [finalPassword, folderId, userId]);
    if (result.meta.changes === 0) throw new Error('文件夹未找到或无权操作');
    return { success: true };
}

export async function renameFile(db, storage, messageId, newFileName, userId) {
    newFileName = sanitizeName(newFileName);
    if (!newFileName) throw new Error('文件名无效');
    const file = await db.get("SELECT folder_id FROM files WHERE message_id = ? AND user_id = ?", [messageId, userId]);
    if (!file) throw new Error('File not found');
    try {
        await db.run(`UPDATE files SET fileName = ? WHERE message_id = ? AND user_id = ?`, [newFileName, messageId, userId]);
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
             const resolved = await handleTrashConflict(db, 'files', 'fileName', 'folder_id', newFileName, file.folder_id, userId);
             if (resolved) await db.run(`UPDATE files SET fileName = ? WHERE message_id = ? AND user_id = ?`, [newFileName, messageId, userId]);
             else throw err;
        } else throw err;
    }
    return { success: true };
}

export async function renameFolder(db, storage, folderId, newFolderName, userId) {
    newFolderName = sanitizeName(newFolderName);
    if (!newFolderName) throw new Error('文件夹名称无效');
    const folder = await db.get("SELECT parent_id FROM folders WHERE id = ? AND user_id = ?", [folderId, userId]);
    if (!folder) throw new Error('Folder not found');
    try {
        await db.run(`UPDATE folders SET name = ? WHERE id = ? AND user_id = ?`, [newFolderName, folderId, userId]);
    } catch (err) {
        if (err.message && err.message.includes('UNIQUE')) {
            const resolved = await handleTrashConflict(db, 'folders', 'name', 'parent_id', newFolderName, folder.parent_id, userId);
            if (resolved) {
                const retry = await db.run(`UPDATE folders SET name = ? WHERE id = ? AND user_id = ?`, [newFolderName, folderId, userId]);
                if (!retry.meta.changes) throw new Error('重命名失败：目标不存在');
            } else {
                throw new Error('同级目录下已存在同名文件夹');
            }
        } else throw err;
    }
    return { success: true };
}

// =================================================================================
// 11. 认证 Token
// =================================================================================

export async function createAuthToken(db, userId, token, expiresAt, meta = {}) {
    await db.run(
        `INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, token, expiresAt, Date.now(), meta.userAgent ? String(meta.userAgent).slice(0, 255) : null, meta.ip || null]
    );
}

export async function findAuthToken(db, token) {
    return await db.get(
        `SELECT t.id, t.user_id, t.expires_at, t.created_at, t.user_agent, t.ip,
                u.username, u.is_admin, u.permissions, u.is_disabled
         FROM auth_tokens t JOIN users u ON t.user_id = u.id WHERE t.token = ?`,
        [token]
    );
}

export async function deleteAuthToken(db, token) {
    await db.run(`DELETE FROM auth_tokens WHERE token = ?`, [token]);
}

// 会话管理：列出当前有效会话（不返回 token 本身，避免被前端脚本窃取）
export async function listAuthTokens(db, userId) {
    return await db.all(
        `SELECT id, created_at, expires_at, user_agent, ip FROM auth_tokens
         WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, id DESC`,
        [userId, Date.now()]
    );
}

export async function deleteAuthTokenById(db, id, userId) {
    const result = await db.run(`DELETE FROM auth_tokens WHERE id = ? AND user_id = ?`, [parseInt(id, 10), userId]);
    return (result?.meta?.changes || 0) > 0;
}

// =================================================================================
// 12. 扫描与导入
// =================================================================================

function storageReferenceScope(storageType, storageId, config = {}) {
    if (!storageId) return null;
    const storages = listStorages(config);
    const sameType = storages.filter(source => source.type === storageType);
    const preferred = sameType.find(source => source.id === defaultStorageId(config)) || sameType[0];
    return {
        storageId: String(storageId),
        includeLegacyTypeRows: String(preferred?.id || '') === String(storageId),
        includeDefaultFallbackRows: String(defaultStorageId(config) || '') === String(storageId)
    };
}

function storageReferencePredicate(storageType, scope) {
    if (!scope) {
        return {
            sql: "(storage_type IS NULL OR storage_type = '' OR storage_type = 'imported' OR storage_type = ?)",
            params: [storageType]
        };
    }
    const legacyStorageId = '(storage_id IS NULL OR storage_id = \'\')';
    return {
        sql: `(storage_id = ?
            OR (? = 1 AND ${legacyStorageId} AND storage_type = ?)
            OR (? = 1 AND ${legacyStorageId}
                AND (storage_type IS NULL OR storage_type = '' OR storage_type = 'imported')))` ,
        params: [scope.storageId, scope.includeLegacyTypeRows ? 1 : 0, storageType,
            scope.includeDefaultFallbackRows ? 1 : 0]
    };
}

function isSafeUserStorageObjectKey(fileId, userId) {
    if (typeof fileId !== 'string' || !Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) return false;
    const prefix = `${userId}/`;
    if (!fileId.startsWith(prefix) || fileId.length <= prefix.length || fileId.endsWith('/')) return false;
    if (toSafeStorageKey(fileId) !== fileId) return false;
    const segments = fileId.slice(prefix.length).split('/');
    return segments.length > 0 && segments.every(segment => !!segment && !segment.startsWith('.'));
}

async function getScanFolderStorageContext(db, folderId, userId, config, cache) {
    const startKey = String(folderId ?? '');
    if (!startKey) return { valid: false, sourceId: null, isMounted: false };
    if (cache.has(startKey)) return cache.get(startKey);

    const chain = [];
    const visited = new Set();
    let currentId = folderId;
    let context = null;
    while (currentId !== null && currentId !== undefined) {
        const key = String(currentId);
        if (visited.has(key)) {
            context = { valid: false, sourceId: null, isMounted: false };
            break;
        }
        visited.add(key);
        if (cache.has(key)) {
            context = cache.get(key);
            break;
        }
        const folder = await db.get(
            'SELECT id, parent_id, storage_id, mount_source_id, mount_path FROM folders WHERE id = ? AND user_id = ?',
            [currentId, userId]
        );
        if (!folder) {
            context = { valid: false, sourceId: null, isMounted: false };
            break;
        }
        chain.push(folder);
        if (folder.parent_id === null || folder.parent_id === undefined) {
            context = { valid: true, sourceId: defaultStorageId(config) || null, isMounted: false };
            break;
        }
        currentId = folder.parent_id;
    }

    if (!context) context = { valid: false, sourceId: null, isMounted: false };
    for (let i = chain.length - 1; i >= 0; i--) {
        const folder = chain[i];
        if (context.valid) {
            const hasMountPath = typeof folder.mount_path === 'string' && folder.mount_path.length > 0;
            if (folder.mount_source_id || hasMountPath) {
                context = {
                    valid: true,
                    sourceId: folder.mount_source_id
                        ? String(folder.mount_source_id)
                        : (folder.storage_id ? String(folder.storage_id) : context.sourceId),
                    isMounted: true
                };
            } else if (!context.isMounted && folder.storage_id) {
                context = { valid: true, sourceId: String(folder.storage_id), isMounted: false };
            }
        }
        cache.set(String(folder.id), context);
    }
    return cache.get(startKey) || context;
}

function isScanFolderCompatible(context, storageId) {
    return !!context?.valid && !context.isMounted
        && (!storageId || !context.sourceId || String(context.sourceId) === String(storageId));
}

async function resolveScanImportFolder(db, rootFolder, folderSegments, userId, storageId, config, folderContextCache, remoteFolderOwners) {
    let folderId = rootFolder.id;
    let segmentIndex = 0;
    const claimRemotePath = (id, remotePath) => {
        const key = String(id);
        const previousPath = remoteFolderOwners.get(key);
        if (previousPath && previousPath !== remotePath) return false;
        remoteFolderOwners.set(key, remotePath);
        return true;
    };

    // 新版对象 Key 为 userId/folderId/randomName.ext。若这个 ID 仍存在，
    // 直接映射回原目录，而不是把数字 ID 当成用户可见的目录名导入。
    if (folderSegments.length > 0 && /^\d+$/.test(folderSegments[0])) {
        const candidateId = Number(folderSegments[0]);
        if (Number.isSafeInteger(candidateId) && candidateId > 0) {
            const candidate = await db.get(
                `SELECT id, parent_id, is_deleted, deleted_at, mount_source_id
                 FROM folders WHERE id = ? AND user_id = ?`,
                [candidateId, userId]
            );
            if (candidate) {
                if (candidate.is_deleted || candidate.deleted_at || candidate.mount_source_id) {
                    return { folderId: null, error: '对象引用的目录已删除或属于挂载点' };
                }
                const isRoot = String(candidate.id) === String(rootFolder.id);
                const context = await getScanFolderStorageContext(db, candidate.id, userId, config, folderContextCache);
                if (!isRoot && !isScanFolderCompatible(context, storageId)) {
                    return { folderId: null, error: '对象引用的目录不属于所选存储源' };
                }
                folderId = candidate.id;
                segmentIndex = 1;
                if (!claimRemotePath(folderId, folderSegments.slice(0, segmentIndex).join('/'))) {
                    return { folderId: null, error: '多个远端路径映射到同一目录' };
                }
            }
        }
    }

    for (let i = segmentIndex; i < folderSegments.length; i++) {
        const rawName = folderSegments[i];
        const name = sanitizeName(rawName);
        if (!name) return { folderId: null, error: '远端目录名称无效' };

        const parentIsRoot = String(folderId) === String(rootFolder.id);
        const parentContext = await getScanFolderStorageContext(db, folderId, userId, config, folderContextCache);
        if (!parentContext.valid || parentContext.isMounted
            || (!parentIsRoot && !isScanFolderCompatible(parentContext, storageId))) {
            return { folderId: null, error: '远端目录父级不属于所选存储源' };
        }

        let child = await db.get(
            `SELECT id, parent_id, is_deleted, deleted_at, mount_source_id
             FROM folders WHERE parent_id = ? AND user_id = ? AND name = ?
               AND is_deleted = 0 AND deleted_at IS NULL ORDER BY id LIMIT 1`,
            [folderId, userId, name]
        );
        if (child) {
            if (child.is_deleted || child.deleted_at || child.mount_source_id) {
                return { folderId: null, error: '远端目录映射到已删除目录或挂载点' };
            }
            const childContext = await getScanFolderStorageContext(db, child.id, userId, config, folderContextCache);
            if (!isScanFolderCompatible(childContext, storageId)) {
                return { folderId: null, error: '同名本地目录属于其他存储源' };
            }
        } else {
            let createdNewFolder = false;
            try {
                const created = await createFolder(db, name, folderId, userId, storageId);
                child = created?.id ? { id: created.id } : null;
                createdNewFolder = !!child;
            } catch (error) {
                // A concurrent scan may have created this directory after the SELECT above.
                child = await db.get(
                    `SELECT id, parent_id, is_deleted, deleted_at, mount_source_id
                     FROM folders WHERE parent_id = ? AND user_id = ? AND name = ?
                       AND is_deleted = 0 AND deleted_at IS NULL ORDER BY id LIMIT 1`,
                    [folderId, userId, name]
                );
                if (!child) throw error;
            }
            if (!child?.id) return { folderId: null, error: '无法创建远端目录映射' };
            if (createdNewFolder) {
                folderContextCache.set(String(child.id), {
                    valid: true,
                    sourceId: storageId ? String(storageId) : (parentContext.sourceId || null),
                    isMounted: false
                });
            } else {
                const childContext = await getScanFolderStorageContext(db, child.id, userId, config, folderContextCache);
                if (!isScanFolderCompatible(childContext, storageId)) {
                    return { folderId: null, error: '并发创建的同名目录属于其他存储源' };
                }
            }
        }

        const remotePath = folderSegments.slice(0, i + 1).join('/');
        if (!claimRemotePath(child.id, remotePath)) {
            return { folderId: null, error: '多个远端路径映射到同一目录' };
        }
        folderId = child.id;
    }

    return { folderId, error: null };
}

export async function scanStorageAndImport(db, storage, userId, storageType, log, { storageId = null, config = {} } = {}) {
    const scope = storageReferenceScope(storageType, storageId, config);
    await log(`正在连接 ${storageType} 存储...`);
    try {
        const prefix = `${userId}/`;
        const remoteFiles = await storage.list(prefix);
        await log(`远程存储中发现 ${remoteFiles.length} 个文件。开始比对数据库...`);
        const rootFolder = await getRootFolder(db, userId);
        if (!rootFolder) throw new Error(`用户根目录不存在，请先登录该用户以初始化目录结构。`);
        let importCount = 0;
        let skipCount = 0;
        const folderContextCache = new Map();
        const folderPathCache = new Map();
        const remoteFolderOwners = new Map();
        const displayPathCache = new Map();
        for (const remote of remoteFiles) {
            const fileId = typeof remote?.fileId === 'string' ? remote.fileId : '';
            if (!isSafeUserStorageObjectKey(fileId, userId)) {
                skipCount++;
                await log('[跳过] 远端对象路径无效、不属于当前用户或位于隐藏目录');
                continue;
            }
            const relativeSegments = fileId.slice(prefix.length).split('/');
            if (relativeSegments.length > 65) {
                skipCount++;
                await log('[跳过] 远端目录层级超过安全上限');
                continue;
            }
            const rawFileName = relativeSegments.pop();
            const fileName = sanitizeName(rawFileName);
            if (!fileName) { skipCount++; continue; }
            if (!Number.isSafeInteger(remote.size) || remote.size < 0) {
                skipCount++;
                await log(`[跳过] ${fileName} 的大小无效`);
                continue;
            }

            const referenceFilter = storageReferencePredicate(storageType, scope);
            const existing = await db.get(
                `SELECT 1 FROM files WHERE file_id = ? AND user_id = ? AND ${referenceFilter.sql}`,
                [fileId, userId, ...referenceFilter.params]
            );
            if (existing) { skipCount++; continue; }

            const folderSegments = relativeSegments;
            const folderPathKey = folderSegments.join('/');
            let mappedFolder = folderPathCache.get(folderPathKey);
            if (!mappedFolder) {
                mappedFolder = folderSegments.length
                    ? await resolveScanImportFolder(
                        db, rootFolder, folderSegments, userId, storageId, config,
                        folderContextCache, remoteFolderOwners
                    )
                    : { folderId: rootFolder.id, error: null };
                folderPathCache.set(folderPathKey, mappedFolder);
            }
            if (!mappedFolder.folderId) {
                skipCount++;
                await log(`[跳过] ${fileName}：${mappedFolder.error || '远端目录无法安全映射'}`);
                continue;
            }

            const targetFolderId = mappedFolder.folderId;
            const uniqueName = await getUniqueName(db, targetFolderId, fileName, userId, 'file');
            const messageId = crypto.randomUUID();
            await addFile(db, {
                message_id: messageId, fileName: uniqueName, mimetype: 'application/octet-stream',
                file_id: fileId, thumb_file_id: null, tg_message_id: remote.tgMessageId ?? null,
                date: Number.isFinite(remote.updatedAt) && remote.updatedAt > 0 ? remote.updatedAt : Date.now(),
                size: remote.size
            }, targetFolderId, userId, storageType, storageId);

            if (!displayPathCache.has(String(targetFolderId))) {
                const path = await getFolderPath(db, targetFolderId, userId);
                displayPathCache.set(String(targetFolderId), path
                    .filter(folder => folder.name !== '/')
                    .map(folder => folder.name).join('/'));
            }
            const displayFolderPath = displayPathCache.get(String(targetFolderId));
            const displayName = displayFolderPath ? `${displayFolderPath}/${uniqueName}` : uniqueName;
            await log(`[导入] ${displayName} (${formatSize(remote.size)})`);
            importCount++;
        }
        await log(`扫描完成！新增: ${importCount}, 跳过: ${skipCount}`);
    } catch (e) { await log(`扫描失败: ${e.message}`); throw e; }
}

export async function getShareFolderAllFiles(db, folderId, userId) {
    const filesList = [];
    const visited = new Set();
    const usedPaths = new Set();
    async function recurse(currentId, currentPath) {
        const key = String(currentId || '');
        if (!key || visited.has(key)) return;
        visited.add(key);
        const mountContext = await getMountContext(db, currentId, userId);
        if (mountContext?.isHidden) return;
        const sqlFiles = `SELECT CAST(message_id AS TEXT) AS message_id, fileName, size, date, file_id, storage_type, storage_id, thumb_file_id FROM files WHERE folder_id = ? AND user_id = ? AND deleted_at IS NULL AND is_deleted = 0`;
        const files = await db.all(sqlFiles, [currentId, userId]);
        for (const f of files) {
            const safeName = sanitizeName(f.fileName) || 'unnamed';
            let zipPath = currentPath ? `${currentPath}/${safeName}` : safeName;
            if (usedPaths.has(zipPath)) {
                const dot = zipPath.lastIndexOf('.');
                const base = dot > 0 ? zipPath.slice(0, dot) : zipPath;
                const ext = dot > 0 ? zipPath.slice(dot) : '';
                let n = 2;
                while (usedPaths.has(`${base}_${n}${ext}`)) n++;
                zipPath = `${base}_${n}${ext}`;
            }
            usedPaths.add(zipPath);
            filesList.push({ ...f, zipPath });
        }
        const sqlFolders = `SELECT id, name, password FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL AND is_deleted = 0`;
        const folders = await db.all(sqlFolders, [currentId, userId]);
        for (const f of folders) {
            // 加密子目录不进入公开分享的打包结果
            if (f.password) continue;
            const safeFolderName = sanitizeName(f.name) || 'unnamed';
            const nextPath = currentPath ? `${currentPath}/${safeFolderName}` : safeFolderName;
            await recurse(f.id, nextPath);
        }
    }
    await recurse(folderId, "");
    return filesList;
}

// =================================================================================
// 13. 定时清理任务
// =================================================================================

export async function cleanupExpiredTokens(db) {
    const now = Date.now();
    await db.run("DELETE FROM auth_tokens WHERE expires_at < ?", [now]);
}

export async function cleanupTrash(db, storage, retentionDays = 30, resolveStorage = null) {
    const cutoff = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    const users = await db.all('SELECT id FROM users ORDER BY id');

    for (const { id: userId } of users) {
        try {
            const files = await db.all(VISIBLE_FOLDER_CTE + `
                SELECT ${SAFE_SELECT_MESSAGE_ID}
                FROM files fi JOIN folder_status fs ON fs.id = fi.folder_id
                LEFT JOIN folders parent ON parent.id = fi.folder_id AND parent.user_id = fi.user_id
                WHERE fi.user_id = ? AND fi.is_deleted = 1 AND fi.deleted_at < ?
                  AND (parent.is_deleted = 0 OR parent.is_deleted IS NULL)
                  AND fs.is_path_hidden = 0`,
                [userId, userId, userId, cutoff]
            );
            const folders = await db.all(VISIBLE_FOLDER_CTE + `
                SELECT f.id, f.mount_source_id
                FROM folders f JOIN folder_status fs ON fs.id = f.id
                LEFT JOIN folders parent ON parent.id = f.parent_id AND parent.user_id = f.user_id
                WHERE f.user_id = ? AND f.is_deleted = 1 AND f.deleted_at < ?
                  AND (f.parent_id IS NULL OR parent.is_deleted = 0 OR parent.is_deleted IS NULL)
                  AND fs.is_path_hidden = 0`,
                [userId, userId, userId, cutoff]
            );
            if (files.length === 0 && folders.length === 0) continue;

            const folderIds = [];
            const mountRoots = [];
            for (const folder of folders) {
                if (folder.mount_source_id) {
                    const context = await getMountContext(db, folder.id, userId);
                    if (context?.isOwner && !context.isHidden) mountRoots.push(folder.id);
                    continue;
                }
                const subtree = await getFolderDeletionData(db, folder.id, userId);
                if (subtree.folders.some(item => item.mount_source_id)) {
                    console.warn(`[AutoCleanup] User ${userId}: skipped folder ${folder.id}, a mounted root is inside its subtree.`);
                    continue;
                }
                folderIds.push(folder.id);
            }

            // 若子树中存在加密目录，跳过本次清理（不能以“自动清理”为名绕过密码）。
            const lockedName = await findLockedDescendantName(db, [...folderIds, ...mountRoots], userId);
            if (lockedName) {
                console.warn(`[AutoCleanup] User ${userId}: skipped, locked folder "${lockedName}" is in trash.`);
                continue;
            }

            // Delete ordinary trashed objects first. A backend failure must not remove mount
            // aliases before the user's remaining trash can be retried.
            if (files.length || folderIds.length) {
                await unifiedDelete(db, storage, null, null, userId, files.map(file => file.message_id), folderIds, resolveStorage);
            }
            // Deleting a trashed mount entry removes only its local mirror and aliases, not remote content.
            for (const mountFolderId of mountRoots) {
                await permanentlyDeleteMountMetadata(db, storage, mountFolderId, userId, resolveStorage);
            }
            console.log(`[AutoCleanup] User ${userId}: Cleaned ${files.length} files, ${folderIds.length + mountRoots.length} folders.`);
        } catch (e) {
            console.error(`[AutoCleanup] Failed for user ${userId}:`, e);
        }
    }
}

// =================================================================================
// 14. 收藏 / 标签 / 最近访问 / 批量重命名
// =================================================================================

// 标签：接受数组或逗号分隔字符串；去重、去空白、限制数量与长度
export function normalizeTags(tags) {
    const list = Array.isArray(tags) ? tags : String(tags || '').split(/[，,]/);
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const tag = String(raw || '').normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
        if (!tag || seen.has(tag)) continue;
        seen.add(tag);
        out.push(tag);
        if (out.length >= 20) break;
    }
    return out;
}

// 更新收藏状态 / 标签。直接写列而不是走 updateFile，避免把回收站里的项目意外还原。
export async function setItemMeta(db, itemType, itemId, { starred, tags } = {}, userId) {
    const fields = [];
    const params = [];
    if (starred !== undefined) {
        fields.push('starred = ?');
        params.push(starred ? 1 : 0);
    }
    if (tags !== undefined && itemType === 'file') {
        fields.push('tags = ?');
        params.push(normalizeTags(tags).join(',') || null);
    }
    if (fields.length === 0) return { success: true, changes: 0 };

    if (itemType === 'file') {
        params.push(String(itemId), userId);
        const result = await db.run(`UPDATE files SET ${fields.join(', ')} WHERE message_id = ? AND user_id = ?`, params);
        return { success: result.meta.changes > 0, changes: result.meta.changes };
    }
    if (itemType === 'folder') {
        const folderId = parseInt(itemId, 10);
        if (!Number.isInteger(folderId)) return { success: false, changes: 0 };
        params.push(folderId, userId);
        const result = await db.run(`UPDATE folders SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`, params);
        return { success: result.meta.changes > 0, changes: result.meta.changes };
    }
    throw new Error('类型错误');
}

// 记录一次“最近访问”（files.last_opened_at）。
// 只允许更新当前用户自己的记录；返回值仅供调试/日志使用。
export async function markFileOpened(db, messageId, userId) {
    const result = await db.run(
        'UPDATE files SET last_opened_at = ? WHERE message_id = ? AND user_id = ?',
        [Date.now(), String(messageId), userId]
    );
    return { updated: !!(result && result.meta && result.meta.changes > 0) };
}

// 计算“每个目录的整条路径是否被加密 / 删除 / 管理员隐藏”的公共 CTE。
// 从各用户根目录向下继承路径状态；每个目录只遍历一次，不会因固定深度上限漏掉深层祖先。
// 占位符顺序：两个 userId（根目录与递归步），外层查询再自行绑定 userId。
const VISIBLE_FOLDER_CTE = `
    WITH RECURSIVE folder_ancestry(id, parent_id, is_locked, is_deleted, is_hidden, is_foreign_mount) AS (
        SELECT f.id, f.parent_id,
               (f.password IS NOT NULL AND f.password != '') AS is_locked,
               (f.is_deleted OR EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   JOIN folders source_mount
                     ON source_mount.id = ma.mount_folder_id AND source_mount.user_id = ma.owner_user_id
                   WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id
                     AND (source_mount.is_deleted = 1 OR source_mount.deleted_at IS NOT NULL)
               )) AS is_deleted,
               EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   JOIN mount_folder_hides mh
                     ON mh.mount_folder_id = ma.mount_folder_id AND mh.user_id = ma.user_id
                   WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id
               ),
               EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id
                     AND ma.owner_user_id != f.user_id
               )
        FROM folders f WHERE f.user_id = ? AND f.parent_id IS NULL
        UNION ALL
        SELECT child.id, child.parent_id,
               (fa.is_locked OR (child.password IS NOT NULL AND child.password != '')),
               (fa.is_deleted OR child.is_deleted OR EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   JOIN folders source_mount
                     ON source_mount.id = ma.mount_folder_id AND source_mount.user_id = ma.owner_user_id
                   WHERE ma.alias_folder_id = child.id AND ma.user_id = child.user_id
                     AND (source_mount.is_deleted = 1 OR source_mount.deleted_at IS NOT NULL)
               )),
               (fa.is_hidden OR EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   JOIN mount_folder_hides mh
                     ON mh.mount_folder_id = ma.mount_folder_id AND mh.user_id = ma.user_id
                   WHERE ma.alias_folder_id = child.id AND ma.user_id = child.user_id
               )),
               (fa.is_foreign_mount OR EXISTS(
                   SELECT 1 FROM mount_aliases ma
                   WHERE ma.alias_folder_id = child.id AND ma.user_id = child.user_id
                     AND ma.owner_user_id != child.user_id
               ))
        FROM folders child JOIN folder_ancestry fa ON child.parent_id = fa.id
        WHERE child.user_id = ?
    ),
    folder_status AS (
        SELECT id,
               MAX(is_locked) AS is_path_locked,
               MAX(is_deleted) AS is_path_deleted,
               MAX(is_hidden) AS is_path_hidden,
               MAX(is_foreign_mount) AS is_path_foreign_mount
        FROM folder_ancestry GROUP BY id
    )
`;

// 收藏 / 最近访问 / 标签视图：与搜索一致，只返回未删除且不在加密路径下的项目
async function queryVisibleItems(db, userId, { fileWhere = '1=1', folderWhere = '1=1', fileParams = [], folderParams = [], fileOrder, folderOrder, limit = 200, allowHiddenMounts = false, allowLocked = false }) {
    const baseQuery = VISIBLE_FOLDER_CTE;
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const lockedFilter = allowLocked ? '1 = 1' : 'fs.is_path_locked = 0';
    const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 500));

    const files = await db.all(baseQuery + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT}, f.fileName as name, 'file' as type
        FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND ${lockedFilter} AND fs.is_path_deleted = 0 AND ${hiddenFilter}
          AND (${fileWhere})
        ORDER BY ${fileOrder} LIMIT ?`,
        [userId, userId, userId, ...fileParams, safeLimit]
    );
    const folders = await db.all(baseQuery + `
        SELECT f.id, f.name, f.parent_id, f.starred, 'folder' as type, (f.password IS NOT NULL AND f.password != '') as is_locked
        FROM folders f JOIN folder_status fs ON f.id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND ${lockedFilter} AND fs.is_path_deleted = 0 AND ${hiddenFilter}
          AND (${folderWhere})
        ORDER BY ${folderOrder} LIMIT ?`,
        [userId, userId, userId, ...folderParams, safeLimit]
    );
    return { folders: folders.map(f => ({ ...f, encrypted_id: encrypt(f.id) })), files };
}

export async function getStarredItems(db, userId, options = {}) {
    return await queryVisibleItems(db, userId, {
        ...options,
        fileWhere: 'f.starred = 1',
        folderWhere: 'f.starred = 1',
        fileOrder: 'f.fileName ASC',
        folderOrder: 'f.name ASC'
    });
}

export async function getRecentItems(db, userId, limit = 50, options = {}) {
    return await queryVisibleItems(db, userId, {
        ...options,
        fileWhere: 'f.last_opened_at IS NOT NULL',
        folderWhere: '0',
        fileOrder: 'f.last_opened_at DESC',
        folderOrder: 'f.name ASC',
        limit
    });
}

export async function getItemsByTag(db, userId, tag, options = {}) {
    const normalized = normalizeTags([tag])[0];
    if (!normalized) return { folders: [], files: [] };
    return await queryVisibleItems(db, userId, {
        ...options,
        fileWhere: `f.tags IS NOT NULL AND (',' || f.tags || ',') LIKE ?`,
        fileParams: [`%,${normalized},%`],
        folderWhere: '0',
        fileOrder: 'f.fileName ASC',
        folderOrder: 'f.name ASC'
    });
}

export async function listTags(db, userId, { allowHiddenMounts = false, allowLocked = false } = {}) {
    // 与文件列表一致：加密目录内的文件不参与统计，避免通过标签名泄露目录内容
    const hiddenFilter = allowHiddenMounts ? '1 = 1' : 'fs.is_path_hidden = 0';
    const lockedFilter = allowLocked ? '1 = 1' : 'fs.is_path_locked = 0';
    const rows = await db.all(
        VISIBLE_FOLDER_CTE + `
        SELECT f.tags FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND ${lockedFilter} AND fs.is_path_deleted = 0 AND ${hiddenFilter}
          AND f.tags IS NOT NULL AND f.tags != ''`,
        [userId, userId, userId]
    );
    const counts = new Map();
    for (const row of rows) {
        for (const tag of normalizeTags(row.tags)) {
            counts.set(tag, (counts.get(tag) || 0) + 1);
        }
    }
    return Array.from(counts.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
}

// 批量重命名：逐项处理并返回每项结果，单项失败不影响其他项
export async function batchRename(db, storage, items, userId) {
    const results = [];
    for (const item of items) {
        try {
            if (!['file', 'folder'].includes(item.type)) throw new Error('类型错误');
            const name = sanitizeName(item.name);
            if (!name) throw new Error('名称不能为空');
            const id = item.type === 'folder' ? parseInt(item.id, 10) : String(item.id);
            if (item.type === 'folder' && !Number.isInteger(id)) throw new Error('无效的文件夹 ID');
            const exists = item.type === 'folder'
                ? await db.get(`SELECT parent_id FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`, [id, userId])
                : await db.get(`SELECT folder_id AS parent_id FROM files WHERE message_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`, [id, userId]);
            if (!exists) throw new Error('项目不存在或已在回收站');
            if (await isItemLocked(db, id, item.type, userId)) throw new Error('位于已加密目录，无法重命名');

            // files 表没有同名唯一约束，这里主动拦截，避免批量重命名制造重名文件
            const conflict = item.type === 'folder'
                ? await db.get(
                    `SELECT 1 AS ok FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL`,
                    [exists.parent_id, name, userId, id]
                )
                : await db.get(
                    `SELECT 1 AS ok FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND message_id != ? AND is_deleted = 0 AND deleted_at IS NULL`,
                    [exists.parent_id, name, userId, id]
                );
            if (conflict) throw new Error('同名项目已存在');

            if (item.type === 'file') await renameFile(db, storage, id, name, userId);
            else await renameFolder(db, storage, id, name, userId);
            results.push({ id: item.id, type: item.type, success: true, name });
        } catch (e) {
            results.push({ id: item.id, type: item.type, success: false, message: e.message || '重命名失败' });
        }
    }
    return results;
}

// =================================================================================
// 15. 两步验证 (TOTP)
// =================================================================================

// 写入待激活的密钥：仅在尚未启用时允许覆盖，避免攻击者借已登录会话替换已启用的密钥
export async function setTotpSecret(db, userId, secret) {
    const result = await db.run(
        `UPDATE users SET totp_secret = ? WHERE id = ? AND (totp_enabled = 0 OR totp_enabled IS NULL)`,
        [secret, userId]
    );
    return (result?.meta?.changes || 0) > 0;
}

export async function enableTotp(db, userId, { backupCodes, lastStep }) {
    const result = await db.run(
        `UPDATE users SET totp_enabled = 1, totp_backup_codes = ?, totp_last_step = ? WHERE id = ? AND totp_secret IS NOT NULL`,
        [JSON.stringify(backupCodes || []), lastStep, userId]
    );
    return (result?.meta?.changes || 0) > 0;
}

export async function disableTotp(db, userId) {
    await db.run(
        `UPDATE users SET totp_enabled = 0, totp_secret = NULL, totp_backup_codes = NULL, totp_last_step = NULL WHERE id = ?`,
        [userId]
    );
    return { success: true };
}

// 记录已使用的时间步，防止同一验证码被重放
export async function updateTotpLastStep(db, userId, step) {
    await db.run(`UPDATE users SET totp_last_step = ? WHERE id = ?`, [step, userId]);
}

export async function updateTotpBackupCodes(db, userId, codes) {
    await db.run(`UPDATE users SET totp_backup_codes = ? WHERE id = ?`, [JSON.stringify(codes || []), userId]);
}

export function parseBackupCodes(raw) {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (e) {
        return [];
    }
}

// =================================================================================
// 16. 存储对账：找出「数据库有记录但对象丢失」与「对象存在但数据库无引用」的文件
// =================================================================================
export async function reconcileStorage(db, storage, userId, storageType, {
    limit = 2000, concurrency = 10, storageId = null, config = {}
} = {}) {
    const requestedLimit = Number(limit);
    const safeLimit = Math.max(1, Math.min(Number.isFinite(requestedLimit) && requestedLimit !== 0
        ? Math.floor(requestedLimit) : 2000, 20000));
    const requestedConcurrency = Number(concurrency);
    const safeConcurrency = Math.max(1, Math.min(Number.isSafeInteger(requestedConcurrency)
        ? requestedConcurrency : 10, 50));
    const scope = storageReferenceScope(storageType, storageId, config);
    const referenceFilter = storageReferencePredicate(storageType, scope);

    const files = await db.all(
        `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS} FROM files
         WHERE user_id = ? AND file_id IS NOT NULL AND file_id != ''
           AND ${referenceFilter.sql}
         ORDER BY id DESC LIMIT ?`,
        [userId, ...referenceFilter.params, safeLimit]
    );

    const missing = [];
    for (let i = 0; i < files.length; i += safeConcurrency) {
        const batch = files.slice(i, i + safeConcurrency);
        const results = await Promise.all(batch.map(async (file) => {
            try {
                const info = await storage.head(file.file_id);
                return info ? null : file;
            } catch (e) {
                // 网络/权限错误不能当作“对象丢失”，否则会误报；即使异常没有 message 也保留错误状态。
                return { ...file, error: typeof e?.message === 'string' && e.message ? e.message : '对象状态检查失败' };
            }
        }));
        for (const row of results) if (row) missing.push(row);
    }

    // Objects on other configured sources are not references in this source, even when
    // two sources share the same adapter type and happen to use identical object keys.
    let orphans = [];
    let orphanScan = 'ok';
    try {
        const remote = await storage.list(`${userId}/`);
        const referenced = new Set();
        for (const file of files) {
            referenced.add(file.file_id);
            if (file.thumb_file_id) referenced.add(file.thumb_file_id);
        }
        const currentFiles = await db.all(
            `SELECT file_id, thumb_file_id FROM files
             WHERE user_id = ? AND file_id IS NOT NULL AND file_id != '' AND ${referenceFilter.sql}`,
            [userId, ...referenceFilter.params]
        );
        for (const file of currentFiles) {
            referenced.add(file.file_id);
            if (file.thumb_file_id) referenced.add(file.thumb_file_id);
        }
        const versions = await db.all(
            `SELECT file_id, thumb_file_id FROM file_versions
             WHERE user_id = ? AND file_id IS NOT NULL AND file_id != '' AND ${referenceFilter.sql}`,
            [userId, ...referenceFilter.params]
        );
        for (const version of versions) {
            referenced.add(version.file_id);
            if (version.thumb_file_id) referenced.add(version.thumb_file_id);
        }

        orphans = remote
            // Re-check the user namespace locally instead of trusting a backend's prefix
            // filtering; an incomplete/buggy list response must never expose or delete another
            // user's objects. Match scan import's hidden-file and directory-marker exclusions.
            .filter(item => isSafeUserStorageObjectKey(item?.fileId, userId) && !referenced.has(item.fileId))
            .map(item => ({
                fileId: item.fileId,
                size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : 0,
                updatedAt: Number.isFinite(item.updatedAt) && item.updatedAt > 0 ? item.updatedAt : null
            }))
            .slice(0, safeLimit);
    } catch (e) {
        orphanScan = e.message || 'list failed';
    }

    return {
        storageType,
        ...(storageId ? { storageId: String(storageId) } : {}),
        checked: files.length,
        truncated: files.length >= safeLimit,
        missing: missing.map(f => ({
            messageId: f.message_id, fileName: f.fileName, fileId: f.file_id, size: f.size, error: f.error || null
        })),
        orphans,
        orphanScan
    };
}

export async function removeMissingFileRecords(db, storage, missing, userId, storageType, { storageId = null, config = {} } = {}) {
    const scope = storageReferenceScope(storageType, storageId, config);
    const referenceFilter = storageReferencePredicate(storageType, scope);
    const uniqueCandidates = new Map();
    for (const item of Array.isArray(missing) ? missing : []) {
        if (!item || item.error != null || typeof item.messageId !== 'string' || !item.messageId
            || typeof item.fileId !== 'string' || !item.fileId) continue;
        uniqueCandidates.set(JSON.stringify([item.messageId, item.fileId]), {
            messageId: item.messageId,
            fileId: item.fileId
        });
    }
    const candidates = [...uniqueCandidates.values()].slice(0, 20000);
    let removed = 0;
    let skipped = 0;

    for (let offset = 0; offset < candidates.length; offset += 10) {
        const batch = candidates.slice(offset, offset + 10);
        const checked = await Promise.all(batch.map(async candidate => {
            const row = await db.get(
                `SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files
                 WHERE CAST(message_id AS TEXT) = ? AND user_id = ? AND file_id = ?
                   AND ${referenceFilter.sql}
                 LIMIT 1`,
                [candidate.messageId, userId, candidate.fileId, ...referenceFilter.params]
            );
            if (!row) return { status: 'changed' };
            try {
                const info = await storage.head(row.file_id);
                return info ? { status: 'present' } : { status: 'missing', candidate };
            } catch (error) {
                return { status: 'error' };
            }
        }));

        const confirmed = checked.filter(item => item.status === 'missing').map(item => item.candidate);
        skipped += checked.length - confirmed.length;
        if (confirmed.length === 0) continue;

        const pairPredicate = confirmed.map(() => '(CAST(message_id AS TEXT) = ? AND file_id = ?)').join(' OR ');
        const pairParams = confirmed.flatMap(item => [item.messageId, item.fileId]);
        const matchingFiles = `SELECT CAST(message_id AS TEXT) FROM files
            WHERE user_id = ? AND (${pairPredicate}) AND ${referenceFilter.sql}`;
        const statements = [
            {
                sql: `DELETE FROM shares WHERE item_type = 'file' AND user_id = ?
                      AND item_id IN (${matchingFiles})`,
                params: [userId, userId, ...pairParams, ...referenceFilter.params]
            },
            {
                sql: `DELETE FROM file_versions WHERE user_id = ?
                      AND CAST(message_id AS TEXT) IN (${matchingFiles})
                      AND ${referenceFilter.sql}`,
                params: [userId, userId, ...pairParams, ...referenceFilter.params, ...referenceFilter.params]
            },
            {
                sql: `DELETE FROM files WHERE user_id = ? AND (${pairPredicate}) AND ${referenceFilter.sql}`,
                params: [userId, ...pairParams, ...referenceFilter.params]
            }
        ];
        const results = await db.runBatch(statements);
        const removedInBatch = Number(results?.[2]?.meta?.changes) || 0;
        removed += removedInBatch;
        skipped += confirmed.length - removedInBatch;
    }

    return { removed, skipped };
}

export async function removeOrphanObjects(storage, orphans, userId) {
    const rows = (orphans || [])
        .filter(orphan => isSafeUserStorageObjectKey(orphan?.fileId, userId))
        .map(orphan => ({ file_id: orphan.fileId, tg_message_id: null }));
    if (rows.length === 0) return 0;
    await storage.remove(rows, [], userId);
    return rows.length;
}
