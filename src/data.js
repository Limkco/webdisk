import { encrypt, decrypt } from './crypto.js';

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
// 使用单条递归 CTE + 深度上限，避免脏数据形成环时无限递归。
export async function findLockedAncestor(db, folderId, userId, maxDepth = 100) {
    if (!folderId) return null;
    return await db.get(
        `
        WITH RECURSIVE chain(id, parent_id, password, name, depth) AS (
            SELECT id, parent_id, password, name, 0
            FROM folders WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT f.id, f.parent_id, f.password, f.name, chain.depth + 1
            FROM folders f
            JOIN chain ON f.id = chain.parent_id
            WHERE f.user_id = ? AND chain.depth < ?
        )
        SELECT id, name FROM chain
        WHERE password IS NOT NULL AND password != ''
        ORDER BY depth ASC
        LIMIT 1
        `,
        [folderId, userId, userId, maxDepth]
    );
}

// 判断 nodeId 是否位于 ancestorId 的子树中（用于阻止把目录移动到自己的子孙里）
export async function isDescendant(db, ancestorId, nodeId, userId, maxDepth = 100) {
    if (!ancestorId || !nodeId) return false;
    if (Number(ancestorId) === Number(nodeId)) return true;

    const row = await db.get(
        `
        WITH RECURSIVE chain(id, parent_id, depth) AS (
            SELECT id, parent_id, 0 FROM folders WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT f.id, f.parent_id, chain.depth + 1
            FROM folders f
            JOIN chain ON f.id = chain.parent_id
            WHERE f.user_id = ? AND chain.depth < ?
        )
        SELECT 1 AS found FROM chain WHERE id = ? LIMIT 1
        `,
        [nodeId, userId, userId, maxDepth, ancestorId]
    );
    return !!row;
}

// 检查一组目录（含全部子孙）中是否存在受密码保护的目录。
// 删除 / 移动 / 合并前必须调用，避免绕过子目录锁。
export async function findLockedDescendantName(db, folderIds, userId, maxDepth = 100) {
    for (const folderId of (folderIds || [])) {
        if (!folderId) continue;
        const row = await db.get(
            `
            WITH RECURSIVE sub(id, parent_id, password, name, depth) AS (
                SELECT id, parent_id, password, name, 0
                FROM folders WHERE id = ? AND user_id = ?
                UNION ALL
                SELECT f.id, f.parent_id, f.password, f.name, sub.depth + 1
                FROM folders f
                JOIN sub ON f.parent_id = sub.id
                WHERE f.user_id = ? AND sub.depth < ?
            )
            SELECT name FROM sub
            WHERE password IS NOT NULL AND password != ''
            LIMIT 1
            `,
            [folderId, userId, userId, maxDepth]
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
    const sql = `DELETE FROM users WHERE id = ? AND is_admin = 0`;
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

// 删除用户及其全部数据（先清理存储对象，再删除数据库行）
export async function deleteUserWithData(db, storage, userId, resolveStorage = null) {
    const user = await findUserById(db, userId);
    if (!user) throw new Error('用户不存在');
    if (String(user.username).toLowerCase() === 'admin') throw new Error('不能删除默认管理员账号');
    if (user.is_admin) throw new Error('不能删除管理员账号');

    const files = await db.all(
        `SELECT ${SAFE_SELECT_MESSAGE_ID}, file_id, tg_message_id, thumb_file_id, storage_type, storage_id, folder_id FROM files WHERE user_id = ?`,
        [userId]
    );
    const folders = await db.all(`SELECT id FROM folders WHERE user_id = ?`, [userId]);
    const receivedShares = await db.all('SELECT * FROM mount_shares WHERE shared_user_id = ?', [userId]);
    const ownedShares = await db.all('SELECT * FROM mount_shares WHERE owner_user_id = ?', [userId]);
    const sharedFolderIds = await collectFolderSubtreeIds(db, userId, receivedShares.map(row => row.shared_folder_id));
    // 每位接收者的挂载目录只是同一远端内容的镜像记录，删账号时不能把共享源上的文件删掉。
    const ownedFiles = files.filter(file => !sharedFolderIds.has(String(file.folder_id)));
    const ownedFolders = folders.filter(folder => !sharedFolderIds.has(String(folder.id)));
    const { getVersionsForFiles, deleteVersionsForUser } = await import('./versions.js');
    // 历史版本可能存放在 WebDAV 挂载源本身；接收者账号清理时不能删除共享内容的远端版本对象。
    const versions = ownedFiles.length > 0
        ? await getVersionsForFiles(db, ownedFiles.map(f => f.message_id), userId)
        : [];

    // 删除账号时同步撤销其收到或发出的挂载共享，并清除其他接收者的镜像行；
    // 该步骤只删数据库元数据，不会触碰接收者共享源上的版本对象。
    for (const share of [...receivedShares, ...ownedShares]) {
        await removeMountShareAlias(db, share);
    }

    try {
        await removeStoredObjects(storage, ownedFiles, ownedFolders, userId, resolveStorage);
        await removeStoredObjects(storage, versions, [], userId, resolveStorage);
    } catch (e) {
        // 存储清理失败不阻断数据库清理，但记录日志
        console.error('删除用户时清理存储失败:', e);
    }

    await deleteVersionsForUser(db, userId);
    await db.run(`DELETE FROM mount_shares WHERE shared_user_id = ? OR owner_user_id = ?`, [userId, userId]);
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
    // 被共享的挂载内容计入源级配额，不重复占用每个接收者的个人配额。
    const usage = await db.get(`
        WITH RECURSIVE shared_folders(id) AS (
            SELECT shared_folder_id FROM mount_shares WHERE shared_user_id = ?
            UNION
            SELECT f.id FROM folders f JOIN shared_folders sf ON f.parent_id = sf.id WHERE f.user_id = ?
        )
        SELECT SUM(fi.size) AS total_size
        FROM files fi
        WHERE fi.user_id = ? AND fi.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM shared_folders sf WHERE sf.id = fi.folder_id)
    `, [userId, userId, userId]);
    
    let maxStorage = 1073741824; 
    if (user && user.max_storage_bytes !== null && user.max_storage_bytes !== undefined) {
        maxStorage = user.max_storage_bytes;
    }

    return {
        max: maxStorage,
        used: usage && usage.total_size ? usage.total_size : 0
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
    const sql = `SELECT id, username, is_admin, max_storage_bytes FROM users ORDER BY is_admin DESC, username ASC`;
    const users = await db.all(sql);
    if (users.length === 0) return [];
    const userIds = users.map(u => u.id);
    const usageMap = new Map();
    // 用户很多时同样要分块，避免超过 D1 的绑定参数上限
    for (const chunk of chunkArray(userIds)) {
        const placeholders = chunk.map(() => '?').join(',');
        const usageSql = `
            WITH RECURSIVE shared_folders(user_id, id) AS (
                SELECT shared_user_id, shared_folder_id FROM mount_shares
                UNION
                SELECT f.user_id, f.id FROM folders f
                JOIN shared_folders sf ON f.parent_id = sf.id AND f.user_id = sf.user_id
            )
            SELECT fi.user_id, SUM(fi.size) AS total_size
            FROM files fi
            WHERE fi.user_id IN (${placeholders}) AND fi.deleted_at IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM shared_folders sf WHERE sf.user_id = fi.user_id AND sf.id = fi.folder_id
              )
            GROUP BY fi.user_id`;
        const usageData = await db.all(usageSql, chunk);
        for (const row of usageData) usageMap.set(row.user_id, row.total_size);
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

export async function getFilesByIds(db, messageIds, userId) {
    if (!messageIds || messageIds.length === 0) return [];
    const results = [];
    for (const chunk of chunkArray(messageIds)) {
        const placeholders = chunk.map(() => '?').join(',');
        const sql = `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS} FROM files WHERE message_id IN (${placeholders}) AND user_id = ?`;
        results.push(...await db.all(sql, [...chunk, userId]));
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

export async function createFolder(db, name, parentId, userId, storageId = null) {
    // 根目录在数据库中以 "/" 作为名称，不能走 sanitizeName（会变成 "_"）
    if (name !== '/') {
        name = sanitizeName(name);
        if (!name) throw new Error('文件夹名称无效');
    }

    const sql = `INSERT INTO folders (name, parent_id, user_id, storage_id, is_deleted) VALUES (?, ?, ?, ?, 0)`;
    try {
        const result = await db.run(sql, [name, parentId, userId, storageId]);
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
                    const retryResult = await db.run(sql, [name, parentId, userId, storageId]);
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

export async function getFolder(db, folderId, userId) {
    return await db.get(
        "SELECT * FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL",
        [folderId, userId]
    );
}

export async function getFolderContents(db, folderId, userId) {
    // mount_source_id 非空表示这是一个挂载点（内容是另一个存储源上的目录映射）。
    // 被分享给当前用户的挂载别名由「共享给我」虚拟视图单独展示，避免重复出现在个人目录树。
    const sqlFolders = `SELECT id, name, parent_id, storage_id, starred, 'folder' as type, (password IS NOT NULL AND password != '') as is_locked, mount_source_id, mount_path FROM folders WHERE parent_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL AND id NOT IN (SELECT shared_folder_id FROM mount_shares WHERE shared_user_id = ?) ORDER BY name ASC`;
    const sqlFiles = `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT}, fileName as name, 'file' as type FROM files WHERE folder_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL ORDER BY fileName ASC`;
    
    const folders = await db.all(sqlFolders, [folderId, userId, userId]);
    const files = await db.all(sqlFiles, [folderId, userId]);

    return {
        folders: folders.map(f => ({ ...f, encrypted_id: encrypt ? encrypt(f.id) : f.id })), 
        files: files
    };
}

// 公开分享使用的字段白名单（绝不返回 user_id / file_id / tg_message_id 等内部字段）
export async function getPublicFolderContents(db, folderId, userId) {
    const sqlFolders = `
        SELECT id, name, 'folder' as type
        FROM folders
        WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL AND is_deleted = 0
          AND (password IS NULL OR password = '')
        ORDER BY name ASC
    `;
    const sqlFiles = `
        SELECT CAST(message_id AS TEXT) AS id,
               fileName,
               fileName AS name,
               mimetype,
               size,
               date,
               'file' as type
        FROM files
        WHERE folder_id = ? AND user_id = ? AND deleted_at IS NULL AND is_deleted = 0
        ORDER BY fileName ASC
    `;
    const [folders, files] = await Promise.all([
        db.all(sqlFolders, [folderId, userId]),
        db.all(sqlFiles, [folderId, userId])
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
    let depth = 0;

    while (currentId && depth < 100 && !visited.has(currentId)) {
        visited.add(currentId);
        depth++;

        const folder = await db.get(
            "SELECT id, name, parent_id FROM folders WHERE id = ? AND user_id = ?",
            [currentId, userId]
        );
        if (!folder) break;

        pathArr.unshift({ id: folder.id, name: folder.name, encrypted_id: encrypt ? encrypt(folder.id) : folder.id });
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
        WITH RECURSIVE anc(id, parent_id, is_locked, depth) AS (
            SELECT id, parent_id, (password IS NOT NULL AND password != '') as is_locked, 0
            FROM folders WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT f.id, f.parent_id, (f.password IS NOT NULL AND f.password != ''), anc.depth + 1
            FROM folders f JOIN anc ON f.id = anc.parent_id
            WHERE f.user_id = ? AND anc.depth < 100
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

export async function getAllFolders(db, userId) {
    const sql = "SELECT id, name, parent_id FROM folders WHERE user_id = ? AND deleted_at IS NULL ORDER BY parent_id, name ASC";
    const rows = await db.all(sql, [userId]);
    return rows.map(folder => ({ ...folder, encrypted_id: encrypt ? encrypt(folder.id) : folder.id }));
}

// =================================================================================
// 6. 搜索
// =================================================================================

export async function searchItems(db, query, userId) {
    const searchQuery = `%${query}%`;
    const baseQuery = `
        WITH RECURSIVE folder_ancestry(id, parent_id, is_locked, is_deleted, depth) AS (
            SELECT id, parent_id, (password IS NOT NULL AND password != '') as is_locked, is_deleted, 0
            FROM folders WHERE user_id = ?
            UNION ALL
            SELECT fa.id, f.parent_id, (fa.is_locked OR (f.password IS NOT NULL AND f.password != '')), (fa.is_deleted OR f.is_deleted), fa.depth + 1
            FROM folders f JOIN folder_ancestry fa ON f.id = fa.parent_id WHERE f.user_id = ? AND fa.depth < 100
        ),
        folder_status AS ( SELECT id, MAX(is_locked) as is_path_locked, MAX(is_deleted) as is_path_deleted FROM folder_ancestry GROUP BY id )
    `;
    const sqlFiles = baseQuery + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT}, f.fileName as name, 'file' as type
        FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.fileName LIKE ? AND f.user_id = ? AND fs.is_path_locked = 0
        AND fs.is_path_deleted = 0
        AND f.deleted_at IS NULL
        ORDER BY f.date DESC;
    `;
    const sqlFolders = baseQuery + `
        SELECT f.id, f.name, f.parent_id, f.starred, 'folder' as type, (f.password IS NOT NULL AND f.password != '') as is_locked
        FROM folders f JOIN folder_status fs ON f.id = fs.id
        WHERE f.name LIKE ? AND f.user_id = ? AND fs.is_path_locked = 0
        AND fs.is_path_deleted = 0
        AND f.deleted_at IS NULL
        AND f.parent_id IS NOT NULL
        ORDER BY f.name ASC;
    `;
    const folders = await db.all(sqlFolders, [userId, userId, searchQuery, userId]);
    const files = await db.all(sqlFiles, [userId, userId, searchQuery, userId]);
    return { folders: folders.map(f => ({ ...f, encrypted_id: encrypt ? encrypt(f.id) : f.id })), files };
}

// =================================================================================
// 7. 回收站与删除
// =================================================================================

// 按对象实际所在的存储后端分组后删除。
// resolveStorage(row) 可选：切换过存储后端时，旧文件/旧版本要交给原来的后端回收。
export async function removeStoredObjects(storage, rows, folders, userId, resolveStorage = null) {
    const files = rows || [];
    const dirs = folders || [];
    if (!storage || !storage.remove || (files.length === 0 && dirs.length === 0)) return;

    const groups = new Map();
    const ensureGroup = (target) => {
        if (!groups.has(target)) groups.set(target, { files: [], folders: [] });
        return groups.get(target);
    };
    const resolveTarget = (row) => {
        if (!resolveStorage) return storage;
        try { return resolveStorage(row) || storage; }
        catch (e) {
            console.warn('解析存储后端失败，改用当前后端:', e.message);
            return storage;
        }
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
        try {
            await target.remove(group.files, group.folders, userId);
        } catch (err) {
            console.error('实体删除失败:', err);
        }
    }
}

export async function unifiedDelete(db, storage, itemId, itemType, userId, explicitFileIds = null, explicitFolderIds = null, resolveStorage = null) {
    let checkIds = [];
    if (explicitFolderIds && explicitFolderIds.length > 0) {
        checkIds = explicitFolderIds;
    } else if (itemType === 'folder' && itemId) {
        checkIds = [itemId];
    }

    if (checkIds.length > 0) {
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

    if (explicitFileIds && explicitFileIds.length > 0) {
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
        if (explicitFileIds && explicitFileIds.length > 0) filesForStorage.push(...await getFilesByIds(db, explicitFileIds, userId));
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
            filesForStorage.push(...await getFilesByIds(db, [itemId], userId));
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
    async function findContentsRecursive(currentFolderId, depth = 0) {
        if (!currentFolderId || visited.has(currentFolderId) || depth > 100) return;
        visited.add(currentFolderId);

        const sqlFiles = `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS} FROM files WHERE folder_id = ? AND user_id = ?`;
        const files = await db.all(sqlFiles, [currentFolderId, userId]);
        filesToDelete.push(...files);
        const sqlFolders = `SELECT id FROM folders WHERE parent_id = ? AND user_id = ?`;
        const subFolders = await db.all(sqlFolders, [currentFolderId, userId]);
        for (const subFolder of subFolders) {
            if (visited.has(subFolder.id)) continue;
            foldersToDeleteIds.push(subFolder.id);
            await findContentsRecursive(subFolder.id, depth + 1);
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

// 删除指定用户侧的共享挂载别名及镜像元数据，不删除任何 WebDAV 对象。
// 授权撤销、主动退出和账号删除都走这条路径，避免留下一条失去授权记录的可访问挂载。
export async function removeMountShareAlias(db, share) {
    const alias = await db.get(
        'SELECT id FROM folders WHERE id = ? AND user_id = ?',
        [share.shared_folder_id, share.shared_user_id]
    );
    if (!alias) {
        await db.run('DELETE FROM mount_shares WHERE id = ?', [share.id]);
        return { success: true };
    }

    const deletion = await getFolderDeletionData(db, alias.id, share.shared_user_id);
    const fileIds = deletion.files.map(file => String(file.message_id));
    const folderIds = [...new Set(deletion.folders.map(folder => Number(folder.id)))];
    if (fileIds.length) {
        const { deleteVersionsForFiles } = await import('./versions.js');
        const { deleteSharesForItems } = await import('./shares.js');
        await deleteVersionsForFiles(db, fileIds, share.shared_user_id);
        await deleteSharesForItems(db, 'file', fileIds, share.shared_user_id);
    }
    if (folderIds.length) {
        const { deleteSharesForItems } = await import('./shares.js');
        await deleteSharesForItems(db, 'folder', folderIds, share.shared_user_id);
    }
    await executeDeletion(db, fileIds, folderIds, share.shared_user_id);
    await db.run('DELETE FROM mount_shares WHERE id = ?', [share.id]);
    return { success: true };
}

export async function softDeleteItems(db, fileIds = [], folderIds = [], userId) {
    if (folderIds && folderIds.length > 0) {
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

    if (fileIds && fileIds.length > 0) {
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
async function mergeFolders(db, sourceId, targetId, userId, conflictMode, depth = 0) {
    if (depth > 100 || sourceId === targetId) return;
    // 1. 合并文件
    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, fileName FROM files WHERE folder_id = ? AND user_id = ? AND deleted_at IS NULL`, [sourceId, userId]);
    
    for (const file of files) {
        const existing = await db.get(`SELECT ${SAFE_SELECT_MESSAGE_ID} FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, file.fileName, userId]);
        
        if (existing) {
            if (conflictMode === 'overwrite') {
                const trashName = `${file.fileName}_overwritten_${Date.now()}`;
                await db.run(`UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?`, 
                    [Date.now(), trashName, existing.message_id, userId]);
                await db.run(`UPDATE files SET folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
            } else if (conflictMode === 'rename') {
                const newName = await getUniqueName(db, targetId, file.fileName, userId, 'file');
                await db.run(`UPDATE files SET fileName = ?, folder_id = ? WHERE message_id = ? AND user_id = ?`, 
                    [newName, targetId, file.message_id, userId]);
            }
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

    // 2. 合并子文件夹
    const folders = await db.all(`SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL`, [sourceId, userId]);
    
    for (const folder of folders) {
        const existing = await db.get(`SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, folder.name, userId]);
        
        if (existing) {
            if (conflictMode === 'overwrite') {
                await mergeFolders(db, folder.id, existing.id, userId, conflictMode, depth + 1);

                const remainingFiles = await db.get(`SELECT 1 FROM files WHERE folder_id = ? AND deleted_at IS NULL LIMIT 1`, [folder.id]);
                const remainingFolders = await db.get(`SELECT 1 FROM folders WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1`, [folder.id]);
                
                if (!remainingFiles && !remainingFolders) {
                    await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [folder.id, userId]);
                }
            } else if (conflictMode === 'rename') {
                const newName = await getUniqueName(db, targetId, folder.name, userId, 'folder');
                await db.run(`UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?`, [newName, targetId, folder.id, userId]);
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
    for (const rawId of folderIds) {
        const fid = parseInt(rawId, 10);
        if (!Number.isInteger(fid)) continue;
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

    const target = await db.get(
        "SELECT id FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL",
        [targetId, userId]
    );
    if (!target) throw new Error('目标文件夹不存在');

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
        if (await isFolderPathLocked(db, file.folder_id, userId)) {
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
    for (const folderId of folderIds) {
        const fid = parseInt(folderId, 10);
        if (!Number.isInteger(fid)) throw new Error('无效的文件夹');
        if (fid === targetId) continue;

        const folder = await db.get(
            "SELECT name, id, password FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0",
            [fid, userId]
        );
        if (!folder) throw new Error('文件夹不存在或无权访问');

        const sourceAncestor = await findLockedAncestor(db, fid, userId);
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
                await mergeFolders(db, folderId, existingFolder.id, userId, conflictMode);
                
                const remainingFiles = await db.get(`SELECT 1 FROM files WHERE folder_id = ? AND deleted_at IS NULL LIMIT 1`, [folderId]);
                const remainingFolders = await db.get(`SELECT 1 FROM folders WHERE parent_id = ? AND deleted_at IS NULL LIMIT 1`, [folderId]);
                if (!remainingFiles && !remainingFolders) {
                    await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [folderId, userId]);
                }
            } else if (conflictMode === 'skip') {
                continue; 
            } else {
                const finalName = await getUniqueName(db, targetId, folder.name, userId, 'folder');
                await db.run("UPDATE folders SET parent_id = ?, name = ? WHERE id = ? AND user_id = ?", [targetId, finalName, folderId, userId]);
            }
        } else {
             try {
                await db.run("UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?", [targetId, folderId, userId]);
            } catch (err) {
                if (err.message && err.message.includes('UNIQUE')) {
                    const resolved = await handleTrashConflict(db, 'folders', 'name', 'parent_id', folder.name, targetId, userId);
                    if (resolved) await db.run("UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?", [targetId, folderId, userId]);
                    else throw err;
                } else throw err;
            }
        }
    }
    return { success: true };
}

// 递归还原并合并 (Restore & Merge Helper)
async function restoreAndMergeFolder(db, sourceId, targetId, userId, conflictMode, depth = 0) {
    if (depth > 100 || sourceId === targetId) return;
    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, fileName FROM files WHERE folder_id = ? AND user_id = ?`, [sourceId, userId]); 
    
    for (const file of files) {
        const existing = await db.get(`SELECT ${SAFE_SELECT_MESSAGE_ID} FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, file.fileName, userId]);
        
        if (existing) {
             if (conflictMode === 'overwrite') {
                const trashName = `${file.fileName}_overwritten_${Date.now()}`;
                await db.run(`UPDATE files SET is_deleted = 1, deleted_at = ?, fileName = ? WHERE message_id = ? AND user_id = ?`, 
                    [Date.now(), trashName, existing.message_id, userId]);
                await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL, folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
             } else if (conflictMode === 'rename') {
                const newName = await getUniqueName(db, targetId, file.fileName, userId, 'file');
                await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL, fileName = ?, folder_id = ? WHERE message_id = ? AND user_id = ?`, 
                    [newName, targetId, file.message_id, userId]);
             }
        } else {
             await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL, folder_id = ? WHERE message_id = ? AND user_id = ?`, [targetId, file.message_id, userId]);
        }
    }

    const folders = await db.all(`SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ?`, [sourceId, userId]);
    
    for (const folder of folders) {
        const existing = await db.get(`SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL`, [targetId, folder.name, userId]);
        
        if (existing) {
             if (conflictMode === 'overwrite') {
                 await restoreAndMergeFolder(db, folder.id, existing.id, userId, conflictMode, depth + 1);
                 await db.run(`DELETE FROM folders WHERE id = ? AND user_id = ?`, [folder.id, userId]);
             } else if (conflictMode === 'rename') {
                 const newName = await getUniqueName(db, targetId, folder.name, userId, 'folder');
                 await db.run(`UPDATE folders SET is_deleted = 0, deleted_at = NULL, name = ?, parent_id = ? WHERE id = ? AND user_id = ?`, 
                     [newName, targetId, folder.id, userId]);
                 await cascadeRestore(db, folder.id, userId);
             }
        } else {
             await db.run(`UPDATE folders SET is_deleted = 0, deleted_at = NULL, parent_id = ? WHERE id = ? AND user_id = ?`, [targetId, folder.id, userId]);
             await cascadeRestore(db, folder.id, userId);
        }
    }
}

async function cascadeRestore(db, folderId, userId, depth = 0) {
    if (depth > 100) return;
    await db.run(`UPDATE files SET is_deleted = 0, deleted_at = NULL WHERE folder_id = ? AND user_id = ?`, [folderId, userId]);
    const subs = await db.all(`SELECT id FROM folders WHERE parent_id = ? AND user_id = ?`, [folderId, userId]);
    for (const sub of subs) {
        if (sub.id === folderId) continue;
        await db.run(`UPDATE folders SET is_deleted = 0, deleted_at = NULL WHERE id = ? AND user_id = ?`, [sub.id, userId]);
        await cascadeRestore(db, sub.id, userId, depth + 1);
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
                await restoreAndMergeFolder(db, id, existingFolder.id, userId, conflictMode);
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

export async function getTrashContents(db, userId) {
    const sqlFolders = `
        SELECT f.id, f.name, f.deleted_at, 'folder' as type 
        FROM folders f
        LEFT JOIN folders p ON f.parent_id = p.id
        WHERE f.user_id = ? 
          AND f.is_deleted = 1
          AND (f.parent_id IS NULL OR p.is_deleted = 0 OR p.is_deleted IS NULL)
        ORDER BY f.deleted_at DESC
    `;
    const sqlFiles = `
        SELECT CAST(f.message_id AS TEXT) AS message_id, CAST(f.message_id AS TEXT) AS id, 
               f.fileName as name, f.size, f.deleted_at, 'file' as type 
        FROM files f
        LEFT JOIN folders p ON f.folder_id = p.id
        WHERE f.user_id = ? 
          AND f.is_deleted = 1
          AND (p.is_deleted = 0 OR p.is_deleted IS NULL)
        ORDER BY f.deleted_at DESC
    `;
    const folders = await db.all(sqlFolders, [userId]);
    const files = await db.all(sqlFiles, [userId]);
    
    return { 
        folders: folders.map(f => ({ ...f, encrypted_id: encrypt ? encrypt(f.id) : f.id })), 
        files 
    };
}

export async function emptyTrash(db, storage, userId, resolveStorage = null) {
    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, file_id FROM files WHERE is_deleted = 1 AND user_id = ?`, [userId]);
    const folders = await db.all(`SELECT id FROM folders WHERE is_deleted = 1 AND user_id = ?`, [userId]);
    const fileIds = files.map(f => f.message_id);
    const folderIds = folders.map(f => f.id);
    if (fileIds.length === 0 && folderIds.length === 0) return { success: true };
    await unifiedDelete(db, storage, null, null, userId, fileIds, folderIds, resolveStorage);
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
        `SELECT t.id, t.user_id, t.expires_at, t.created_at, t.user_agent, t.ip, u.username, u.is_admin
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

export async function scanStorageAndImport(db, storage, userId, storageType, log) {
    await log(`正在连接 ${storageType} 存储...`);
    try {
        const prefix = `${userId}/`; 
        const remoteFiles = await storage.list(prefix);
        await log(`远程存储中发现 ${remoteFiles.length} 个文件。开始比对数据库...`);
        const rootFolder = await getRootFolder(db, userId);
        if (!rootFolder) throw new Error(`用户根目录不存在，请先登录该用户以初始化目录结构。`);
        let importCount = 0;
        let skipCount = 0;
        for (const remote of remoteFiles) {
            const existing = await db.get("SELECT 1 FROM files WHERE file_id = ? AND user_id = ?", [remote.fileId, userId]);
            if (existing) { skipCount++; continue; }
            const fileName = String(remote.fileId || '').split('/').pop();
            if (!fileName || fileName.startsWith('.')) continue;
            const uniqueName = await getUniqueName(db, rootFolder.id, fileName, userId, 'file');
            const messageId = crypto.randomUUID();
            await addFile(db, {
                message_id: messageId, fileName: uniqueName, mimetype: 'application/octet-stream', 
                file_id: remote.fileId, thumb_file_id: null, tg_message_id: remote.tgMessageId ?? null,
                date: remote.updatedAt || Date.now(), size: remote.size
            }, rootFolder.id, userId, storageType); 
            await log(`[导入] ${uniqueName} (${formatSize(remote.size)})`);
            importCount++;
        }
        await log(`扫描完成！新增: ${importCount}, 跳过: ${skipCount}`);
    } catch (e) { await log(`扫描失败: ${e.message}`); throw e; }
}

export async function getShareFolderAllFiles(db, folderId, userId) {
    const filesList = [];
    const visited = new Set();
    const usedPaths = new Set();
    async function recurse(currentId, currentPath, depth = 0) {
        if (!currentId || visited.has(currentId) || depth > 100) return;
        visited.add(currentId);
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
            await recurse(f.id, nextPath, depth + 1);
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

    const files = await db.all(`SELECT ${SAFE_SELECT_MESSAGE_ID}, user_id FROM files WHERE is_deleted = 1 AND deleted_at < ?`, [cutoff]);
    const folders = await db.all(`SELECT id, user_id FROM folders WHERE is_deleted = 1 AND deleted_at < ?`, [cutoff]);

    if (files.length === 0 && folders.length === 0) return;

    const operations = new Map();

    for (const f of files) {
        if (!operations.has(f.user_id)) operations.set(f.user_id, { files: [], folders: [] });
        operations.get(f.user_id).files.push(f.message_id);
    }

    for (const f of folders) {
        if (!operations.has(f.user_id)) operations.set(f.user_id, { files: [], folders: [] });
        operations.get(f.user_id).folders.push(f.id);
    }

    for (const [userId, ops] of operations) {
        try {
            // 若子树中存在加密目录，跳过该用户的本次清理（不能以“自动清理”为名绕过密码）
            const lockedName = await findLockedDescendantName(db, ops.folders, userId);
            if (lockedName) {
                console.warn(`[AutoCleanup] User ${userId}: skipped, locked folder "${lockedName}" is in trash.`);
                continue;
            }
            await unifiedDelete(db, storage, null, null, userId, ops.files, ops.folders, resolveStorage);
            console.log(`[AutoCleanup] User ${userId}: Cleaned ${ops.files.length} files, ${ops.folders.length} folders.`);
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

// 计算“每个目录的整条路径是否被加密 / 是否已删除”的公共 CTE。
// 占位符顺序：两个 userId（递归起点与递归步），外层查询再自行绑定 userId。
const VISIBLE_FOLDER_CTE = `
    WITH RECURSIVE folder_ancestry(id, parent_id, is_locked, is_deleted, depth) AS (
        SELECT id, parent_id, (password IS NOT NULL AND password != ''), is_deleted, 0
        FROM folders WHERE user_id = ?
        UNION ALL
        SELECT fa.id, f.parent_id, (fa.is_locked OR (f.password IS NOT NULL AND f.password != '')), (fa.is_deleted OR f.is_deleted), fa.depth + 1
        FROM folders f JOIN folder_ancestry fa ON f.id = fa.parent_id WHERE f.user_id = ? AND fa.depth < 100
    ),
    folder_status AS ( SELECT id, MAX(is_locked) as is_path_locked, MAX(is_deleted) as is_path_deleted FROM folder_ancestry GROUP BY id )
`;

// 收藏 / 最近访问 / 标签视图：与搜索一致，只返回未删除且不在加密路径下的项目
async function queryVisibleItems(db, userId, { fileWhere = '1=1', folderWhere = '1=1', fileParams = [], folderParams = [], fileOrder, folderOrder, limit = 200 }) {
    const baseQuery = VISIBLE_FOLDER_CTE;
    const safeLimit = Math.max(1, Math.min(Number(limit) || 200, 500));

    const files = await db.all(baseQuery + `
        SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}, ${SAFE_SELECT_ID_AS_TEXT}, f.fileName as name, 'file' as type
        FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND fs.is_path_locked = 0 AND fs.is_path_deleted = 0 AND (${fileWhere})
        ORDER BY ${fileOrder} LIMIT ?`,
        [userId, userId, userId, ...fileParams, safeLimit]
    );
    const folders = await db.all(baseQuery + `
        SELECT f.id, f.name, f.parent_id, f.starred, 'folder' as type, (f.password IS NOT NULL AND f.password != '') as is_locked
        FROM folders f JOIN folder_status fs ON f.id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND fs.is_path_locked = 0 AND fs.is_path_deleted = 0 AND (${folderWhere})
        ORDER BY ${folderOrder} LIMIT ?`,
        [userId, userId, userId, ...folderParams, safeLimit]
    );
    return { folders: folders.map(f => ({ ...f, encrypted_id: encrypt ? encrypt(f.id) : f.id })), files };
}

export async function getStarredItems(db, userId) {
    return await queryVisibleItems(db, userId, {
        fileWhere: 'f.starred = 1',
        folderWhere: 'f.starred = 1',
        fileOrder: 'f.fileName ASC',
        folderOrder: 'f.name ASC'
    });
}

export async function getRecentItems(db, userId, limit = 50) {
    return await queryVisibleItems(db, userId, {
        fileWhere: 'f.last_opened_at IS NOT NULL',
        folderWhere: '0',
        fileOrder: 'f.last_opened_at DESC',
        folderOrder: 'f.name ASC',
        limit
    });
}

export async function getItemsByTag(db, userId, tag) {
    const normalized = normalizeTags([tag])[0];
    if (!normalized) return { folders: [], files: [] };
    return await queryVisibleItems(db, userId, {
        fileWhere: `f.tags IS NOT NULL AND (',' || f.tags || ',') LIKE ?`,
        fileParams: [`%,${normalized},%`],
        folderWhere: '0',
        fileOrder: 'f.fileName ASC',
        folderOrder: 'f.name ASC'
    });
}

export async function listTags(db, userId) {
    // 与文件列表一致：加密目录内的文件不参与统计，避免通过标签名泄露目录内容
    const rows = await db.all(
        VISIBLE_FOLDER_CTE + `
        SELECT f.tags FROM files f JOIN folder_status fs ON f.folder_id = fs.id
        WHERE f.user_id = ? AND f.is_deleted = 0 AND f.deleted_at IS NULL
          AND fs.is_path_locked = 0 AND fs.is_path_deleted = 0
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
export async function reconcileStorage(db, storage, userId, storageType, { limit = 2000, concurrency = 10 } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 2000, 20000));

    // 该后端负责的文件（空值 / imported 视为当前后端）
    const files = await db.all(
        `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS} FROM files
         WHERE user_id = ? AND file_id IS NOT NULL AND file_id != ''
           AND (storage_type IS NULL OR storage_type = '' OR storage_type = 'imported' OR storage_type = ?)
         ORDER BY id DESC LIMIT ?`,
        [userId, storageType, safeLimit]
    );

    const missing = [];
    for (let i = 0; i < files.length; i += concurrency) {
        const batch = files.slice(i, i + concurrency);
        const results = await Promise.all(batch.map(async (file) => {
            try {
                const info = await storage.head(file.file_id);
                return info ? null : file;
            } catch (e) {
                // 网络/权限错误不能当作“对象丢失”，否则会误报
                return { ...file, error: e.message };
            }
        }));
        for (const row of results) if (row) missing.push(row);
    }

    // 对象存在但没有任何数据库行引用
    let orphans = [];
    let orphanScan = 'ok';
    try {
        const remote = await storage.list(`${userId}/`);
        const referenced = new Set(files.map(f => f.file_id));
        // 缩略图是独立对象，同样被数据库引用，不能算孤儿
        for (const f of files) if (f.thumb_file_id) referenced.add(f.thumb_file_id);
        const versions = await db.all(`SELECT file_id, thumb_file_id FROM file_versions WHERE user_id = ?`, [userId]);
        for (const v of versions) {
            referenced.add(v.file_id);
            if (v.thumb_file_id) referenced.add(v.thumb_file_id);
        }

        // 回收站中的文件仍然引用对象，不能算孤儿
        const trashed = await db.all(
            `SELECT file_id, thumb_file_id FROM files WHERE user_id = ? AND file_id IS NOT NULL AND file_id != ''`,
            [userId]
        );
        for (const t of trashed) {
            referenced.add(t.file_id);
            if (t.thumb_file_id) referenced.add(t.thumb_file_id);
        }

        orphans = remote
            .filter(item => item.fileId && !referenced.has(item.fileId))
            .map(item => ({ fileId: item.fileId, size: item.size || 0, updatedAt: item.updatedAt || null }))
            .slice(0, safeLimit);
    } catch (e) {
        orphanScan = e.message || 'list failed';
    }

    return {
        storageType,
        checked: files.length,
        truncated: files.length >= safeLimit,
        missing: missing.map(f => ({
            messageId: f.message_id, fileName: f.fileName, fileId: f.file_id, size: f.size, error: f.error || null
        })),
        orphans,
        orphanScan
    };
}

export async function removeOrphanObjects(storage, orphans, userId) {
    const rows = (orphans || []).map(o => ({ file_id: o.fileId, tg_message_id: null }));
    if (rows.length === 0) return 0;
    await storage.remove(rows, [], userId);
    return rows.length;
}
