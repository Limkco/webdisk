// 分享链接（每个文件最多一条；文件夹可多条；支持独立密码/过期时间/下载次数上限与统计）
// 旧实现把 share_token 直接写在 files/folders 行上，一个项目只能有一条链接，
// 且无法统计访问与下载。这里改为独立的 shares 表。

import bcrypt from './bcrypt-random.js';
import { ALL_FILE_COLUMNS, SAFE_SELECT_MESSAGE_ID, SQL_CHUNK_SIZE } from './data.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;

function randomToken() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

// 分块大小必须留在 D1 的绑定参数上限（100）以内
function chunk(items, size = SQL_CHUNK_SIZE) {
    const out = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

// 把 expiresIn / customExpiresAt 解析为过期时间戳；0 表示永久有效
export function resolveExpiry(expiresIn, customExpiresAt, now = Date.now()) {
    if (expiresIn === '0' || expiresIn === 0 || expiresIn === 'never') return null;

    if (expiresIn === 'custom') {
        const parsed = Number(customExpiresAt);
        if (!Number.isFinite(parsed) || parsed <= now) throw new Error('自定义过期时间必须晚于当前时间');
        if (parsed > now + 365 * DAY) throw new Error('分享有效期不能超过 1 年');
        return Math.floor(parsed);
    }
    if (expiresIn === '1h') return now + HOUR;
    if (expiresIn === '24h') return now + DAY;
    if (expiresIn === '7d') return now + 7 * DAY;
    if (expiresIn === '30d') return now + 30 * DAY;
    return now + DAY;
}

export function normalizeMaxDownloads(value) {
    if (value === null || value === undefined || value === '' || value === 0 || value === '0') return null;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) throw new Error('下载次数上限必须是非负整数');
    return parsed === 0 ? null : Math.min(parsed, 1000000);
}

export async function createShare(db, { itemType, itemId, userId, password = null, expiresIn = '24h', customExpiresAt = null, maxDownloads = null }) {
    if (!['file', 'folder'].includes(itemType)) throw new Error('无效的分享类型');
    if (password && String(password).length > 128) throw new Error('分享密码过长');

    const id = itemType === 'folder' ? parseInt(itemId, 10) : String(itemId);
    if (itemType === 'folder' && !Number.isInteger(id)) throw new Error('无效的文件夹 ID');

    const exists = itemType === 'file'
        ? await db.get(`SELECT 1 FROM files WHERE message_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`, [id, userId])
        : await db.get(`SELECT 1 FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`, [id, userId]);
    if (!exists) return { success: false, message: '项目未找到或已删除' };

    const expiresAt = resolveExpiry(expiresIn, customExpiresAt);
    const limit = normalizeMaxDownloads(maxDownloads);
    const hashedPassword = password ? await bcrypt.hash(String(password), 10) : null;
    const token = randomToken();

    const inserted = await db.run(
        `INSERT INTO shares (token, item_type, item_id, user_id, password, expires_at, max_downloads, download_count, view_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
         ON CONFLICT(user_id, item_id) WHERE item_type = 'file' DO NOTHING`,
        [token, itemType, String(id), userId, hashedPassword, expiresAt, limit, Date.now()]
    );
    if (itemType === 'file' && Number(inserted?.meta?.changes) === 0) {
        return {
            success: false,
            code: 'FILE_SHARE_EXISTS',
            message: '该文件已有分享链接，请先撤销现有链接后再创建'
        };
    }
    return { success: true, token, expiresAt, maxDownloads: limit };
}

// 仅按 token 取分享记录（过期返回 null）
export async function getShare(db, token) {
    if (!token || typeof token !== 'string') return null;
    const share = await db.get(`SELECT * FROM shares WHERE token = ?`, [token]);
    if (!share) return null;
    if (share.expires_at && Date.now() > share.expires_at) return null;
    return share;
}

// 取分享指向的项目；项目已被删除时返回 null
export async function getShareItem(db, share) {
    if (!share) return null;
    if (share.item_type === 'file') {
        return await db.get(
            `SELECT ${SAFE_SELECT_MESSAGE_ID}, ${ALL_FILE_COLUMNS}
             FROM files WHERE message_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
            [share.item_id]
        );
    }
    return await db.get(
        `SELECT * FROM folders WHERE id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
        [parseInt(share.item_id, 10)]
    );
}

export async function listShares(db, userId) {
    const rows = await db.all(
        `SELECT s.token, s.item_type, s.item_id, s.expires_at, s.max_downloads, s.download_count, s.view_count, s.created_at,
                (s.password IS NOT NULL AND s.password != '') AS has_password,
                f.fileName AS file_name, fo.name AS folder_name
         FROM shares s
         LEFT JOIN files f ON s.item_type = 'file' AND f.message_id = s.item_id
         LEFT JOIN folders fo ON s.item_type = 'folder' AND fo.id = CAST(s.item_id AS INTEGER)
         WHERE s.user_id = ?
         ORDER BY s.created_at DESC`,
        [userId]
    );
    return rows.map(row => ({
        token: row.token,
        itemType: row.item_type,
        itemId: row.item_id,
        name: row.item_type === 'file' ? row.file_name : row.folder_name,
        hasPassword: !!row.has_password,
        expiresAt: row.expires_at,
        maxDownloads: row.max_downloads,
        downloadCount: row.download_count || 0,
        viewCount: row.view_count || 0,
        createdAt: row.created_at,
        expired: !!(row.expires_at && Date.now() > row.expires_at),
        // 下载次数已用完的链接仍然可以查看，但不能继续下载
        exhausted: row.max_downloads != null && (row.download_count || 0) >= row.max_downloads,
        link: `/share/view/${row.item_type}/${row.token}`
    }));
}

export async function revokeShare(db, token, userId) {
    const result = await db.run(`DELETE FROM shares WHERE token = ? AND user_id = ?`, [token, userId]);
    return (result?.meta?.changes || 0) > 0;
}

export async function revokeSharesForItem(db, itemType, itemId, userId) {
    const result = await db.run(
        `DELETE FROM shares WHERE item_type = ? AND item_id = ? AND user_id = ?`,
        [itemType, String(itemId), userId]
    );
    return result?.meta?.changes || 0;
}

export async function revokeAllShares(db, userId) {
    const result = await db.run(`DELETE FROM shares WHERE user_id = ?`, [userId]);
    return result?.meta?.changes || 0;
}

// 批量删除与某些项目相关的分享（软删除 / 永久删除 / 删除用户时调用）
export async function deleteSharesForItems(db, itemType, ids, userId = null) {
    const list = (ids || []).map(String).filter(Boolean);
    let removed = 0;
    for (const part of chunk(list)) {
        const placeholders = part.map(() => '?').join(',');
        const params = [itemType, ...part];
        let userFilter = '';
        if (userId !== null && userId !== undefined) {
            userFilter = 'AND user_id = ?';
            params.push(userId);
        }
        const result = await db.run(
            `DELETE FROM shares WHERE item_type = ? AND item_id IN (${placeholders}) ${userFilter}`,
            params
        );
        removed += result?.meta?.changes || 0;
    }
    return removed;
}

export async function incrementShareView(db, token) {
    try {
        await db.run(`UPDATE shares SET view_count = view_count + 1 WHERE token = ?`, [token]);
    } catch (e) {
        console.warn('分享访问计数失败:', e.message);
    }
}

// 原子扣减下载次数：已达到上限时返回 false（不会多扣）
export async function consumeShareDownload(db, token) {
    const result = await db.run(
        `UPDATE shares SET download_count = download_count + 1
         WHERE token = ? AND (max_downloads IS NULL OR download_count < max_downloads)`,
        [token]
    );
    return (result?.meta?.changes || 0) > 0;
}
