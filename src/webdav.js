// WebDAV 服务端：把网盘本身暴露成 WebDAV 协议，供系统文件管理器、rclone、GoodSync 等客户端挂载。
//
// 支持的方法：OPTIONS / PROPFIND(Depth 0,1) / GET / HEAD / PUT / DELETE / MKCOL / MOVE / COPY
// 认证方式：HTTP Basic（账号密码）。bcrypt 校验较慢，成功的凭据会在 KV 中缓存 10 分钟。
// 注意：WebDAV 客户端无法输入 TOTP 验证码，所以这里只校验密码，不校验两步验证（已开启 2FA 的账号仍可挂载）。
//
// 约定：
// - 加密（带密码）目录无法通过 WebDAV 解锁，访问会返回 403
// - 普通项目的 DELETE 走回收站；全局挂载内容的 DELETE 立即作用于远端共享对象
// - PUT 覆盖已有文件时直接替换并回收旧对象，不产生版本历史（避免同步盘把历史撑爆）

import * as data from './data.js';
import { isValidAdminPassword, verifyAccountPassword } from './passwords.js';
import { resolveStorageForFile, findStorage, defaultStorageId, lookupFolderStorageId, getStorageById } from './storage/index.js';
import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from './storage/keys.js';
import { sha256Hex } from './twofa.js';
import { hasUserPermission } from './permissions.js';

const DAV_PREFIX = '/dav';
const MAX_PUT_BYTES = 95 * 1024 * 1024;
const AUTH_CACHE_TTL = 600;

const xmlEscape = (value) => String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function isInternalKey(key) {
    const safe = toSafeStorageKey(key || '');
    return /^(?:\.webdisk-versions|\.webdisk-trash)(?:\/|$)/i.test(safe);
}

function encodeHref(segments, isCollection) {
    const path = segments.map(s => encodeURIComponent(s)).join('/');
    return `${DAV_PREFIX}/${path}${isCollection ? '/' : ''}`;
}

function propResponse({ href, name, isCollection, size = 0, contentType = null, lastModified, etag }) {
    const props = [
        `<D:displayname>${xmlEscape(name)}</D:displayname>`,
        `<D:getlastmodified>${new Date(lastModified).toUTCString()}</D:getlastmodified>`,
        `<D:creationdate>${new Date(lastModified).toISOString()}</D:creationdate>`,
        isCollection ? '<D:resourcetype><D:collection/></D:resourcetype>' : '<D:resourcetype/>',
        `<D:etag>${xmlEscape(etag)}</D:etag>`
    ];
    if (!isCollection) {
        props.push(`<D:getcontentlength>${Number(size) || 0}</D:getcontentlength>`);
        props.push(`<D:getcontenttype>${xmlEscape(contentType || 'application/octet-stream')}</D:getcontenttype>`);
    }
    return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function multiStatus(body) {
    return new Response(
        `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`,
        { status: 207, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'DAV': '1, 2' } }
    );
}

function davError(status, message, extraHeaders = {}) {
    return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...extraHeaders } });
}

// 路径段必须是一个普通的文件名：不允许为空、相对路径或包含分隔符 / 控制字符
function isSafeSegment(segment) {
    return typeof segment === 'string'
        && segment.length > 0
        && segment !== '.'
        && segment !== '..'
        && !/[\/\\\u0000-\u001f\u007f]/.test(segment);
}

// 解析请求路径：/dav/a/b.txt → ['a', 'b.txt']
function parseRequestSegments(url) {
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'dav') return null;
    try {
        const decoded = segments.slice(1).map(s => decodeURIComponent(s).normalize('NFC'));
        return decoded.every(isSafeSegment) ? decoded : null;
    } catch (e) {
        return null;
    }
}

function parseDestination(header) {
    if (!header) return null;
    try {
        const url = new URL(header, 'http://localhost');
        const segments = url.pathname.split('/').filter(Boolean);
        if (segments[0] !== 'dav') return null;
        const decoded = segments.slice(1).map(s => decodeURIComponent(s).normalize('NFC'));
        if (!decoded.every(isSafeSegment)) return null;
        return decoded;
    } catch (e) {
        return null;
    }
}

async function authenticate(c) {
    const header = c.req.header('authorization') || '';
    if (!header.startsWith('Basic ')) return null;

    let decoded;
    try {
        decoded = atob(header.slice(6));
    } catch (e) {
        return null;
    }
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;
    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);
    if (!username || username.length > 64) return null;

    const db = c.get('db');
    const kv = c.env.CONFIG_KV;
    const cacheKey = `dav_auth:${await sha256Hex(header)}`;

    // 缓存包含认证时的密码哈希版本；改密后必须重新验证，不能继续接受旧凭据。
    try {
        const cached = await kv.get(cacheKey);
        if (cached) {
            const [cachedId, cachedPasswordHash] = String(cached).split(':');
            const cachedUser = await data.findUserById(db, Number(cachedId));
            if (cachedUser
                && !cachedUser.is_disabled
                && cachedUser.username === username
                && cachedPasswordHash
                && cachedPasswordHash === cachedUser.password
                && (!cachedUser.is_admin || isValidAdminPassword(password))) {
                return cachedUser;
            }
        }
    } catch (e) {
        // 缓存读取失败不影响正常认证
    }

    const user = await data.findUserByName(db, username);
    if (!user
        || user.is_disabled
        || (user.is_admin && !isValidAdminPassword(password))
        || !await verifyAccountPassword(password, user.password)) return null;

    try {
        await kv.put(cacheKey, `${user.id}:${user.password}`, { expirationTtl: AUTH_CACHE_TTL });
    } catch (e) {
        // 缓存写入失败不影响本次请求
    }
    return user;
}

function joinMountedPath(parentPath, name) {
    const parent = normalizeMountPath(parentPath || '/');
    if (parent === null) throw new Error('挂载路径不合法');
    const segment = String(name || '').replace(/^\/+|\/+$/g, '');
    const joined = normalizeMountPath(`${parent === '/' ? '' : parent}/${segment}`);
    if (joined === null) throw new Error('目标挂载路径不合法');
    return joined;
}

async function resolveOwnedMountPath(db, folderId, userId, mountContext) {
    let currentId = folderId;
    const suffix = [];
    const visited = new Set();
    while (currentId != null) {
        if (visited.has(String(currentId))) return null;
        visited.add(String(currentId));
        const row = await db.get(
            'SELECT id, name, parent_id, mount_source_id, mount_path FROM folders WHERE id = ? AND user_id = ?',
            [currentId, userId]
        );
        if (!row) return null;
        if (String(row.id) === String(mountContext.aliasFolderId)) {
            if (String(row.mount_source_id || '') !== String(mountContext.sourceId || '')) return null;
            let path = normalizeMountPath(row.mount_path || mountContext.mountPath || '/');
            const ownerPath = normalizeMountPath(mountContext.mountPath || '/');
            if (path === null || ownerPath === null) throw new Error('WebDAV 挂载路径不安全');
            if (path !== ownerPath) return null;
            for (const part of suffix) path = joinMountedPath(path, part);
            return path;
        }
        if (row.mount_source_id) return null;
        suffix.unshift(row.name);
        currentId = row.parent_id;
    }
    return null;
}

async function getMountState(db, folderId, userId, config = {}, env = {}, { allowHiddenMounts = false } = {}) {
    const context = await data.getMountContext(db, folderId, userId);
    if (!context) return null;
    if (context.isHidden && !allowHiddenMounts) return { forbidden: 'hidden', context };
    const source = findStorage(config, context.sourceId);
    if (!source || source.enabled === false) return { forbidden: 'missing-source', context };
    const path = await resolveOwnedMountPath(db, folderId, userId, context);
    if (path === null) return { forbidden: 'invalid-mount-path', context };
    return {
        context,
        source,
        path,
        isMountRoot: String(folderId) === String(context.aliasFolderId),
        isWebDAV: source.type === 'webdav',
        storage: source.type === 'webdav' ? getStorageById(source.id, config, env) : null
    };
}

async function syncOwnedWebDAVFolder(db, folder, userId, config, env, allowHiddenMounts = false) {
    const mount = await getMountState(db, folder.id, userId, config, env, { allowHiddenMounts });
    if (!mount || mount.forbidden || !mount.isWebDAV) return mount;
    const listing = await mount.storage.listDirectory(mount.path);
    const now = Date.now();

    for (const remote of listing.folders || []) {
        const name = data.sanitizeName(remote.name);
        const path = normalizeMountPath(remote.path || joinMountedPath(mount.path, name || ''));
        if (!name || !path) continue;
        let local = await db.get(
            `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path, is_deleted, deleted_at
             FROM folders WHERE user_id = ? AND storage_id = ? AND mount_path = ? AND mount_source_id IS NULL
             ORDER BY id LIMIT 1`,
            [userId, mount.source.id, path]
        );
        if (local && (local.is_deleted || local.deleted_at)) continue;
        if (local?.mount_source_id) continue;
        if (local) {
            const existingMount = await data.getMountContext(db, local.id, userId);
            if (!existingMount || String(existingMount.aliasFolderId) !== String(mount.context.aliasFolderId)) local = null;
        }
        if (!local) {
            local = await db.get(
                `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path, is_deleted, deleted_at
                 FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND is_deleted = 0 AND deleted_at IS NULL
                 ORDER BY id LIMIT 1`,
                [folder.id, userId, name]
            );
            if (local && (local.mount_source_id || (local.storage_id && local.storage_id !== mount.source.id))) continue;
            if (local) {
                await db.run('UPDATE folders SET storage_id = ?, mount_path = ? WHERE id = ? AND user_id = ?',
                    [mount.source.id, path, local.id, userId]);
            } else {
                const created = await data.createFolder(db, name, folder.id, userId, mount.source.id);
                if (!created?.id) continue;
                await db.run('UPDATE folders SET mount_path = ? WHERE id = ? AND user_id = ?', [path, created.id, userId]);
                local = { id: created.id, name, parent_id: folder.id, storage_id: mount.source.id, mount_path: path };
            }
        } else if (local.name !== name || String(local.parent_id) !== String(folder.id)) {
            const conflict = await db.get(
                'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
                [folder.id, userId, name, local.id]
            );
            if (!conflict) await db.run('UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?',
                [name, folder.id, local.id, userId]);
        }
    }

    for (const remote of listing.files || []) {
        const key = toSafeStorageKey(remote.fileId || '');
        const name = data.sanitizeName(remote.name);
        if (!key || !name) continue;
        let local = await db.get(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, fileName, file_id, folder_id, storage_id, storage_type, is_deleted, deleted_at
             FROM files WHERE user_id = ? AND file_id = ?
               AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))
             ORDER BY id LIMIT 1`,
            [userId, key, mount.source.id]
        );
        if (local && (local.is_deleted || local.deleted_at)) continue;
        if (local) {
            const localMount = await data.getMountContext(db, local.folder_id, userId);
            if (!localMount || (localMount.isHidden && !allowHiddenMounts)
                || String(localMount.aliasFolderId) !== String(mount.context.aliasFolderId)) {
                local = null;
            }
        }
        const size = Number.isFinite(Number(remote.size)) ? Math.max(0, Math.floor(Number(remote.size))) : 0;
        const date = Number.isFinite(Number(remote.updatedAt)) && Number(remote.updatedAt) > 0 ? Number(remote.updatedAt) : now;
        const mimetype = remote.contentType || 'application/octet-stream';
        if (local) {
            await db.run(
                `UPDATE files SET fileName = ?, mimetype = ?, size = ?, date = ?, folder_id = ?, storage_type = 'webdav', storage_id = ?
                 WHERE message_id = ? AND user_id = ?`,
                [name, mimetype, size, date, folder.id, mount.source.id, local.message_id, userId]
            );
            continue;
        }
        const sameName = await db.get(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, file_id, storage_id, storage_type, is_deleted, deleted_at
             FROM files WHERE folder_id = ? AND user_id = ? AND fileName = ? AND is_deleted = 0 AND deleted_at IS NULL
             ORDER BY id LIMIT 1`,
            [folder.id, userId, name]
        );
        if (sameName) {
            const sameSource = sameName.storage_id === mount.source.id
                || (!sameName.storage_id && sameName.storage_type === 'webdav');
            if (!sameSource) continue;
            await db.run(
                `UPDATE files SET file_id = ?, mimetype = ?, size = ?, date = ?, storage_type = 'webdav', storage_id = ?
                 WHERE message_id = ? AND user_id = ?`,
                [key, mimetype, size, date, mount.source.id, sameName.message_id, userId]
            );
            continue;
        }
        await data.addFile(db, {
            message_id: crypto.randomUUID(), fileName: name, mimetype, file_id: key,
            size, date, thumb_file_id: null, tg_message_id: null
        }, folder.id, userId, 'webdav', mount.source.id);
    }
    return mount;
}

async function rewriteMountedFileKey(db, sourceId, oldKey, newKey, config) {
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
            `UPDATE files SET file_id = ?, storage_type = 'webdav', storage_id = ?
             WHERE message_id = ? AND user_id = ?`,
            [newSafeKey, sourceId, row.message_id, row.user_id]
        );
    }
}

async function rewriteMountedPrefix(db, sourceId, oldPath, newPath, config) {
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
    if (!oldKey) return;
    const files = await db.all(
        `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, user_id, folder_id, file_id, storage_id, storage_type
         FROM files WHERE storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav')`,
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
            `UPDATE files SET file_id = ?, storage_type = 'webdav', storage_id = ?
             WHERE message_id = ? AND user_id = ?`,
            [nextKey, sourceId, file.message_id, file.user_id]
        );
    }
}

async function purgeRemoteMirrors(c, sourceId, fileKeys = [], folderPaths = []) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const storage = c.get('storage');
    const resolveStorage = (row) => resolveStorageForFile(row, config, c.env, storage);
    return data.purgeWebDAVMirrorRecords(db, sourceId, fileKeys, folderPaths, { storage, resolveStorage });
}

/**
 * 把路径解析为具体资源。
 * 返回 { type: 'folder' | 'file' | 'missing' | 'locked' | 'foreignMount' | 'hidden', ... }
 */
async function resolvePath(c, db, userId, segments) {
    const root = await data.getRootFolder(db, userId);
    if (!root) return { type: 'error', message: '根目录不存在' };

    const config = c.get('config') || {};
    const user = c.get('davUser');
    const allowHiddenMounts = hasUserPermission(user, 'viewHidden');
    const bypassFolderPasswords = hasUserPermission(user, 'passwordBypass');
    let current = { id: root.id, name: '/', parent_id: null };
    const trail = [];

    for (let i = 0; i < segments.length; i++) {
        const name = segments[i];
        const isLast = i === segments.length - 1;
        const parentMount = await syncOwnedWebDAVFolder(db, current, userId, config, c.env, allowHiddenMounts);
        if (parentMount?.forbidden) {
            return { type: parentMount.forbidden === 'hidden' ? 'hidden' : 'foreignMount', name };
        }

        const folder = await db.get(
            `SELECT id, name, parent_id, password FROM folders
             WHERE parent_id = ? AND name = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
            [current.id, name, userId]
        );
        if (folder) {
            const mount = await getMountState(db, folder.id, userId, config, c.env, { allowHiddenMounts });
            if (mount?.forbidden) {
                return { type: mount.forbidden === 'hidden' ? 'hidden' : 'foreignMount', name: folder.name };
            }
            if (folder.password && !bypassFolderPasswords) return { type: 'locked', name: folder.name };
            current = folder;
            trail.push(name);
            continue;
        }

        if (isLast) {
            const file = await db.get(
                `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, ${data.ALL_FILE_COLUMNS} FROM files
                 WHERE folder_id = ? AND fileName = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
                [current.id, name, userId]
            );
            if (file) return { type: 'file', file, parent: current, name, trail };
            return { type: 'missing', parent: current, name, trail };
        }
        // 中间层级不存在：父集合缺失，调用方应返回 409
        return { type: 'missing', parent: current, name, trail, parentMissing: true };
    }

    const mount = await getMountState(db, current.id, userId, config, c.env, { allowHiddenMounts });
    if (mount?.forbidden) {
        return { type: mount.forbidden === 'hidden' ? 'hidden' : 'foreignMount', name: current.name };
    }
    return { type: 'folder', folder: current, name: current.name, trail };
}

async function listChildren(c, db, folderId, userId) {
    const config = c.get('config') || {};
    const allowHiddenMounts = hasUserPermission(c.get('davUser'), 'viewHidden');
    const folder = await db.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', [folderId, userId]);
    if (folder) {
        const mount = await syncOwnedWebDAVFolder(db, folder, userId, config, c.env, allowHiddenMounts);
        if (mount?.forbidden) return { folders: [], files: [] };
    }
    const children = await db.all(
        `SELECT id, name, created_at FROM folders
         WHERE parent_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL ORDER BY name ASC`,
        [folderId, userId]
    );
    const parentMount = await getMountState(db, folderId, userId, config, c.env, { allowHiddenMounts });
    const folders = [];
    for (const child of children) {
        const mount = await getMountState(db, child.id, userId, config, c.env, { allowHiddenMounts });
        if (mount?.forbidden === 'hidden') continue;
        folders.push(child);
    }
    if (parentMount?.forbidden) return { folders: [], files: [] };
    const files = await db.all(
        `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, fileName, size, mimetype, date FROM files
         WHERE folder_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL ORDER BY fileName ASC`,
        [folderId, userId]
    );
    return { folders, files };
}

function fileEtag(file) {
    return `W/"${file.message_id}-${file.date || 0}-${file.size || 0}"`;
}

function storageFor(c, row) {
    return resolveStorageForFile(row, c.get('config'), c.env, c.get('storage'));
}

async function streamFile(c, file, method) {
    if (!file.file_id) {
        const headers = new Headers({ 'Content-Type': file.mimetype || 'application/octet-stream', 'Content-Length': '0', 'ETag': fileEtag(file) });
        return new Response(null, { status: 200, headers });
    }
    const storage = storageFor(c, file);
    if (!storage) return davError(500, 'Storage Not Configured');
    const { stream, status, contentType, headers } = await storage.download(file.file_id, c.get('davUser').id, { range: c.req.header('range') });
    const h = new Headers(headers || {});
    h.set('Content-Type', file.mimetype || contentType || 'application/octet-stream');
    if (!h.has('ETag')) h.set('ETag', fileEtag(file));
    return new Response(method === 'HEAD' ? null : stream, { status: status || 200, headers: h });
}

/**
 * 创建 WebDAV 处理函数
 * @param {Object} deps - { rateLimit(key, limit, windowMs), clientIp(c) }
 */
// 源级配额（①）：只有配置了 storages 且该源设了上限时才生效。返回 null 表示通过。
async function sourceQuotaExceeded(c, db, sourceId, incomingBytes) {
    if (!sourceId || !(incomingBytes > 0)) return false;
    const config = c.get('config') || {};
    if (!Array.isArray(config.storages) || config.storages.length === 0) return false;
    const source = findStorage(config, sourceId);
    const max = Number(source?.quotaBytes) || 0;
    if (max <= 0) return false;
    const { allowed } = await data.checkSourceQuota(db, sourceId, incomingBytes, max, defaultStorageId(config));
    return !allowed;
}

export function createWebDavHandler({ rateLimit, clientIp }) {
    return async function handleWebDav(c) {
        const method = c.req.method.toUpperCase();

        if (method === 'OPTIONS') {
            // Keep OPTIONS unauthenticated for DAV-client compatibility. Actual access is guarded
            // below on every method that reads or mutates a resource.
            return new Response(null, {
                status: 200,
                headers: {
                    'DAV': '1, 2',
                    'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL, MOVE, COPY',
                    'MS-Author-Via': 'DAV'
                }
            });
        }
        if (!['GET', 'HEAD', 'PROPFIND', 'PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY'].includes(method)) {
            return davError(405, 'Method Not Allowed', { 'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL, MOVE, COPY' });
        }

        const ip = clientIp(c);
        const user = await authenticate(c);
        if (!user) {
            if (!rateLimit(`dav:${ip}`, 20, 10 * 60 * 1000)) {
                return davError(429, 'Too Many Requests');
            }
            return davError(401, 'Unauthorized', { 'WWW-Authenticate': 'Basic realm="WebDisk"' });
        }
        c.set('davUser', user);
        const allowHiddenMounts = hasUserPermission(user, 'viewHidden');

        if (['GET', 'HEAD', 'PROPFIND'].includes(method) && !hasUserPermission(user, 'storageRead')) {
            return davError(403, '当前账号没有存储源读取权限');
        }
        if (['PUT', 'DELETE', 'MKCOL', 'MOVE', 'COPY'].includes(method)
            && !hasUserPermission(user, 'storageManage')) {
            return davError(403, '当前账号没有存储源管理权限');
        }
        if (['PUT', 'MKCOL'].includes(method) && !hasUserPermission(user, 'write')) {
            return davError(403, '当前账号没有写入权限');
        }
        if (method === 'DELETE' && !hasUserPermission(user, 'delete')) {
            return davError(403, '当前账号没有删除权限');
        }
        if (method === 'MOVE' && !hasUserPermission(user, 'move') && !hasUserPermission(user, 'rename')) {
            return davError(403, '当前账号没有移动或重命名权限');
        }
        if (method === 'COPY' && !hasUserPermission(user, 'copy')) {
            return davError(403, '当前账号没有复制权限');
        }

        const db = c.get('db');
        const url = new URL(c.req.url);
        const segments = parseRequestSegments(url);
        if (!segments) {
            return davError(400, 'Bad Request');
        }

        const resolved = await resolvePath(c, db, user.id, segments);
        if (resolved.type === 'error') return davError(500, resolved.message);
        if (resolved.type === 'hidden') return davError(404, 'Not Found');
        if (resolved.type === 'foreignMount') return davError(403, '挂载目录不可用或路径无效');
        if (resolved.type === 'locked') return davError(403, `目录 "${resolved.name}" 已加密，无法通过 WebDAV 访问`);
        if (!hasUserPermission(user, 'passwordBypass')
            && ['DELETE', 'MOVE'].includes(method)
            && resolved.type === 'folder'
            && await data.findLockedDescendantName(db, [resolved.folder.id], user.id)) {
            return davError(403, '目录中包含受密码保护的内容，无法通过 WebDAV 修改');
        }

        // ---------------------------------------------------------------- PROPFIND
        if (method === 'PROPFIND') {
            if (resolved.type === 'missing') return davError(404, 'Not Found');
            const depth = (c.req.header('depth') || '1').toLowerCase();
            if (depth === 'infinity') {
                return new Response(
                    '<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>',
                    { status: 403, headers: { 'Content-Type': 'application/xml; charset=utf-8' } }
                );
            }

            const parts = [];
            if (resolved.type === 'folder') {
                parts.push(propResponse({
                    href: encodeHref(segments, true),
                    name: segments.length === 0 ? '/' : resolved.folder.name,
                    isCollection: true,
                    lastModified: resolved.folder.created_at || Date.now(),
                    etag: `W/"folder-${resolved.folder.id}"`
                }));
                if (depth !== '0') {
                    const { folders, files } = await listChildren(c, db, resolved.folder.id, user.id);
                    for (const folder of folders) {
                        parts.push(propResponse({
                            href: encodeHref([...segments, folder.name], true),
                            name: folder.name,
                            isCollection: true,
                            lastModified: folder.created_at || Date.now(),
                            etag: `W/"folder-${folder.id}"`
                        }));
                    }
                    for (const file of files) {
                        parts.push(propResponse({
                            href: encodeHref([...segments, file.fileName], false),
                            name: file.fileName,
                            isCollection: false,
                            size: file.size,
                            contentType: file.mimetype,
                            lastModified: file.date || Date.now(),
                            etag: fileEtag(file)
                        }));
                    }
                }
            } else {
                parts.push(propResponse({
                    href: encodeHref(segments, false),
                    name: resolved.file.fileName,
                    isCollection: false,
                    size: resolved.file.size,
                    contentType: resolved.file.mimetype,
                    lastModified: resolved.file.date || Date.now(),
                    etag: fileEtag(resolved.file)
                }));
            }
            return multiStatus(parts.join(''));
        }

        // ---------------------------------------------------------------- GET / HEAD
        if (method === 'GET' || method === 'HEAD') {
            if (resolved.type === 'file') {
                try {
                    return await streamFile(c, resolved.file, method);
                } catch (e) {
                    console.error('WebDAV GET failed:', e);
                    return davError(500, 'Download Failed');
                }
            }
            if (resolved.type === 'folder') {
                // 集合本身没有内容，返回简单的 HTML 目录页，方便浏览器直接访问
                const { folders, files } = await listChildren(c, db, resolved.folder.id, user.id);
                const rows = [
                    ...folders.map(f => `<li><a href="${encodeHref([...segments, f.name], true)}">${xmlEscape(f.name)}/</a></li>`),
                    ...files.map(f => `<li><a href="${encodeHref([...segments, f.fileName], false)}">${xmlEscape(f.fileName)}</a> (${f.size || 0} B)</li>`)
                ].join('');
                const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>WebDAV</title></head><body><h3>/${xmlEscape(segments.join('/'))}</h3><ul>${rows}</ul></body></html>`;
                return new Response(method === 'HEAD' ? null : html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            }
            return davError(404, 'Not Found');
        }

        // ---------------------------------------------------------------- PUT
        if (method === 'PUT') {
            const name = resolved.type === 'missing' ? resolved.name : (resolved.type === 'file' ? resolved.file.fileName : null);
            if (!name) return davError(405, 'Method Not Allowed');
            if (resolved.type === 'missing' && resolved.parentMissing) return davError(409, '父目录不存在');
            if (data.sanitizeName(name) !== name) return davError(400, '文件名包含不支持的字符');

            const parent = resolved.parent;
            if (!parent) return davError(409, 'Conflict');
            const config = c.get('config') || {};
            const mount = await getMountState(db, parent.id, user.id, config, c.env, { allowHiddenMounts });
            if (mount?.forbidden) return davError(mount.forbidden === 'hidden' ? 404 : 403, '目标挂载目录不可访问');
            if (mount && !mount.isWebDAV) return davError(403, '当前挂载源不支持通过 WebDAV 写入');
            let targetKey = null;
            if (mount) {
                try {
                    targetKey = toSafeStorageKey(joinMountedPath(mount.path, name));
                } catch (e) {
                    return davError(400, e.message || 'Invalid WebDAV Path');
                }
                if (isInternalKey(targetKey)) return davError(403, '系统保留目录不能通过 WebDAV 修改');
            }

            const body = await c.req.arrayBuffer();
            if (body.byteLength > MAX_PUT_BYTES) return davError(413, 'Payload Too Large');

            const existing = resolved.type === 'file' ? resolved.file : null;
            const delta = body.byteLength - (existing ? (Number(existing.size) || 0) : 0);
            if (!mount && delta > 0 && !(await data.checkQuota(db, user.id, delta))) {
                return davError(507, 'Insufficient Storage');
            }
            const targetSourceId = mount?.source.id || parent.mount_source_id
                || await lookupFolderStorageId(db, parent.id, config);
            if (delta > 0 && await sourceQuotaExceeded(c, db, targetSourceId, delta)) {
                return davError(507, 'Insufficient Storage');
            }

            const contentType = c.req.header('content-type') || 'application/octet-stream';
            const storage = mount?.storage || c.get('storage');
            if (!storage) return davError(500, 'Storage Not Configured');

            try {
                // 普通后端由 upload() 生成隔离 key；挂载 WebDAV 则写入该用户拥有的源路径。
                const up = mount
                    ? await storage.putObject(targetKey, new Blob([body], { type: contentType }), contentType)
                    : body.byteLength === 0
                        ? { fileId: '', thumbId: null, tgMessageId: null }
                        : await storage.upload(new Blob([body], { type: contentType }), name, contentType, user.id, parent.id);

                if (existing) {
                    const oldFileId = existing.file_id;
                    const oldTgMessageId = existing.tg_message_id;
                    const oldStorageType = existing.storage_type;
                    const oldThumbFileId = existing.thumb_file_id;
                    await data.updateFile(db, existing.message_id, {
                        file_id: up.fileId,
                        size: body.byteLength,
                        date: Date.now(),
                        mimetype: contentType,
                        thumb_file_id: up.thumbId || null,
                        tg_message_id: up.tgMessageId || null,
                        storage_type: mount ? 'webdav' : (config.storageMode || existing.storage_type || null),
                        storage_id: mount ? mount.source.id : (c.get('storageId') || existing.storage_id || null)
                    }, user.id);

                    const obsolete = [];
                    if (!mount && oldFileId && oldFileId !== up.fileId) {
                        obsolete.push({ file_id: oldFileId, tg_message_id: oldTgMessageId });
                    }
                    // 旧缩略图对象同样要回收，否则会残留在存储里
                    if (!mount && oldThumbFileId && oldThumbFileId !== up.thumbId) {
                        obsolete.push({ file_id: oldThumbFileId, tg_message_id: null });
                    }
                    if (obsolete.length > 0) {
                        const oldStorage = resolveStorageForFile({ storage_type: oldStorageType }, c.get('config'), c.env, storage);
                        c.executionCtx.waitUntil(
                            Promise.resolve(oldStorage.remove(obsolete, [], user.id))
                                .catch(err => console.warn('WebDAV 覆盖后回收旧对象失败:', err))
                        );
                    }
                    return new Response(null, { status: 204 });
                }

                await data.addFile(db, {
                    message_id: crypto.randomUUID(),
                    fileName: name,
                    mimetype: contentType,
                    size: body.byteLength,
                    file_id: up.fileId,
                    thumb_file_id: up.thumbId || null,
                    tg_message_id: up.tgMessageId || null,
                    date: Date.now()
                }, parent.id, user.id, mount ? 'webdav' : config.storageMode, mount ? mount.source.id : (c.get('storageId') || null));
                return new Response(null, { status: 201 });
            } catch (e) {
                console.error('WebDAV PUT failed:', e);
                return davError(500, 'Upload Failed');
            }
        }

        // ---------------------------------------------------------------- DELETE
        if (method === 'DELETE') {
            if (resolved.type === 'missing') return davError(404, 'Not Found');
            try {
                const config = c.get('config') || {};
                const mount = resolved.type === 'file'
                    ? await getMountState(db, resolved.parent.id, user.id, config, c.env, { allowHiddenMounts })
                    : await getMountState(db, resolved.folder.id, user.id, config, c.env, { allowHiddenMounts });
                if (mount?.forbidden) return davError(mount.forbidden === 'hidden' ? 404 : 403, '挂载目录不可访问');
                if (resolved.type === 'folder' && mount?.isMountRoot) return davError(403, '不能删除全局挂载入口');
                if (mount?.isWebDAV) {
                    if (resolved.type === 'file') {
                        const key = toSafeStorageKey(resolved.file.file_id || joinMountedPath(mount.path, resolved.file.fileName));
                        if (!key) return davError(400, 'Invalid Object Path');
                        await mount.storage.deleteObject(key);
                        await purgeRemoteMirrors(c, mount.source.id, [key], []);
                    } else {
                        const remotePath = normalizeMountPath(mount.path);
                        if (!remotePath || remotePath === '/') return davError(403, '不能删除 WebDAV 源根目录');
                        await mount.storage.deleteDirectory(toSafeStorageKey(remotePath));
                        await purgeRemoteMirrors(c, mount.source.id, [], [remotePath]);
                    }
                } else if (resolved.type === 'file') {
                    await data.softDeleteItems(db, [resolved.file.message_id], [], user.id, { allowLocked: hasUserPermission(user, 'passwordBypass'), allowHiddenMounts });
                } else {
                    await data.softDeleteItems(db, [], [resolved.folder.id], user.id, { allowLocked: hasUserPermission(user, 'passwordBypass'), allowHiddenMounts });
                }
                return new Response(null, { status: 204 });
            } catch (e) {
                console.error('WebDAV DELETE failed:', e);
                return davError(502, e.message || 'Delete Failed');
            }
        }

        // ---------------------------------------------------------------- MKCOL
        if (method === 'MKCOL') {
            if (resolved.type !== 'missing') return davError(405, 'Method Not Allowed');
            if (resolved.parentMissing) return davError(409, '父目录不存在');
            const body = await c.req.arrayBuffer();
            if (body.byteLength > 0) return davError(415, 'Unsupported Media Type');
            if (data.sanitizeName(resolved.name) !== resolved.name) return davError(400, '目录名包含不支持的字符');
            try {
                const config = c.get('config') || {};
                const mount = await getMountState(db, resolved.parent.id, user.id, config, c.env, { allowHiddenMounts });
                if (mount?.forbidden) return davError(mount.forbidden === 'hidden' ? 404 : 403, '目标挂载目录不可访问');
                if (mount?.isWebDAV) {
                    const remotePath = joinMountedPath(mount.path, resolved.name);
                    if (isInternalKey(remotePath)) return davError(403, '系统保留目录不能通过 WebDAV 修改');
                    await mount.storage.createDirectory(toSafeStorageKey(remotePath));
                    const created = await data.createFolder(db, resolved.name, resolved.parent.id, user.id, mount.source.id);
                    if (created?.id) {
                        await db.run('UPDATE folders SET mount_path = ? WHERE id = ? AND user_id = ?', [remotePath, created.id, user.id]);
                    }
                } else {
                    await data.createFolder(db, resolved.name, resolved.parent.id, user.id);
                }
                return new Response(null, { status: 201 });
            } catch (e) {
                if (e.message && e.message.includes('已存在')) return davError(405, 'Method Not Allowed');
                return davError(409, e.message || 'Conflict');
            }
        }

        // ---------------------------------------------------------------- MOVE / COPY
        if (method === 'MOVE' || method === 'COPY') {
            if (resolved.type === 'missing') return davError(404, 'Not Found');
            const destSegments = parseDestination(c.req.header('destination'));
            if (!destSegments || destSegments.length === 0) return davError(400, 'Bad Destination');
            if (destSegments.join('/') === segments.join('/')) return davError(403, 'Source and destination are the same');

            const overwrite = (c.req.header('overwrite') || 'T').toUpperCase() === 'T';
            const dest = await resolvePath(c, db, user.id, destSegments);
            if (dest.type === 'hidden') return davError(404, 'Not Found');
            if (dest.type === 'foreignMount') return davError(403, '目标挂载目录不可用或路径无效');
            if (dest.type === 'locked') return davError(403, '目标目录已加密');
            if (dest.type === 'error') return davError(500, dest.message);

            const destName = destSegments[destSegments.length - 1];
            if (data.sanitizeName(destName) !== destName) return davError(400, '目标名称包含不支持的字符');
            if (dest.type === 'missing' && dest.parentMissing) return davError(409, '目标父目录不存在');
            const destParent = dest.type === 'folder'
                ? (dest.folder.parent_id == null ? null : { id: dest.folder.parent_id })
                : dest.parent;
            if (!destParent) return davError(409, 'Conflict');
            if (dest.type !== 'missing' && !overwrite) return davError(412, 'Precondition Failed');
            if (dest.type !== 'missing' && overwrite && !hasUserPermission(user, 'delete')) {
                return davError(403, '覆盖现有项目需要删除权限');
            }
            if (method === 'MOVE') {
                const sourceParentId = resolved.type === 'file' ? resolved.parent?.id : resolved.folder.parent_id;
                const isRename = String(sourceParentId) === String(destParent.id);
                const permission = isRename ? 'rename' : 'move';
                if (!hasUserPermission(user, permission)) {
                    return davError(403, isRename ? '当前账号没有重命名权限' : '当前账号没有移动权限');
                }
            }
            // 不能用文件覆盖目录，也不能用目录覆盖文件
            if ((dest.type === 'folder' && resolved.type === 'file') || (dest.type === 'file' && resolved.type === 'folder')) {
                return davError(409, '源与目标的资源类型不一致');
            }

            if (method === 'MOVE') {
                if (resolved.type === 'folder' && await data.isDescendant(db, resolved.folder.id, destParent.id, user.id)) {
                    return davError(409, '不能把目录移动到自身或子目录中');
                }

                const config = c.get('config') || {};
                const sourceMount = resolved.type === 'file'
                    ? await getMountState(db, resolved.parent.id, user.id, config, c.env, { allowHiddenMounts })
                    : await getMountState(db, resolved.folder.id, user.id, config, c.env, { allowHiddenMounts });
                const targetMount = dest.type === 'folder'
                    ? await getMountState(db, dest.folder.id, user.id, config, c.env, { allowHiddenMounts })
                    : await getMountState(db, destParent.id, user.id, config, c.env, { allowHiddenMounts });
                if ((resolved.type === 'folder' && sourceMount?.isMountRoot)
                    || (dest.type === 'folder' && targetMount?.isMountRoot)) {
                    return davError(403, '不能移动或覆盖全局挂载入口');
                }
                if (sourceMount?.isWebDAV || targetMount?.isWebDAV) {
                    if (sourceMount?.forbidden || targetMount?.forbidden) return davError(403, '挂载目录不可访问');
                    if (!sourceMount?.isWebDAV || !targetMount?.isWebDAV
                        || String(sourceMount.source.id) !== String(targetMount.source.id)) {
                        return davError(403, 'WebDAV 挂载内容只能在同一挂载目录内移动');
                    }
                    if (String(sourceMount.context.aliasFolderId) !== String(targetMount.context.aliasFolderId)) {
                        return davError(403, '不能跨全局挂载别名移动内容');
                    }

                    let targetParent = destParent;
                    let targetName = destName;
                    let targetPath;
                    if (dest.type === 'folder') {
                        targetName = dest.folder.name;
                        targetPath = normalizeMountPath(targetMount.path);
                        targetParent = dest.folder.parent_id == null
                            ? null
                            : await db.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', [dest.folder.parent_id, user.id]);
                    } else {
                        targetPath = joinMountedPath(targetMount.path, targetName);
                    }
                    if (!targetParent) return davError(409, '目标父目录不存在');
                    if (!targetPath || isInternalKey(targetPath)) return davError(403, '系统保留目录不能通过 WebDAV 修改');

                    const targetKey = toSafeStorageKey(targetPath);
                    if (!targetKey) return davError(400, 'Invalid Destination');
                    const sourceKey = resolved.type === 'file'
                        ? toSafeStorageKey(resolved.file.file_id || joinMountedPath(sourceMount.path, resolved.file.fileName))
                        : toSafeStorageKey(sourceMount.path);
                    if (!sourceKey) return davError(400, 'Invalid Source');
                    const storage = sourceMount.storage;
                    try {
                        if (resolved.type === 'file') {
                            await storage.moveObject(sourceKey, targetKey, { overwrite });
                            if (dest.type === 'file') await purgeRemoteMirrors(c, sourceMount.source.id, [targetKey], []);
                            await rewriteMountedFileKey(db, sourceMount.source.id, sourceKey, targetKey, config);
                            await db.run(
                                `UPDATE files SET fileName = ?, folder_id = ?, storage_type = 'webdav', storage_id = ?
                                 WHERE message_id = ? AND user_id = ?`,
                                [targetName, targetParent.id, sourceMount.source.id, resolved.file.message_id, user.id]
                            );
                        } else {
                            await storage.moveDirectory(sourceKey, targetKey, { overwrite });
                            if (dest.type === 'folder') await purgeRemoteMirrors(c, sourceMount.source.id, [], [targetPath]);
                            await rewriteMountedPrefix(db, sourceMount.source.id, sourceMount.path, targetPath, config);
                            await db.run(
                                'UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?',
                                [targetName, targetParent.id, resolved.folder.id, user.id]
                            );
                        }
                        return new Response(null, { status: dest.type === 'missing' ? 201 : 204 });
                    } catch (e) {
                        console.error('WebDAV mounted MOVE failed:', e);
                        return davError(502, e.message || 'Move Failed');
                    }
                }

                try {
                    // 覆盖：先把目标位置已有的同名资源移入回收站。
                    // 目录名有唯一约束，软删除后必须改名，否则源目录无法占用同名。
                    if (dest.type === 'file') {
                        await data.softDeleteItems(db, [dest.file.message_id], [], user.id, { allowLocked: hasUserPermission(user, 'passwordBypass'), allowHiddenMounts });
                    } else if (dest.type === 'folder') {
                        await data.softDeleteItems(db, [], [dest.folder.id], user.id, { allowLocked: hasUserPermission(user, 'passwordBypass'), allowHiddenMounts });
                        await db.run(
                            `UPDATE folders SET name = ? WHERE id = ? AND user_id = ?`,
                            [`${dest.folder.name}_deleted_${Date.now()}`, dest.folder.id, user.id]
                        );
                    }

                    if (resolved.type === 'file') {
                        await db.run(
                            `UPDATE files SET fileName = ?, folder_id = ? WHERE message_id = ? AND user_id = ?`,
                            [destName, destParent.id, resolved.file.message_id, user.id]
                        );
                    } else {
                        await db.run(
                            `UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?`,
                            [destName, destParent.id, resolved.folder.id, user.id]
                        );
                    }
                    return new Response(null, { status: dest.type === 'missing' ? 201 : 204 });
                } catch (e) {
                    if (e.message && e.message.includes('UNIQUE')) return davError(409, 'Conflict');
                    return davError(403, e.message || 'Forbidden');
                }
            }

            // COPY：挂载 WebDAV 之间支持远端复制，目录复制仍返回 501。
            if (resolved.type === 'folder') return davError(501, 'Not Implemented');
            const sourceMount = await getMountState(db, resolved.parent.id, user.id, c.get('config') || {}, c.env, { allowHiddenMounts });
            const copyTargetMount = await getMountState(db, destParent.id, user.id, c.get('config') || {}, c.env, { allowHiddenMounts });
            if (sourceMount?.isWebDAV || copyTargetMount?.isWebDAV) {
                if (!sourceMount?.isWebDAV || !copyTargetMount?.isWebDAV
                    || String(sourceMount.source.id) !== String(copyTargetMount.source.id)
                    || String(sourceMount.context.aliasFolderId) !== String(copyTargetMount.context.aliasFolderId)) {
                    return davError(403, 'WebDAV 挂载内容只能复制到同一全局挂载别名内');
                }
                const targetPath = joinMountedPath(copyTargetMount.path, destName);
                if (isInternalKey(targetPath)) return davError(403, '系统保留目录不能通过 WebDAV 修改');
                const targetKey = toSafeStorageKey(targetPath);
                const sourceKey = toSafeStorageKey(sourceMount.path && resolved.file.file_id
                    ? resolved.file.file_id
                    : joinMountedPath(sourceMount.path, resolved.file.fileName));
                if (!targetKey || !sourceKey) return davError(400, 'Invalid WebDAV Path');
                const size = Number(resolved.file.size) || 0;
                if (size > 0 && await sourceQuotaExceeded(c, db, sourceMount.source.id, size)) {
                    return davError(507, 'Insufficient Storage');
                }
                try {
                    await sourceMount.storage.copy(sourceKey, targetKey);
                    if (dest.type === 'file') await purgeRemoteMirrors(c, sourceMount.source.id, [targetKey], []);
                    await data.addFile(db, {
                        message_id: crypto.randomUUID(),
                        fileName: destName,
                        mimetype: resolved.file.mimetype,
                        size,
                        file_id: targetKey,
                        thumb_file_id: null,
                        tg_message_id: null,
                        date: Date.now()
                    }, destParent.id, user.id, 'webdav', sourceMount.source.id);
                    return new Response(null, { status: dest.type === 'missing' ? 201 : 204 });
                } catch (e) {
                    console.error('WebDAV mounted COPY failed:', e);
                    return davError(502, e.message || 'Copy Failed');
                }
            }

            const source = resolved.file;
            const size = Number(source.size) || 0;
            if (size > 0 && !(await data.checkQuota(db, user.id, size))) return davError(507, 'Insufficient Storage');
            if (size > 0) {
                const destSourceId = dest.folder?.mount_source_id
                    || await lookupFolderStorageId(db, dest.folder?.id, c.get('config') || {});
                if (await sourceQuotaExceeded(c, db, destSourceId, size)) {
                    return davError(507, 'Insufficient Storage');
                }
            }

            try {
                if (dest.type === 'file') await data.softDeleteItems(db, [dest.file.message_id], [], user.id, { allowLocked: hasUserPermission(user, 'passwordBypass'), allowHiddenMounts });
                const sourceStorage = storageFor(c, source);
                const targetStorage = c.get('storage');
                if (!sourceStorage || !targetStorage) return davError(500, 'Storage Not Configured');

                let up;
                if (!source.file_id) {
                    up = { fileId: '', thumbId: null, tgMessageId: null };
                } else if (sourceStorage === targetStorage && typeof targetStorage.copy === 'function') {
                    const key = buildObjectKey(user.id, destParent.id, destName);
                    up = await targetStorage.copy(source.file_id, key);
                } else {
                    // 跨后端或不支持 copy：下载后重新上传
                    const { stream } = await sourceStorage.download(source.file_id, user.id);
                    const blob = await new Response(stream).blob();
                    up = await targetStorage.upload(blob, destName, source.mimetype || 'application/octet-stream', user.id, destParent.id);
                }

                await data.addFile(db, {
                    message_id: crypto.randomUUID(),
                    fileName: destName,
                    mimetype: source.mimetype,
                    size,
                    file_id: up.fileId,
                    thumb_file_id: up.thumbId || null,
                    tg_message_id: up.tgMessageId || null,
                    date: Date.now()
                }, destParent.id, user.id, c.get('config').storageMode, c.get('storageId') || null);
                return new Response(null, { status: dest.type === 'missing' ? 201 : 204 });
            } catch (e) {
                console.error('WebDAV COPY failed:', e);
                return davError(500, 'Copy Failed');
            }
        }

        return davError(405, 'Method Not Allowed', { 'Allow': 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL, MOVE, COPY' });
    };
}
