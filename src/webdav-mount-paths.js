import * as data from './data.js';
import { lookupFolderStorageId } from './storage/index.js';
import { normalizeMountPath, toSafeStorageKey } from './storage/keys.js';

export function joinMountedPath(parentPath, name) {
    const parent = normalizeMountPath(parentPath || '/');
    if (parent === null) throw new Error('WebDAV 挂载路径不合法');
    const segment = String(name || '').replace(/^\/+|\/+$/g, '');
    const joined = normalizeMountPath(`${parent === '/' ? '' : parent}/${segment}`);
    if (joined === null) throw new Error('WebDAV 目标路径不合法');
    return joined;
}

export function mountPathHasChild(parentPath, childPath) {
    const parent = normalizeMountPath(parentPath || '/');
    const child = normalizeMountPath(childPath || '/');
    if (parent === null || child === null || parent === child) return false;
    const parentKey = toSafeStorageKey(parent);
    const childKey = toSafeStorageKey(child);
    if (parentKey === null || childKey === null) return false;
    if (!parentKey) return !childKey.includes('/');
    if (!childKey.startsWith(`${parentKey}/`)) return false;
    return !childKey.slice(parentKey.length + 1).includes('/');
}

export function isReservedWebDAVPath(path) {
    const safe = toSafeStorageKey(path);
    if (safe === null) return false;
    const key = safe.toLowerCase();
    return ['.webdisk-versions', '.webdisk-trash', '.webdisk-save-probes']
        .some(root => key === root || key.startsWith(`${root}/`));
}

export function parentMountedPath(path) {
    const normalized = normalizeMountPath(path || '/');
    if (normalized === null || normalized === '/') return normalized;
    const slash = normalized.lastIndexOf('/');
    return slash <= 0 ? '/' : normalized.slice(0, slash);
}

// WebDAV MOVE 一个目录后，所有用户指向同一物理路径的镜像都要同步改写。
export async function rewriteMountedPrefix(db, sourceId, oldPath, newPath, config = {}) {
    const oldNormalized = normalizeMountPath(oldPath || '/');
    const newNormalized = normalizeMountPath(newPath || '/');
    if (oldNormalized === null || newNormalized === null) throw new Error('WebDAV 移动路径不合法');
    if (oldNormalized === newNormalized) return;

    const folders = await db.all(
        `SELECT id, user_id, mount_path FROM folders
         WHERE storage_id = ? AND mount_source_id IS NULL AND mount_path IS NOT NULL`,
        [sourceId]
    );
    for (const folder of folders) {
        const path = normalizeMountPath(folder.mount_path);
        if (path === null || (path !== oldNormalized && !path.startsWith(`${oldNormalized}/`))) continue;
        const nextPath = `${newNormalized}${path.slice(oldNormalized.length)}`;
        await db.run('UPDATE folders SET mount_path = ? WHERE id = ? AND user_id = ?', [nextPath, folder.id, folder.user_id]);
    }

    const oldKey = toSafeStorageKey(oldNormalized);
    const newKey = toSafeStorageKey(newNormalized);
    if (!oldKey) return; // 不允许用此 helper 重写 WebDAV 源根
    const files = await db.all(
        `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, file_id, user_id, folder_id, storage_id, storage_type FROM files
         WHERE storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav')`,
        [sourceId]
    );
    for (const file of files) {
        const sameSource = String(file.storage_id || '') === String(sourceId)
            || (!file.storage_id && file.storage_type === 'webdav'
                && String(await lookupFolderStorageId(db, file.folder_id, config) || '') === String(sourceId));
        if (!sameSource) continue;
        const key = toSafeStorageKey(file.file_id || '');
        if (!key || (key !== oldKey && !key.startsWith(`${oldKey}/`))) continue;
        const nextKey = `${newKey}${key.slice(oldKey.length)}`;
        await db.run(
            'UPDATE files SET file_id = ?, storage_type = \'webdav\', storage_id = ? WHERE message_id = ? AND user_id = ?',
            [nextKey, sourceId, file.message_id, file.user_id]
        );
    }
}

export async function rewriteMountedFileKey(db, sourceId, oldKey, newKey, config = {}) {
    const oldSafeKey = toSafeStorageKey(oldKey || '');
    const newSafeKey = toSafeStorageKey(newKey || '');
    if (!oldSafeKey || !newSafeKey || oldSafeKey === newSafeKey) return;
    const rows = await db.all(
        `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, user_id, folder_id, storage_id, storage_type
         FROM files WHERE file_id = ?
           AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))`,
        [oldSafeKey, sourceId]
    );
    for (const row of rows) {
        const sameSource = String(row.storage_id || '') === String(sourceId)
            || (!row.storage_id && row.storage_type === 'webdav'
                && String(await lookupFolderStorageId(db, row.folder_id, config) || '') === String(sourceId));
        if (!sameSource) continue;
        await db.run(
            'UPDATE files SET file_id = ?, storage_type = \'webdav\', storage_id = ? WHERE message_id = ? AND user_id = ?',
            [newSafeKey, sourceId, row.message_id, row.user_id]
        );
    }
}

export async function resolveMountedFolderPath(db, folderId, userId, { includeDeleted = false } = {}) {
    let currentId = folderId;
    const suffix = [];
    const visited = new Set();
    while (currentId != null) {
        if (visited.has(String(currentId))) return null;
        visited.add(String(currentId));
        const row = await db.get(
            `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path FROM folders
             WHERE id = ? AND user_id = ? ${includeDeleted ? '' : 'AND is_deleted = 0 AND deleted_at IS NULL'}`,
            [currentId, userId]
        );
        if (!row) return null;

        if (row.mount_source_id) {
            let path = normalizeMountPath(row.mount_path || '/');
            if (path === null) throw new Error('WebDAV 挂载路径包含不安全的路径段');
            for (const part of suffix) path = joinMountedPath(path, part);
            return { sourceId: row.mount_source_id, path, mountRootId: row.id, isMountRoot: suffix.length === 0 };
        }
        if (row.storage_id && row.mount_path) {
            let path = normalizeMountPath(row.mount_path);
            if (path === null) throw new Error('WebDAV 目录路径包含不安全的路径段');
            for (const part of suffix) path = joinMountedPath(path, part);

            // 同步出来的子目录已保存绝对 mount_path，但别名身份仍由最近的挂载根决定。
            let mountRootId = null;
            let ancestorId = row.parent_id;
            const ancestorVisited = new Set();
            while (ancestorId != null) {
                if (ancestorVisited.has(String(ancestorId))) break;
                ancestorVisited.add(String(ancestorId));
                const ancestor = await db.get(
                    'SELECT id, parent_id, mount_source_id FROM folders WHERE id = ? AND user_id = ?',
                    [ancestorId, userId]
                );
                if (!ancestor) break;
                if (ancestor.mount_source_id) {
                    if (String(ancestor.mount_source_id) === String(row.storage_id)) mountRootId = ancestor.id;
                    break;
                }
                ancestorId = ancestor.parent_id;
            }
            return { sourceId: row.storage_id, path, mountRootId, isMountRoot: false };
        }
        suffix.unshift(row.name);
        currentId = row.parent_id;
    }
    return null;
}
