// 文件版本历史
// 在线编辑保存、覆盖上传时，旧对象不再直接回收，而是归档为版本；超过上限才回收。

import { SQL_CHUNK_SIZE } from './data.js';

export const MAX_VERSIONS_PER_FILE = 10;

const VERSION_COLUMNS = `id, message_id, file_id, tg_message_id, thumb_file_id, storage_type, storage_id, size, created_at`;

// 分块大小必须留在 D1 的绑定参数上限（100）以内
function chunk(items, size = SQL_CHUNK_SIZE) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

export async function addVersion(db, { messageId, userId, fileId, tgMessageId = null, thumbFileId = null, storageType = null, storageId = null, size = 0 }) {
    const result = await db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, tg_message_id, thumb_file_id, storage_type, storage_id, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [messageId, userId, fileId, tgMessageId, thumbFileId, storageType, storageId, size, Date.now()]
    );
    return { id: result?.meta?.last_row_id || 0 };
}

export async function listVersions(db, messageId, userId) {
    return await db.all(
        `SELECT ${VERSION_COLUMNS} FROM file_versions
         WHERE message_id = ? AND user_id = ?
         ORDER BY created_at DESC, id DESC`,
        [messageId, userId]
    );
}

export async function getVersion(db, versionId, messageId, userId) {
    return await db.get(
        `SELECT ${VERSION_COLUMNS} FROM file_versions
         WHERE id = ? AND message_id = ? AND user_id = ?`,
        [versionId, messageId, userId]
    );
}

export async function deleteVersion(db, versionId, userId) {
    const result = await db.run(`DELETE FROM file_versions WHERE id = ? AND user_id = ?`, [versionId, userId]);
    return (result?.meta?.changes || 0) > 0;
}

export async function clearVersionTelegramMessageId(db, versionId, userId) {
    const result = await db.run(
        `UPDATE file_versions SET tg_message_id = NULL WHERE id = ? AND user_id = ?`,
        [versionId, userId]
    );
    return (result?.meta?.changes || 0) > 0;
}

// 取出某个文件全部版本（用于清空历史、永久删除文件时回收对象）
export async function getVersionsForFile(db, messageId, userId) {
    return await db.all(
        `SELECT ${VERSION_COLUMNS} FROM file_versions WHERE message_id = ? AND user_id = ?`,
        [messageId, userId]
    );
}

export async function getVersionsForFiles(db, messageIds, userId) {
    const rows = [];
    for (const ids of chunk(messageIds.map(String))) {
        const placeholders = ids.map(() => '?').join(',');
        rows.push(...await db.all(
            `SELECT ${VERSION_COLUMNS} FROM file_versions
             WHERE message_id IN (${placeholders}) AND user_id = ?`,
            [...ids, userId]
        ));
    }
    return rows;
}

export async function deleteVersionsForFiles(db, messageIds, userId) {
    for (const ids of chunk(messageIds.map(String))) {
        const placeholders = ids.map(() => '?').join(',');
        await db.run(`DELETE FROM file_versions WHERE message_id IN (${placeholders}) AND user_id = ?`, [...ids, userId]);
    }
}

export async function deleteVersionsForUser(db, userId) {
    await db.run(`DELETE FROM file_versions WHERE user_id = ?`, [userId]);
}

// 只保留最近 keep 个版本，返回被淘汰的版本行（调用方负责回收其存储对象）
export async function pruneVersions(db, messageId, userId, keep = MAX_VERSIONS_PER_FILE) {
    const stale = await db.all(
        `SELECT ${VERSION_COLUMNS} FROM file_versions
         WHERE message_id = ? AND user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT -1 OFFSET ?`,
        [messageId, userId, keep]
    );
    if (stale.length === 0) return [];

    for (const ids of chunk(stale.map(v => v.id))) {
        const placeholders = ids.map(() => '?').join(',');
        await db.run(`DELETE FROM file_versions WHERE id IN (${placeholders}) AND user_id = ?`, [...ids, userId]);
    }
    return stale;
}
