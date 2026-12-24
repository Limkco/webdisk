import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { TrieRouter } from 'hono/router/trie-router';
import bcrypt from './bcrypt-random.js';
import {
    hashAccountPassword, isValidAdminPassword, passwordHashMeetsAdminMinimum,
    verifyAccountPassword
} from './passwords.js';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';

import Database from './database.js';
import ConfigManager, { RECORDING_FLAGS, invalidateConfigCache, BACKUP_CONFIG_REVISION_KEY, incrementBackupConfigRevision } from './config.js';
import { BACKUP_LIMITS, createBackupPayload, decryptBackup, encryptBackup, restoreDatabase, validateBackupPayload } from './backup.js';
import {
    BACKUP_WEBDAV_SOURCE_ID, createOnlineBackup, getBackupDashboard, getBackupEncryptionKey, getBackupStorageConfig,
    loadBackupSettings, maybeRunAutomaticBackup, normalizeBackupSettings, prepareBackupConfig, restoreOnlineBackup,
    saveBackupEncryptionKey, saveBackupSettings,
    saveRestoreState, validateBackupSettingsInput, withBackupLock
} from './backup-service.js';
import * as data from './data.js';
import {
    joinMountedPath, mountPathHasChild, isReservedWebDAVPath, parentMountedPath,
    rewriteMountedPrefix, rewriteMountedFileKey, resolveMountedFolderPath
} from './webdav-mount-paths.js';
import * as shares from './shares.js';
import * as versions from './versions.js';
import * as invites from './invites.js';
import { syncMountedWebDAVFiles } from './mounted-webdav-sync.js';
import { initStorage, getStorage, getStorageById, resolveStorageForFile, resolveStorageIdForFolder, lookupFolderStorageId, listStorages, defaultStorageId, findStorage, DEFAULT_STORAGE_NAMES, STORAGE_MODES } from './storage/index.js';
import { buildObjectKey, normalizeMountPath, toSafeStorageKey } from './storage/keys.js';
import { initCrypto, encrypt, decrypt, createSignedToken, verifySignedToken } from './crypto.js';
import { createZipStream } from './zip.js';
import { logAudit, listAuditLogs, cleanupAuditLogs } from './audit.js';
import { recordMetric, getMetrics, cleanupMetrics } from './metrics.js';
import { generateSecret, verifyTotp, buildOtpAuthUri, generateBackupCodes, matchBackupCode } from './twofa.js';
import { createWebDavHandler } from './webdav.js';
import { USER_PERMISSION_DEFINITIONS, normalizeUserPermissions, hasUserPermission } from './permissions.js';
import { DEPLOY_VERSION } from './version.js';

const app = new Hono();
const smallRequestBodyLimit = () => bodyLimit({
    maxSize: 32 * 1024,
    onError: (c) => c.text('请求内容过大', 413)
});

// =================================================================================
// [配置] 部署版本控制
// =================================================================================
// 版本号放在 src/version.js，不要从这里 export：Pages 入口的命名导出必须是 handler，
// 否则打包出的 _worker.js 在 Cloudflare 上无法启动。
// =================================================================================

// =================================================================================
// 0. 辅助函数：处理 Pages 静态资源
// =================================================================================
// Pages 的 ASSETS.fetch() 返回的 Response headers 是只读的。
// 一旦把它存进 Hono 的 c.res，后续 Hono 自身（以及安全头中间件）对 headers 的写操作
// 都会抛 "Can't modify immutable headers"。所以这里统一复制成可写 Response。
const toMutableResponse = (res) => new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers)
});

const servePage = async (c, filename) => {
    const url = new URL(c.req.url);
    // 保留原 query（资源版本号 ?v=xxx 就靠它，也避免把原路径里的参数丢掉）
    url.pathname = '/' + filename.replace(/\.html$/, '');
    const html = await normalizeHtmlCache(c, url);
    if (html) return html;
    if (c.env.ASSETS) return await c.env.ASSETS.fetch(new Request(url, c.req.raw));
    return c.text("Environment Error: ASSETS binding not found", 500);
};

// =================================================================================
// 静态资源版本号
// ---------------------------------------------------------------------------------
// HTML 里引用的是 /manager.js、/manager.css 这种稳定路径，一旦被 CDN/浏览器长期缓存，
// 发布新版本后用户会「怎么刷都是旧代码」。这里用构建期注入的内容指纹做版本号：
//   /manager.js  →  /manager.js?v=<hash>
// 指纹由 scripts/asset-version.mjs 在 build 时写进 _worker.js，
// 因此每个版本 URL 都不同，可以放心给静态资源设一年 immutable 缓存。
// =================================================================================
const ASSET_VERSION = typeof __ASSET_VERSION__ === 'string' ? __ASSET_VERSION__ : 'dev';

function versionedAsset(pathname) {
    if (!ASSET_VERSION || ASSET_VERSION === 'dev') return pathname;
    return `${pathname}${pathname.includes('?') ? '&' : '?'}v=${ASSET_VERSION}`;
}

// HTML 里的 <script src>/<link href> 带上版本号；写回 Cache-Control 让 HTML 不被长期缓存
const versionAssetRefs = (html) => html
    .replace(/(<(?:script|link)\b[^>]*?\b(?:src|href)=")(\/[^"?#]+\.(?:js|css)(?:\?[^"#]*)?)(")/g,
        (match, pre, pathname, post) => `${pre}${versionedAsset(pathname)}${post}`);

function ifNoneMatchMatches(header, etag) {
    if (typeof header !== 'string' || !header.trim()) return false;
    if (header.trim() === '*') return true;
    const current = etag.replace(/^W\//, '');
    return header.split(',').some(value => value.trim().replace(/^W\//, '') === current);
}

async function normalizeHtmlCache(c, url) {
    if (!c.env.ASSETS) return null;

    // ASSETS validators describe the original HTML file, not our rewritten script/style URLs.
    // Fetch unconditionally and create a validator for the actual response representation.
    const requestHeaders = new Headers(c.req.raw.headers);
    for (const header of ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range']) {
        requestHeaders.delete(header);
    }
    const res = await c.env.ASSETS.fetch(new Request(url, { method: 'GET', headers: requestHeaders }));
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (!type.includes('text/html')) return null;

    const html = versionAssetRefs(await res.text());
    const bytes = new TextEncoder().encode(html);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const etag = `W/"html-${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}"`;
    const headers = new Headers(res.headers);
    for (const header of ['etag', 'last-modified', 'content-length', 'content-encoding', 'content-md5', 'digest', 'content-digest']) {
        headers.delete(header);
    }
    headers.set('ETag', etag);
    headers.set('Content-Length', String(bytes.byteLength));
    headers.set('Cache-Control', 'no-cache');

    if (ifNoneMatchMatches(c.req.header('if-none-match'), etag)) {
        headers.delete('Content-Length');
        return new Response(null, { status: 304, headers });
    }
    return new Response(c.req.method === 'HEAD' ? null : html, {
        status: res.status,
        statusText: res.statusText,
        headers
    });
}

// =================================================================================
// [空文件] 0 字节文件的统一处理
// ---------------------------------------------------------------------------------
// 存储后端不一定接受 0 字节对象：Telegram Bot API 会直接返回
// "Bad Request: file must be non-empty"。因此空文件（例如「新建文本文件」）
// 只在数据库中登记（size = 0、file_id = ''），不在存储后端创建物理对象。
// 所有读取路径遇到 file_id 为空的记录时直接返回空内容，不再请求存储后端。
// =================================================================================
const hasStorageObject = (file) => !!(file && file.file_id);

function redactConfiguredSecrets(message, config = {}) {
    const secrets = new Set();
    const sensitiveKey = /(token|secret|password|credential|access.?key|chat.?id|authorization|endpoint|public.?url)/i;
    const visit = (value, key = '') => {
        if (value === null || value === undefined) return;
        if (typeof value === 'string' || typeof value === 'number') {
            const text = String(value);
            if (text && (sensitiveKey.test(key) || /^https?:\/\//i.test(text))) secrets.add(text);
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) visit(item, key);
        } else if (typeof value === 'object') {
            for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
        }
    };
    visit(config);

    let safe = String(message || '上传失败');
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
        safe = safe.split(secret).join('[已隐藏]');
    }
    return safe
        .replace(/https?:\/\/[^\s"'<>]+/gi, '[服务地址]')
        .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]')
        .replace(/\b(bot\d+:)[A-Za-z0-9_-]+/gi, '$1[已隐藏]')
        .replace(/((?:access[_ -]?key(?:[_ -]?id)?|secret(?:[_ -]?access)?[_ -]?key|token|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, '$1[已隐藏]')
        .replace(/[\r\n\t]+/g, ' ')
        .trim();
}

function safeStorageInitializationMessage(error, context = '默认存储源') {
    const message = String(error?.message || '').trim();
    const knownSafeMessages = [
        'S3 存储模式已启用，但配置不完整（endpoint / bucketName 必填）。',
        'S3 配置不完整：endpoint 与 bucketName 为必填项',
        'WebDAV 存储模式已启用，但未填写 Endpoint。',
        'WebDAV Endpoint 未填写，请进入后台设置',
        'Telegram 存储模式已启用，但未找到 Bot Token 或 Chat ID（请检查环境变量 TG_BOT_TOKEN 和 TG_CHAT_ID）。',
        'R2 存储模式已启用，但未绑定 R2 存储桶（绑定变量名必须为 R2）。',
        'R2 存储桶未绑定'
    ];
    if (knownSafeMessages.includes(message)) return message;
    if (/^存储源不存在或已被删除/.test(message)) {
        return `${context}不存在或已删除，请在管理后台检查存储源配置。`;
    }
    if (/^存储源「.*」已停用。$/.test(message)) {
        return `${context}已停用，请在管理后台启用该源。`;
    }
    return `${context}初始化失败，请检查存储源类型、必填配置和绑定。`;
}

function safeUploadFailureMessage(error, storageType, config = {}, env = {}) {
    const raw = String(error?.message || '上传失败').trim();
    const message = redactConfiguredSecrets(raw, {
        config,
        TG_BOT_TOKEN: env.TG_BOT_TOKEN,
        TG_CHAT_ID: env.TG_CHAT_ID
    });

    if (storageType === 'telegram') {
        if (/^Telegram 单文件上传上限为 50 MB/.test(message)) return message.slice(0, 500);
        if (/^Telegram 上传失败(?:（HTTP \d+）)?：/.test(message)) return message.slice(0, 500);
        if (/fetch failed|failed to fetch|network|不可达|连接失败/i.test(raw)) {
            return '无法连接 Telegram Bot API，请检查网络或 Bot 配置后重试。';
        }
        return 'Telegram 上传失败，请检查 Bot 配置、会话权限和网络后重试。';
    }

    if (storageType === 'webdav') {
        if (message === '远端已存在同名项目') return message;
        const status = raw.match(/^WebDAV (?:Upload Failed|上传失败|创建目录失败|检查目录失败):\s*(\d{3})\b/i);
        if (status) {
            const action = /创建目录失败/i.test(raw) ? '创建目录失败' : /检查目录失败/i.test(raw) ? '目录检查失败' : '上传失败';
            return `WebDAV ${action}（HTTP ${status[1]}）`;
        }
        if (/fetch failed|failed to fetch|network|连接失败/i.test(raw)) {
            return '无法连接 WebDAV 服务，请检查 Endpoint、认证信息和网络后重试。';
        }
        return 'WebDAV 上传失败，请检查 Endpoint、认证信息和目录权限。';
    }

    if (storageType === 's3') {
        const status = raw.match(/^S3 Upload Failed:\s*(\d{3})\b/i);
        if (status) return `S3 上传失败（HTTP ${status[1]}），请检查存储桶权限和配置。`;
        if (/fetch failed|failed to fetch|network|连接失败/i.test(raw)) {
            return '无法连接 S3 兼容存储，请检查 Endpoint 和网络后重试。';
        }
        return 'S3 上传失败，请检查访问密钥、存储桶权限和配置。';
    }

    if (storageType === 'r2') {
        return 'R2 上传失败，请检查 R2 存储桶绑定和访问权限。';
    }
    return '上传失败，请检查存储源配置、网络和访问权限后重试。';
}

// =================================================================================
// [统一文件响应] Range/206、ETag、空文件、按文件所在后端读取
// ---------------------------------------------------------------------------------
// - files.storage_type 记录了对象实际所在的存储后端，切换后端后旧文件仍按原后端读取
// - 透传 Range 请求头，上游返回 206 时原样返回（音视频拖动、断点续传）
// - 统一附带弱 ETag，命中 If-None-Match 时返回 304
// =================================================================================
async function fileEtag(file) {
    // Opaque fingerprint includes both metadata version and storage-object identity without
    // exposing internal file keys in the public ETag. Replacing an object with the same size
    // and timestamp still invalidates cached share bodies.
    const source = JSON.stringify([
        file.message_id ?? '',
        file.date ?? 0,
        file.size ?? 0,
        file.storage_id ?? '',
        file.file_id ?? ''
    ]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
    const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return `W/"${fingerprint}"`;
}

function storageForRow(c, row) {
    const fallback = c.get('storage') || null;
    const config = c.get('config') || {};
    if (row?.storage_id) {
        const source = findStorage(config, row.storage_id);
        if (!source || source.enabled === false) return null;
    }
    try {
        return resolveStorageForFile(row, config, c.env || {}, fallback);
    } catch (e) {
        console.warn('解析存储后端失败:', e.message);
        // An explicit storage_id must never be served from the default source on failure.
        return row?.storage_id ? null : fallback;
    }
}

function storageIdForFileRow(row, config = {}) {
    if (row?.storage_id) return String(row.storage_id);
    const fallbackId = defaultStorageId(config);
    const mode = row?.storage_type;
    if (!mode || mode === 'imported') return fallbackId;
    const sameType = listStorages(config).filter(source => source.type === mode);
    if (!sameType.length) return fallbackId;
    const preferred = sameType.find(source => source.id === fallbackId) || sameType[0];
    return preferred?.enabled === false ? fallbackId : (preferred?.id || fallbackId);
}

function resolveStorageForCleanup(row, config = {}, env = {}, fallback = null, sourceIdHint = null) {
    const sourceId = row?.storage_id || row?.mount_source_id || sourceIdHint;
    const resolvedRow = sourceId && !row?.storage_id ? { ...row, storage_id: sourceId } : row;
    const source = sourceId ? findStorage(config, sourceId) : null;
    if (source?.enabled === false) {
        const cleanupConfig = {
            ...config,
            storages: listStorages(config).map(item => item.id === sourceId ? { ...item, enabled: true } : item)
        };
        return getStorageById(sourceId, cleanupConfig, env || {});
    }
    return resolveStorageForFile(resolvedRow, config, env || {}, fallback);
}

function safeSharedPreviewContentType(value) {
    const contentType = typeof value === 'string' && value.trim() ? value.trim() : 'application/octet-stream';
    const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
    if (mediaType.startsWith('text/') || mediaType === 'application/xml' || mediaType.endsWith('+xml')
        || mediaType.includes('javascript') || mediaType.includes('ecmascript')) {
        return 'text/plain; charset=utf-8';
    }
    return contentType;
}

async function sendFile(c, file, options = {}) {
    const {
        inline = false,
        storage = null,
        contentType = null,
        cacheControl = null,
        downloadName = null,
        userId = null,
        safeSharePreview = false
    } = options;

    const etag = await fileEtag(file);
    const disposition = inline
        ? 'inline'
        : `attachment; filename*=UTF-8''${encodeURIComponent(downloadName || file.fileName || 'download')}`;
    const type = contentType || file.mimetype || null;
    const fallbackType = 'application/octet-stream';
    const previewSafeType = (value) => safeSharePreview ? safeSharedPreviewContentType(value) : (value || fallbackType);

    const baseHeaders = new Headers({
        'Content-Type': previewSafeType(type),
        'Content-Disposition': disposition,
        'ETag': etag,
        'Accept-Ranges': 'bytes'
    });
    if (cacheControl) baseHeaders.set('Cache-Control', cacheControl);

    if (ifNoneMatchMatches(c.req.header('if-none-match'), etag)) {
        return new Response(null, { status: 304, headers: baseHeaders });
    }

    // 空文件没有存储对象：直接返回 0 字节
    if (!hasStorageObject(file)) {
        baseHeaders.set('Content-Length', '0');
        return new Response(null, { status: 200, headers: baseHeaders });
    }

    const target = storage || storageForRow(c, file);
    if (!target) return new Response('Storage Not Configured', { status: 500 });

    const ownerId = userId ?? file.user_id ?? (c.get('user') && c.get('user').id);
    const { stream, status, contentType: upstreamType, headers } = await target.download(file.file_id, ownerId, {
        range: c.req.header('range')
    });

    const h = new Headers(headers || {});
    h.set('Content-Type', previewSafeType(type || upstreamType || fallbackType));
    h.set('Content-Disposition', disposition);
    h.set('ETag', etag);
    if (!h.has('Accept-Ranges')) h.set('Accept-Ranges', 'bytes');
    if (cacheControl) h.set('Cache-Control', cacheControl);

    // 416：Range 越界，按 RFC 7233 返回空响应
    if (status === 416) return new Response(null, { status: 416, headers: h });
    return new Response(c.req.method === 'HEAD' ? null : stream, { status: status || 200, headers: h });
}

async function resolveMountedWebDAVFileFallback(c, file, userId) {
    if (!file?.file_id) return null; // 无远端 key 的元数据行不能凭文件名猜测对象
    const db = c.get('db');
    const config = c.get('config') || {};
    const context = await getWebDAVMountContext(c, db, file.folder_id, userId, config);
    if (!context) return null;

    const storedSourceId = file.storage_id ? String(file.storage_id) : null;
    const mountedSourceId = String(context.sourceId);
    // 显式 source ID 始终具有权威性：即使该源已删除，也不能仅凭同名文件
    // 把记录重映射到当前挂载源。只有当前源或没有 source ID 的旧 WebDAV 行可修复。
    if (storedSourceId && storedSourceId !== mountedSourceId) return null;
    const storageType = String(file.storage_type || '').toLowerCase();
    if (storageType && storageType !== 'webdav') return null;
    if (!storedSourceId && storageType !== 'webdav') return null;

    const storage = getStorageById(mountedSourceId, config, c.env || {});
    if (typeof storage.listDirectory !== 'function') return null;
    const listing = await storage.listDirectory(context.path);
    const name = data.sanitizeName(file.fileName);
    if (!name) return null;
    const matches = (listing.files || []).filter(remote => data.sanitizeName(remote.name) === name);
    if (matches.length !== 1) return null;

    const remote = matches[0];
    const key = toSafeStorageKey(remote.fileId || '');
    const mountKey = toSafeStorageKey(context.path || '/');
    if (!key || isReservedWebDAVPath(key)
        || (mountKey && key !== mountKey && !key.startsWith(`${mountKey}/`))) return null;
    if (storedSourceId === mountedSourceId && toSafeStorageKey(file.file_id) === key) return null;

    const size = Number.isFinite(Number(remote.size)) ? Math.max(0, Math.floor(Number(remote.size))) : null;
    const date = Number.isFinite(Number(remote.updatedAt)) && Number(remote.updatedAt) > 0
        ? Number(remote.updatedAt) : null;
    return {
        remote,
        mount: { sourceId: mountedSourceId, path: context.path, mountRootId: context.mountRootId },
        file: {
            ...file,
            file_id: key,
            storage_type: 'webdav',
            storage_id: mountedSourceId,
            mimetype: remote.contentType || file.mimetype,
            size: size ?? file.size,
            date: date ?? file.date
        }
    };
}

async function persistMountedWebDAVFileFallback(c, original, repaired, userId) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const remote = repaired.remote || {};
    const size = Number.isFinite(Number(remote.size)) ? Math.max(0, Math.floor(Number(remote.size))) : null;
    const date = Number.isFinite(Number(remote.updatedAt)) && Number(remote.updatedAt) > 0
        ? Number(remote.updatedAt) : null;
    try {
        const currentMount = await getWebDAVMountContext(c, db, original.folder_id, userId, config);
        if (!currentMount
            || String(currentMount.sourceId) !== String(repaired.mount.sourceId)
            || currentMount.path !== repaired.mount.path
            || String(currentMount.mountRootId) !== String(repaired.mount.mountRootId)) return;
        await db.run(
            `UPDATE files SET file_id = ?, storage_type = 'webdav', storage_id = ?,
                              mimetype = COALESCE(?, mimetype), size = COALESCE(?, size),
                              date = COALESCE(?, date)
             WHERE message_id = ? AND user_id = ? AND folder_id = ?
               AND fileName = ? AND file_id IS ? AND storage_id IS ?
               AND is_deleted = 0 AND deleted_at IS NULL`,
            [repaired.file.file_id, repaired.file.storage_id, remote.contentType || null, size, date,
                original.message_id, userId, original.folder_id, original.fileName,
                original.file_id ?? null, original.storage_id ?? null]
        );
    } catch (error) {
        // A successful read should not fail because its optional legacy-row repair could not be saved.
        console.warn('保存挂载 WebDAV 旧文件路径修复失败:', error.message);
    }
}

async function sendFileWithMountedWebDAVFallback(c, file, options = {}) {
    let initialResponse = null;
    let initialError = null;
    try {
        initialResponse = await sendFile(c, file, options);
        if (initialResponse.status < 400 || initialResponse.status === 416) return initialResponse;
        if (initialResponse.status < 500 && ![404, 410].includes(initialResponse.status)) return initialResponse;
    } catch (error) {
        initialError = error;
    }

    const userId = options.userId ?? file.user_id ?? c.get('user')?.id;
    let repaired;
    try {
        repaired = await resolveMountedWebDAVFileFallback(c, file, userId);
    } catch (error) {
        console.warn('挂载 WebDAV 兼容路径检查失败:', error.message);
    }
    if (!repaired) {
        if (initialError) throw initialError;
        return initialResponse;
    }

    try {
        const response = await sendFile(c, repaired.file, options);
        if (response.status >= 400 && response.status !== 416) {
            if (initialError) throw initialError;
            return initialResponse;
        }
        await persistMountedWebDAVFileFallback(c, file, repaired, userId);
        return response;
    } catch (error) {
        console.warn('挂载 WebDAV 兼容路径读取失败:', error.message);
        if (initialError) throw initialError;
        return initialResponse;
    }
}

// 尽力回收存储对象（按对象实际所在的后端分组）
async function removeObjectsNow(c, rows, userId) {
    const config = c.get('config') || {};
    const storage = c.get('storage');
    const resolveStorage = (row) => resolveStorageForCleanup(row, config, c.env || {}, storage);
    await data.removeStoredObjects(storage, rows, [], userId, resolveStorage);
}

function recycleObjects(c, rows, userId) {
    const list = (rows || []).filter(r => r && r.file_id);
    if (list.length === 0) return;
    c.executionCtx.waitUntil((async () => {
        const groups = new Map();
        for (const row of list) {
            const target = storageForRow(c, row);
            if (!target) continue;
            if (!groups.has(target)) groups.set(target, []);
            groups.get(target).push({ file_id: row.file_id, tg_message_id: row.tg_message_id ?? null });
            // 独立缩略图对象也要回收（与 data.removeObjects 保持一致），否则会残留在存储里
            if (row.thumb_file_id) {
                groups.get(target).push({ file_id: row.thumb_file_id, tg_message_id: null });
            }
        }
        for (const [target, items] of groups) {
            try {
                await target.remove(items, [], userId);
            } catch (e) {
                console.warn('回收存储对象失败:', e.message);
            }
        }
    })().catch(() => {}));
}

// 覆盖/编辑前把旧对象归档为版本；归档失败时退回“直接回收”，避免存储泄漏
async function archiveOrRecycle(c, db, oldFile, userId) {
    if (!oldFile || !oldFile.file_id) return;
    try {
        await versions.addVersion(db, {
            messageId: oldFile.message_id,
            userId,
            fileId: oldFile.file_id,
            tgMessageId: oldFile.tg_message_id ?? null,
            thumbFileId: oldFile.thumb_file_id ?? null,
            storageType: oldFile.storage_type ?? null,
            storageId: oldFile.storage_id ?? null,
            size: Number(oldFile.size) || 0
        });
        const evicted = await versions.pruneVersions(db, oldFile.message_id, userId);
        if (evicted.length > 0) recycleObjects(c, evicted, userId);
    } catch (e) {
        console.warn('归档版本失败，改为直接回收旧对象:', e.message);
        recycleObjects(c, [oldFile], userId);
    }
}

async function assertWebDAVObjectsEqual(storage, leftKey, rightKey, userId, expectedLength = null) {
    const [left, right] = await Promise.all([
        storage.download(leftKey, userId),
        storage.download(rightKey, userId)
    ]);
    for (const result of [left, right]) {
        if (!result || (result.status !== undefined && result.status !== 200)) {
            throw new Error(`WebDAV archive verification returned status ${result?.status ?? 'missing'}`);
        }
    }

    for (const result of [left, right]) {
        if (!result.stream) {
            const headers = result.headers || {};
            const lengthHeader = headers['Content-Length'] ?? headers['content-length'];
            if ((expectedLength !== null && expectedLength > 0)
                || lengthHeader === undefined || Number(lengthHeader) !== 0) {
                throw new Error('WebDAV archive verification returned no body for an object with unknown or nonzero length');
            }
        }
    }
    const states = [left, right].map(result => ({
        reader: result.stream?.getReader() || null,
        chunk: new Uint8Array(0),
        offset: 0,
        done: !result.stream
    }));
    const pull = async state => {
        while (state.reader && !state.done && state.offset >= state.chunk.byteLength) {
            const next = await state.reader.read();
            state.done = next.done;
            state.chunk = next.value
                ? (next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value))
                : new Uint8Array(0);
            state.offset = 0;
        }
    };

    let comparedTotal = 0;
    try {
        while (true) {
            await Promise.all(states.map(pull));
            const [a, b] = states;
            const availableA = a.chunk.byteLength - a.offset;
            const availableB = b.chunk.byteLength - b.offset;
            const endedA = a.done && availableA === 0;
            const endedB = b.done && availableB === 0;
            if (endedA || endedB) {
                if (endedA && endedB) {
                    if (expectedLength !== null && expectedLength >= 0 && comparedTotal !== expectedLength) {
                        throw new Error('WebDAV archived object length does not match the recorded original size');
                    }
                    return;
                }
                throw new Error('WebDAV archived object length differs from the original');
            }
            if (availableA === 0 || availableB === 0) continue;

            const compared = Math.min(availableA, availableB);
            for (let index = 0; index < compared; index++) {
                if (a.chunk[a.offset + index] !== b.chunk[b.offset + index]) {
                    throw new Error('WebDAV archived object bytes differ from the original');
                }
            }
            a.offset += compared;
            b.offset += compared;
            comparedTotal += compared;
        }
    } catch (error) {
        await Promise.all(states.map(state => state.reader?.cancel().catch(() => {})));
        throw error;
    } finally {
        for (const state of states) state.reader?.releaseLock();
    }
}

// 挂载文件使用远端原路径作 file_id。覆盖前先 COPY 到隐藏的版本区，并核对副本字节。
async function archiveMountedFile(c, db, oldFile, userId, storage, sourceId, requestedVersionKey = null, { prune = true } = {}) {
    if (!oldFile || !oldFile.file_id) return null;
    const versionKey = requestedVersionKey || `.webdisk-versions/${userId}/${oldFile.message_id}/${crypto.randomUUID()}`;
    await storage.copy(oldFile.file_id, versionKey);
    await assertWebDAVObjectsEqual(storage, oldFile.file_id, versionKey, userId,
        Number.isSafeInteger(Number(oldFile.size)) && Number(oldFile.size) > 0 ? Number(oldFile.size) : null);
    // A mounted file is overwritten in place. Never proceed unless the copied pre-image
    // is indexed as a version; archiveOrRecycle intentionally swallows indexing errors for
    // ordinary replacement objects, which is unsafe when this copy is the only rollback.
    await versions.addVersion(db, {
        messageId: oldFile.message_id,
        userId,
        fileId: versionKey,
        tgMessageId: oldFile.tg_message_id ?? null,
        thumbFileId: oldFile.thumb_file_id ?? null,
        storageType: 'webdav',
        storageId: sourceId,
        size: Number(oldFile.size) || 0
    });
    if (prune) {
        try {
            const evicted = await versions.pruneVersions(db, oldFile.message_id, userId);
            if (evicted.length > 0) recycleObjects(c, evicted, userId);
        } catch (error) {
            // Retaining extra history is safe; deleting the rollback copy is not.
            console.warn('清理过期挂载文件版本失败，保留额外历史版本:', error.message);
        }
    }
    return versionKey;
}

async function verifyWebDAVWrite(storage, fileId, userId, expectedBytes) {
    const downloaded = await storage.download(fileId, userId);
    if (!downloaded || (downloaded.status !== undefined && downloaded.status !== 200)) {
        throw new Error(`unexpected read-back status: ${downloaded?.status ?? 'missing'}`);
    }

    const stream = downloaded.stream;
    if (!stream) {
        if (expectedBytes.byteLength === 0) return;
        throw new Error('read-back returned no body');
    }

    const reader = stream.getReader();
    let offset = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            if (offset + chunk.byteLength > expectedBytes.byteLength) {
                throw new Error('read-back body is longer than submitted content');
            }
            for (let index = 0; index < chunk.byteLength; index++) {
                if (chunk[index] !== expectedBytes[offset + index]) {
                    throw new Error('read-back bytes differ from submitted content');
                }
            }
            offset += chunk.byteLength;
        }
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }

    if (offset !== expectedBytes.byteLength) {
        throw new Error(`read-back length ${offset} does not match submitted length ${expectedBytes.byteLength}`);
    }
}

async function sha256Hex(bytes) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function webDAVObjectMatchesDigest(storage, fileId, userId, expectedLength, expectedDigest, metadata = null) {
    if (metadata && Number(metadata.size) !== expectedLength) return false;
    const downloaded = await storage.download(fileId, userId);
    if (!downloaded || (downloaded.status !== undefined && downloaded.status !== 200)) {
        throw new Error(`WebDAV object identity check returned status ${downloaded?.status ?? 'missing'}`);
    }
    if (!downloaded.stream) {
        const lengthHeader = downloaded.headers?.['Content-Length'] ?? downloaded.headers?.['content-length'];
        if (expectedLength !== 0 || lengthHeader === undefined || Number(lengthHeader) !== 0) return false;
        return expectedDigest === await sha256Hex(new Uint8Array(0));
    }

    const reader = downloaded.stream.getReader();
    const chunks = [];
    let length = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
            length += chunk.byteLength;
            if (length > expectedLength) {
                await reader.cancel().catch(() => {});
                return false;
            }
            chunks.push(chunk);
        }
    } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
    } finally {
        reader.releaseLock();
    }

    if (length !== expectedLength) return false;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return await sha256Hex(bytes) === expectedDigest;
}

const FILE_SAVE_LEASE_MS = 5 * 60 * 1000;

function fileSaveError(message, status = 502, cause = null, operationId = null) {
    const error = new Error(message, cause ? { cause } : undefined);
    error.status = status;
    const relatedOperationId = operationId || cause?.operationId;
    if (typeof relatedOperationId === 'string' && relatedOperationId) error.operationId = relatedOperationId;
    return error;
}

const isValidFileSaveOperationId = value => typeof value === 'string'
    && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);

function fileSaveOperationMatchesCurrent(operation, file) {
    if (!file) return false;
    const expectedFileId = operation.new_file_id
        ?? (operation.mode === 'mounted' ? operation.target_key : operation.staging_key);
    return String(file.file_id || '') === String(expectedFileId || '')
        && Number(file.size || 0) === Number(operation.new_size || 0)
        && Number(file.date || 0) === Number(operation.new_date || 0)
        && String(file.storage_type || '') === String(operation.storage_type || 'webdav')
        && String(file.storage_id || '') === String(operation.storage_id || '')
        && String(file.tg_message_id ?? '') === String(operation.new_tg_message_id ?? '')
        && Number(file.is_deleted || 0) === 0 && file.deleted_at == null;
}

function saveOperationMatchesOriginal(operation, file) {
    if (!file) return false;
    return Number(file.id) === Number(operation.file_row_id)
        && String(file.message_id || '') === String(operation.message_id || '')
        && String(file.file_id || '') === String(operation.old_file_id || '')
        && Number(file.size || 0) === Number(operation.old_size || 0)
        && Number(file.date || 0) === Number(operation.old_date || 0)
        && Number(file.folder_id ?? 0) === Number(operation.old_folder_id ?? 0)
        && String(file.fileName || '') === String(operation.old_file_name || '')
        && String(file.storage_id || '') === String(operation.old_storage_id || '')
        && String(file.storage_type || '') === String(operation.old_storage_type || '')
        && Number(file.is_deleted || 0) === 0 && file.deleted_at == null;
}

async function insertFileSaveOperation(db, operation) {
    const now = Date.now();
    try {
        const inserted = await db.run(
            `INSERT OR IGNORE INTO file_save_operations
             (operation_id, active_key, message_id, user_id, file_row_id, storage_id, storage_type, mode, state,
              needs_restore, old_file_id, old_size, old_date, old_tg_message_id, old_thumb_file_id,
              old_storage_id, old_storage_type, old_file_name, old_folder_id, target_key, staging_key,
              backup_key, new_file_id, new_thumb_file_id, new_tg_message_id, new_size, new_sha256,
              new_date, lease_token, lease_until, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'preparing', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [operation.operation_id, operation.active_key, operation.message_id, operation.user_id,
                operation.file_row_id, operation.storage_id, operation.storage_type || 'webdav', operation.mode,
                operation.old_file_id, operation.old_size, operation.old_date,
                operation.old_tg_message_id ?? null, operation.old_thumb_file_id ?? null,
                operation.old_storage_id ?? null, operation.old_storage_type ?? null,
                operation.old_file_name ?? null, operation.old_folder_id ?? null,
                operation.target_key, operation.staging_key, operation.backup_key,
                operation.new_file_id ?? null, operation.new_thumb_file_id ?? null,
                operation.new_tg_message_id ?? null, operation.new_size, operation.new_sha256,
                operation.new_date, operation.lease_token, now + FILE_SAVE_LEASE_MS, now, now]
        );
        if (Number(inserted?.meta?.changes || 0) !== 1) {
            const active = await db.get(
                'SELECT operation_id FROM file_save_operations WHERE active_key = ?',
                [operation.active_key]
            );
            if (active) throw fileSaveError('该文件已有保存操作正在进行，请稍后重试。', 409, null, active.operation_id);
            const duplicate = await db.get(
                'SELECT operation_id FROM file_save_operations WHERE operation_id = ?',
                [operation.operation_id]
            );
            if (duplicate) throw fileSaveError('保存操作 ID 已使用，请刷新状态后重试。', 409, null, duplicate.operation_id);
            throw new Error('保存操作日志未插入');
        }
        operation.state = 'preparing';
        operation.needs_restore = 0;
        operation.lease_until = now + FILE_SAVE_LEASE_MS;
        operation.updated_at = now;
    } catch (error) {
        if (/unique constraint/i.test(error.message || '')) {
            const active = await db.get(
                'SELECT operation_id FROM file_save_operations WHERE active_key = ?',
                [operation.active_key]
            ).catch(() => null);
            if (active) throw fileSaveError('该文件已有保存操作正在进行，请稍后重试。', 409, error, active.operation_id);
            const duplicate = await db.get(
                'SELECT operation_id FROM file_save_operations WHERE operation_id = ?',
                [operation.operation_id]
            ).catch(() => null);
            throw fileSaveError('保存操作 ID 已使用，请刷新状态后重试。', 409, error, duplicate?.operation_id || null);
        }
        throw error;
    }
}

async function updateFileSaveOperation(db, operation, state, {
    needsRestore = operation.needs_restore,
    lastError = null,
    leaseMs = FILE_SAVE_LEASE_MS
} = {}) {
    const now = Date.now();
    let result = null;
    let writeError = null;
    try {
        result = await db.run(
            `UPDATE file_save_operations
             SET state = ?, needs_restore = ?, upload_complete = ?, lease_until = ?, last_error = ?, updated_at = ?,
                 target_key = ?, new_file_id = ?, new_thumb_file_id = ?, new_tg_message_id = ?
             WHERE operation_id = ? AND lease_token = ? AND state NOT IN ('committed', 'rolled_back', 'uncertain')`,
            [state, needsRestore ? 1 : 0, operation.upload_complete ? 1 : 0,
                now + leaseMs, lastError ? String(lastError).slice(0, 1000) : null,
                now, operation.target_key || '', operation.new_file_id ?? null,
                operation.new_thumb_file_id ?? null, operation.new_tg_message_id ?? null,
                operation.operation_id, operation.lease_token]
        );
    } catch (error) {
        writeError = error;
    }
    if (writeError || (result?.meta?.changes || 0) !== 1) {
        const current = await db.get(
            `SELECT state, lease_token, target_key, new_file_id, new_thumb_file_id, new_tg_message_id, upload_complete
             FROM file_save_operations WHERE operation_id = ?`,
            [operation.operation_id]
        );
        const matches = current?.lease_token === operation.lease_token
            && current.state === state
            && String(current.target_key || '') === String(operation.target_key || '')
            && (current.new_file_id ?? null) === (operation.new_file_id ?? null)
            && (current.new_thumb_file_id ?? null) === (operation.new_thumb_file_id ?? null)
            && (current.new_tg_message_id ?? null) === (operation.new_tg_message_id ?? null)
            && Number(current.upload_complete || 0) === (operation.upload_complete ? 1 : 0);
        if (!matches) {
            if (writeError) throw writeError;
            throw new Error('保存事务日志已被其他请求接管或状态已变化');
        }
    }
    operation.state = state;
    operation.needs_restore = needsRestore ? 1 : 0;
    operation.lease_until = now + leaseMs;
    operation.updated_at = now;
    operation.last_error = lastError ? String(lastError).slice(0, 1000) : null;
}

async function markFileSaveOperationTerminal(db, operation, state, error = null) {
    const now = Date.now();
    const result = await db.run(
        `UPDATE file_save_operations
         SET state = ?, active_key = NULL, needs_restore = 0, lease_until = 0,
             last_error = ?, updated_at = ?
         WHERE operation_id = ? AND lease_token = ? AND state NOT IN ('committed', 'rolled_back')`,
        [state, error ? String(error).slice(0, 1000) : null, now,
            operation.operation_id, operation.lease_token]
    );
    if ((result?.meta?.changes || 0) !== 1) {
        const current = await db.get('SELECT state FROM file_save_operations WHERE operation_id = ?', [operation.operation_id]);
        if (current?.state !== state) throw new Error('无法完成保存事务日志');
    }
    operation.state = state;
    operation.active_key = null;
    operation.needs_restore = 0;
    operation.lease_until = 0;
    operation.updated_at = now;
}

async function readFileSaveOperationState(db, operation) {
    const [journal, file] = await Promise.all([
        db.get('SELECT * FROM file_save_operations WHERE operation_id = ?', [operation.operation_id]),
        db.get(`SELECT id, message_id, fileName, file_id, size, date, folder_id, tg_message_id,
                       thumb_file_id, storage_type, storage_id, is_deleted, deleted_at
                FROM files WHERE id = ? AND user_id = ?`,
            [operation.file_row_id, operation.user_id])
    ]);
    return {
        journal,
        file,
        committed: journal?.state === 'committed' || fileSaveOperationMatchesCurrent(operation, file)
    };
}

async function markDetectedFileSaveCommitted(db, operation) {
    const now = Date.now();
    await db.run(
        `UPDATE file_save_operations
         SET state = 'committed', active_key = NULL, needs_restore = 0, lease_until = 0,
             last_error = NULL, updated_at = ?
         WHERE operation_id = ? AND state NOT IN ('committed', 'rolled_back')`,
        [now, operation.operation_id]
    );
    operation.state = 'committed';
    operation.active_key = null;
    operation.needs_restore = 0;
    operation.lease_until = 0;
}

async function deleteWebDAVObjectIfKey(storage, key) {
    if (!key) return;
    await storage.deleteObject(key);
}

async function deletePendingSaveObject(storage, operation, fileId = operation.new_file_id) {
    const storageType = operation.storage_type || 'webdav';
    if (storageType === 'telegram') {
        if (operation.new_tg_message_id == null) {
            throw new Error('Telegram 消息 ID 未知，无法安全删除不确定的上传结果');
        }
        await storage.remove([{
            file_id: fileId || '',
            tg_message_id: operation.new_tg_message_id,
            thumb_file_id: operation.new_thumb_file_id ?? null
        }], [], operation.user_id);
        return;
    }
    if (!fileId) return;
    if (typeof storage.deleteObject === 'function') {
        await storage.deleteObject(fileId);
        return;
    }
    if (typeof storage.remove === 'function') {
        await storage.remove([{ file_id: fileId }], [], operation.user_id);
        return;
    }
    throw new Error(`${storageType} adapter cannot remove an uncommitted save object`);
}

async function recoverNonWebDAVSaveOperation(db, operation, storage) {
    const { journal, file, committed } = await readFileSaveOperationState(db, operation);
    if (committed) {
        if (journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
        return;
    }

    const storageType = operation.storage_type || 'webdav';
    if (storageType === 'telegram' && operation.new_tg_message_id == null) {
        // sendDocument has no idempotency key and Telegram exposes no Bot API to search the
        // bot's outgoing chat history. A lost response therefore cannot be resolved safely.
        await markFileSaveOperationTerminal(db, operation, 'uncertain',
            'Telegram 上传响应丢失且没有消息 ID；原文件仍有效，远端可能有孤立消息，需人工检查。');
        return;
    }

    if (!saveOperationMatchesOriginal(operation, file)) {
        if (Number(operation.upload_complete) === 1) {
            await deletePendingSaveObject(storage, operation);
        }
        await markFileSaveOperationTerminal(db, operation, 'rolled_back',
            '文件元数据在恢复期间发生变化；未提交本次保存。');
        return;
    }

    const newFileId = operation.new_file_id ?? operation.target_key ?? '';
    const emptySave = Number(operation.new_size) === 0 && !newFileId;
    let objectExists = false;
    let matches = emptySave;
    if (newFileId) {
        const metadata = storageType === 'telegram' ? null : await storage.head(newFileId);
        objectExists = storageType === 'telegram' || !!metadata;
        if (objectExists) {
            matches = await webDAVObjectMatchesDigest(
                storage, newFileId, operation.user_id,
                Number(operation.new_size), operation.new_sha256, metadata
            );
        }
    }

    if (matches) {
        operation.new_file_id = newFileId;
        operation.upload_complete = 1;
        if (!['staged', 'replaced'].includes(operation.state)) {
            await updateFileSaveOperation(db, operation, 'replaced', { needsRestore: false });
        }
        await commitFileSaveOperation(db, operation);
        return;
    }

    if (objectExists && Number(operation.upload_complete) === 1) {
        await deletePendingSaveObject(storage, operation, newFileId);
    }
    const reason = objectExists
        ? '远端保存对象与操作日志中的长度或 SHA-256 不符；未提交该对象。'
        : '远端保存对象不存在；原文件保持不变。';
    await markFileSaveOperationTerminal(db, operation, 'rolled_back', reason);
}

// The SQL table keeps its v14 WebDAV name for upgrade compatibility, but recovery handles
// immutable-object saves for every backend plus the mounted-WebDAV replacement protocol.
async function recoverPendingFileSaveOperations(c, db, onlyActiveKey = null) {
    const now = Date.now();
    const params = [now];
    let activeFilter = '';
    if (onlyActiveKey) {
        activeFilter = ' AND active_key = ?';
        params.push(onlyActiveKey);
    }
    const pending = await db.all(
        `SELECT * FROM file_save_operations
         WHERE active_key IS NOT NULL AND state NOT IN ('committed', 'rolled_back') AND lease_until <= ?${activeFilter}
         ORDER BY created_at ASC LIMIT 20`,
        params
    );

    for (const operation of pending) {
        const recoveryToken = crypto.randomUUID();
        const claimed = await db.run(
            `UPDATE file_save_operations
             SET lease_token = ?, lease_until = ?, updated_at = ?
             WHERE operation_id = ? AND active_key IS NOT NULL AND lease_until <= ?
               AND state NOT IN ('committed', 'rolled_back')`,
            [recoveryToken, now + FILE_SAVE_LEASE_MS, now, operation.operation_id, now]
        );
        if ((claimed?.meta?.changes || 0) !== 1) continue;
        operation.lease_token = recoveryToken;
        operation.lease_until = now + FILE_SAVE_LEASE_MS;

        const storageType = operation.storage_type || 'webdav';
        const storage = storageForRow(c, { storage_id: operation.storage_id, storage_type: storageType });
        if (storageType !== 'webdav') {
            const hasRemoteObject = Boolean(operation.new_file_id || operation.target_key || operation.new_tg_message_id);
            if (hasRemoteObject && (!storage || typeof storage.download !== 'function'
                || (storageType !== 'telegram' && typeof storage.head !== 'function')
                || (storageType === 'telegram' && typeof storage.remove !== 'function')
                || (storageType !== 'telegram' && typeof storage.remove !== 'function' && typeof storage.deleteObject !== 'function'))) {
                try {
                    await updateFileSaveOperation(db, operation, 'rollback_pending', {
                        needsRestore: false,
                        lastError: `${storageType} 存储源不可用，等待保存恢复重试。`
                    });
                } catch (error) {
                    console.error('无法延期文件保存事务恢复:', error);
                }
                continue;
            }
            try {
                await recoverNonWebDAVSaveOperation(db, operation, storage);
            } catch (error) {
                console.error(`${storageType} 保存事务自动恢复失败:`, error);
                try {
                    await updateFileSaveOperation(db, operation, 'rollback_pending', {
                        needsRestore: false,
                        lastError: error.message
                    });
                } catch (journalError) {
                    console.error('无法记录文件保存恢复状态:', journalError);
                }
            }
            continue;
        }

        if (!storage || typeof storage.copy !== 'function' || typeof storage.deleteObject !== 'function'
            || typeof storage.head !== 'function' || typeof storage.download !== 'function') {
            try {
                await updateFileSaveOperation(db, operation, 'rollback_pending', {
                    needsRestore: !!operation.needs_restore,
                    lastError: 'WebDAV 存储源不可用，等待恢复重试。'
                });
            } catch (error) {
                console.error('无法延期保存事务恢复:', error);
            }
            continue;
        }

        try {
            const { journal, file, committed } = await readFileSaveOperationState(db, operation);
            if (committed) {
                if (journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
                continue;
            }

            if (operation.mode === 'mounted' && Number(operation.needs_restore) === 1) {
                if (operation.backup_key) {
                    await storage.copy(operation.backup_key, operation.target_key);
                    await assertWebDAVObjectsEqual(storage, operation.backup_key, operation.target_key, operation.user_id,
                        Number(operation.old_size) > 0 ? Number(operation.old_size) : null);
                } else {
                    const targetMetadata = await storage.head(operation.target_key);
                    if (targetMetadata) {
                        const isThisOperation = await webDAVObjectMatchesDigest(
                            storage, operation.target_key, operation.user_id,
                            Number(operation.new_size), operation.new_sha256, targetMetadata
                        );
                        const stagingMetadata = await storage.head(operation.staging_key);
                        if (isThisOperation && !stagingMetadata) await storage.deleteObject(operation.target_key);
                        else operation.restore_conflict = true;
                    }
                }
            }

            await deleteWebDAVObjectIfKey(storage, operation.staging_key);
            if (operation.backup_key) {
                const indexedBackup = await db.get(
                    `SELECT id FROM file_versions
                     WHERE message_id = ? AND user_id = ? AND file_id = ? LIMIT 1`,
                    [operation.message_id, operation.user_id, operation.backup_key]
                );
                if (!indexedBackup) await storage.deleteObject(operation.backup_key);
            }
            await markFileSaveOperationTerminal(db, operation, 'rolled_back', operation.restore_conflict
                ? '保留了与本次保存内容不同的远端对象；需要重新同步挂载目录。'
                : null);
        } catch (error) {
            console.error('WebDAV 保存事务自动恢复失败:', error);
            try {
                await updateFileSaveOperation(db, operation, 'rollback_pending', {
                    needsRestore: !!operation.needs_restore,
                    lastError: error.message
                });
            } catch (journalError) {
                console.error('无法记录 WebDAV 保存恢复状态:', journalError);
            }
        }
    }
}

async function commitFileSaveOperation(db, operation, oldFile = null, sourceId = operation.storage_id) {
    const storageType = operation.storage_type || 'webdav';
    const resolvedSourceId = operation.storage_id ?? sourceId ?? null;
    const newFileId = operation.new_file_id
        ?? (operation.mode === 'mounted' ? operation.target_key : (operation.staging_key || ''));
    const newThumbId = operation.new_thumb_file_id ?? null;
    const newTelegramMessageId = operation.new_tg_message_id ?? null;
    const oldFileId = String(operation.old_file_id || '');
    const oldSize = Number(operation.old_size) || 0;
    const oldDate = Number(operation.old_date) || 0;
    const oldFileName = operation.old_file_name ?? oldFile?.fileName ?? null;
    const oldFolderId = operation.old_folder_id ?? oldFile?.folder_id ?? null;
    const oldStorageId = operation.old_storage_id ?? oldFile?.storage_id ?? null;
    const oldStorageType = operation.old_storage_type ?? oldFile?.storage_type ?? null;
    const oldTelegramMessageId = operation.old_tg_message_id ?? oldFile?.tg_message_id ?? null;
    const oldThumbId = operation.old_thumb_file_id ?? oldFile?.thumb_file_id ?? null;
    const updatedAt = Date.now();
    const newStateSql = `EXISTS (
        SELECT 1 FROM file_save_operations
        WHERE operation_id = ? AND lease_token = ? AND state IN ('staged', 'replaced')
    )`;
    const statements = [{
        sql: `UPDATE files
              SET file_id = ?, size = ?, date = ?, thumb_file_id = ?, tg_message_id = ?,
                  storage_type = ?, storage_id = ?, is_deleted = 0, deleted_at = NULL
              WHERE id = ? AND user_id = ? AND message_id = ?
                AND COALESCE(file_id, '') = ? AND COALESCE(size, 0) = ? AND COALESCE(date, 0) = ?
                AND folder_id IS ? AND fileName IS ?
                AND storage_id IS ? AND storage_type IS ?
                AND is_deleted = 0 AND deleted_at IS NULL
                AND ${newStateSql}`,
        params: [newFileId, operation.new_size, operation.new_date, newThumbId, newTelegramMessageId,
            storageType, resolvedSourceId, operation.file_row_id, operation.user_id, operation.message_id,
            oldFileId, oldSize, oldDate, oldFolderId, oldFileName, oldStorageId, oldStorageType,
            operation.operation_id, operation.lease_token]
    }];

    if (operation.mode === 'mounted') {
        // A global mount stores one local mirror per user/alias; advance every mirror for the
        // exact source path in the same D1 transaction so stale editors cannot overwrite it.
        statements.push({
            sql: `UPDATE files
                  SET size = ?, date = ?, thumb_file_id = NULL, tg_message_id = NULL,
                      storage_type = 'webdav', storage_id = ?
                  WHERE id != ? AND file_id = ? AND storage_id IS ? AND storage_type = 'webdav'
                    AND is_deleted = 0 AND deleted_at IS NULL`,
            params: [operation.new_size, operation.new_date, resolvedSourceId,
                operation.file_row_id, operation.target_key, resolvedSourceId]
        });
    }

    if (operation.mode === 'ordinary' && oldFileId) {
        statements.push({
            sql: `INSERT INTO file_versions
                  (message_id, user_id, file_id, tg_message_id, thumb_file_id, storage_type, storage_id, size, created_at)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
                  WHERE EXISTS (
                      SELECT 1 FROM files
                      WHERE id = ? AND user_id = ? AND message_id = ? AND file_id = ?
                        AND size = ? AND date = ? AND storage_type = ? AND storage_id IS ?
                  )
                    AND ${newStateSql}`,
            params: [operation.message_id, operation.user_id, oldFileId,
                oldTelegramMessageId, oldThumbId,
                (oldStorageType && oldStorageType !== 'imported') ? oldStorageType : storageType,
                oldStorageId ?? resolvedSourceId, oldSize, updatedAt,
                operation.file_row_id, operation.user_id, operation.message_id, newFileId,
                operation.new_size, operation.new_date, storageType, resolvedSourceId,
                operation.operation_id, operation.lease_token]
        });
    }

    statements.push({
        sql: `UPDATE file_save_operations
              SET state = 'committed', active_key = NULL, needs_restore = 0,
                  lease_until = 0, last_error = NULL, updated_at = ?
              WHERE operation_id = ? AND lease_token = ? AND state IN ('staged', 'replaced')
                AND EXISTS (
                    SELECT 1 FROM files
                    WHERE id = ? AND user_id = ? AND message_id = ? AND file_id = ?
                      AND size = ? AND date = ? AND storage_type = ? AND storage_id IS ?
                )`,
        params: [updatedAt, operation.operation_id, operation.lease_token,
            operation.file_row_id, operation.user_id, operation.message_id, newFileId,
            operation.new_size, operation.new_date, storageType, resolvedSourceId]
    });

    const results = await db.runBatch(statements);
    const fileChanges = Number(results?.[0]?.meta?.changes || 0);
    const versionChanges = operation.mode === 'ordinary' && oldFileId
        ? Number(results?.[1]?.meta?.changes || 0)
        : null;
    const operationChanges = Number(results?.[results.length - 1]?.meta?.changes || 0);
    if (fileChanges !== 1 || operationChanges !== 1
        || (versionChanges !== null && versionChanges !== 1)) {
        throw fileSaveError('文件在保存期间发生变化，请重新加载后再保存。', 409);
    }
    operation.new_file_id = newFileId;
    operation.new_thumb_file_id = newThumbId;
    operation.new_tg_message_id = newTelegramMessageId;
    operation.state = 'committed';
    operation.active_key = null;
    operation.needs_restore = 0;
    operation.lease_until = 0;
}

async function rollbackWebDAVSaveOperation(db, storage, operation, error) {
    const { journal, committed } = await readFileSaveOperationState(db, operation);
    if (committed) {
        if (journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
        return true;
    }

    if (operation.mode === 'mounted' && Number(operation.needs_restore) === 1) {
        if (operation.backup_key) {
            await storage.copy(operation.backup_key, operation.target_key);
            await assertWebDAVObjectsEqual(storage, operation.backup_key, operation.target_key, operation.user_id,
                Number(operation.old_size) > 0 ? Number(operation.old_size) : null);
        } else {
            const targetMetadata = await storage.head(operation.target_key);
            if (targetMetadata) {
                const isThisOperation = await webDAVObjectMatchesDigest(
                    storage, operation.target_key, operation.user_id,
                    Number(operation.new_size), operation.new_sha256, targetMetadata
                );
                const stagingMetadata = await storage.head(operation.staging_key);
                if (isThisOperation && !stagingMetadata) await storage.deleteObject(operation.target_key);
                else operation.restore_conflict = true;
            }
        }
    }

    await deleteWebDAVObjectIfKey(storage, operation.staging_key);
    if (operation.backup_key) {
        const indexedBackup = await db.get(
            `SELECT id FROM file_versions
             WHERE message_id = ? AND user_id = ? AND file_id = ? LIMIT 1`,
            [operation.message_id, operation.user_id, operation.backup_key]
        );
        if (!indexedBackup) await storage.deleteObject(operation.backup_key);
    }
    await markFileSaveOperationTerminal(db, operation, 'rolled_back', operation.restore_conflict
        ? '保留了与本次保存内容不同的远端对象；需要重新同步挂载目录。'
        : (error?.message || null));
    return false;
}

// WebDAV and D1 do not share a transaction coordinator. This protocol writes a durable intent,
// stages/validates remote bytes, then commits the file pointer + history + journal in one D1 batch.
// A lease-based compensating recovery handles uncertain remote/database outcomes; this is
// recoverable, not an absolute cross-service atomic commit.
async function saveWebDAVFileTransaction(c, {
    db, storage, fileInfo, oldFile, user, sourceId, mountContext, mountedKey,
    blob, encodedContent, contentBytes, operationId: requestedOperationId,
    contentSha256: suppliedContentSha256
}) {
    const mode = mountContext ? 'mounted' : 'ordinary';
    const fileRow = await db.get(
        `SELECT id, message_id, fileName, file_id, size, date, folder_id, tg_message_id, thumb_file_id, storage_type, storage_id
         FROM files
         WHERE message_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL
         ORDER BY id LIMIT 1`,
        [fileInfo.message_id, user.id]
    );
    if (!fileRow) throw fileSaveError('文件不存在或已被删除，请刷新后重试。', 409);

    const activeKey = mode === 'mounted'
        ? `webdav:${sourceId || 'default'}:mounted:${mountedKey}`
        : `webdav:${sourceId || 'default'}:file:${user.id}:${fileRow.id}`;
    await recoverPendingFileSaveOperations(c, db, activeKey);
    const latestFile = await db.get(
        `SELECT id, message_id, fileName, file_id, size, date, folder_id, tg_message_id, thumb_file_id, storage_type, storage_id
         FROM files WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
        [fileRow.id, user.id]
    );
    if (!latestFile) throw fileSaveError('文件已被删除，请刷新后重试。', 409);

    const previousFileId = String(oldFile.file_id || '');
    if (String(latestFile.file_id || '') !== previousFileId
        || Number(latestFile.size || 0) !== Number(oldFile.size || 0)
        || Number(latestFile.date || 0) !== Number(oldFile.date || 0)
        || Number(latestFile.folder_id) !== Number(fileInfo.folder_id)
        || String(latestFile.fileName || '') !== String(fileInfo.fileName || '')
        || String(latestFile.storage_id || '') !== String(oldFile.storage_id || '')
        || String(latestFile.storage_type || '') !== String(oldFile.storage_type || '')) {
        throw fileSaveError('文件已被其他操作修改，请重新加载后再保存。', 409);
    }

    const operationId = requestedOperationId || crypto.randomUUID();
    const newDate = Math.max(Date.now(), (Number(latestFile.date) || 0) + 1);
    const targetKey = mode === 'mounted'
        ? mountedKey
        : (contentBytes === 0 ? '' : buildObjectKey(user.id, latestFile.folder_id || fileInfo.folder_id, fileInfo.fileName));
    const stagingKey = mode === 'mounted'
        ? `.webdisk-versions/.staging/${operationId}`
        : targetKey;

    let archivedFile = null;
    if (mode === 'mounted') {
        if (latestFile.file_id) {
            archivedFile = { ...latestFile, file_id: latestFile.file_id };
        } else {
            // A stale mirror may have no object key even though the remote path exists. Fail
            // closed on HEAD errors; only treat a confirmed 404 as a new, unbacked path.
            const metadata = await storage.head(targetKey);
            if (metadata) archivedFile = { ...latestFile, file_id: targetKey, size: metadata.size };
        }
    }
    const backupKey = archivedFile
        ? `.webdisk-versions/${user.id}/${latestFile.message_id}/${operationId}`
        : null;
    const contentSha256 = suppliedContentSha256 || await sha256Hex(encodedContent);
    const operation = {
        operation_id: operationId,
        active_key: activeKey,
        message_id: latestFile.message_id,
        user_id: user.id,
        file_row_id: latestFile.id,
        storage_id: sourceId,
        storage_type: 'webdav',
        mode,
        old_file_id: latestFile.file_id || '',
        old_size: Number(latestFile.size) || 0,
        old_date: Number(latestFile.date) || 0,
        old_tg_message_id: latestFile.tg_message_id ?? null,
        old_thumb_file_id: latestFile.thumb_file_id ?? null,
        old_storage_id: latestFile.storage_id ?? null,
        old_storage_type: latestFile.storage_type ?? null,
        old_file_name: latestFile.fileName,
        old_folder_id: latestFile.folder_id,
        target_key: targetKey,
        staging_key: stagingKey,
        backup_key: backupKey,
        new_file_id: targetKey,
        new_thumb_file_id: null,
        new_tg_message_id: null,
        new_size: contentBytes,
        new_sha256: contentSha256,
        new_date: newDate,
        lease_token: crypto.randomUUID(),
        state: 'preparing',
        needs_restore: 0,
        upload_complete: 0
    };
    const responseEtag = await fileEtag({
        ...latestFile,
        file_id: targetKey,
        size: contentBytes,
        date: newDate,
        storage_type: 'webdav',
        storage_id: sourceId
    });
    try {
        await insertFileSaveOperation(db, operation);
    } catch (error) {
        if (error.status) throw error;
        try {
            const journal = await db.get(
                'SELECT state, lease_token FROM file_save_operations WHERE operation_id = ?',
                [operation.operation_id]
            );
            if (journal?.lease_token === operation.lease_token) {
                operation.state = journal.state;
                await markFileSaveOperationTerminal(db, operation, 'rolled_back', error.message);
            }
        } catch (statusError) {
            throw fileSaveError('保存事务日志结果暂时无法确认；文件内容尚未写入，请稍后重试。', 503, statusError);
        }
        throw fileSaveError('无法创建保存事务日志；文件内容尚未写入，请稍后重试。', 503, error);
    }

    const up = { fileId: targetKey, thumbId: null, tgMessageId: null, date: newDate, etag: responseEtag, operationId };
    let commitAttempted = false;
    try {
        if (mode === 'mounted') {
            await storage.putObject(stagingKey, blob, 'text/plain; charset=utf-8', { overwrite: false });
            operation.upload_complete = 1;
            await verifyWebDAVWrite(storage, stagingKey, user.id, encodedContent);
            await updateFileSaveOperation(db, operation, 'staged');

            if (archivedFile) {
                await updateFileSaveOperation(db, operation, 'archiving');
                await archiveMountedFile(c, db, archivedFile, user.id, storage, sourceId, backupKey, { prune: false });
            }
            await updateFileSaveOperation(db, operation, 'archived');

            // Record intent before MOVE. If the worker dies after a remote replacement, the
            // durable journal tells a later request to restore the verified pre-image.
            operation.needs_restore = 1;
            await updateFileSaveOperation(db, operation, 'replacing', { needsRestore: true });
            // A destination without a verified pre-image must never be replaced on a race.
            await storage.moveObject(stagingKey, targetKey, { overwrite: !!backupKey });
            await verifyWebDAVWrite(storage, targetKey, user.id, encodedContent);
            await updateFileSaveOperation(db, operation, 'replaced', { needsRestore: true });
        } else {
            if (contentBytes > 0) {
                const uploaded = await storage.upload(
                    blob, fileInfo.fileName, 'text/plain; charset=utf-8', user.id,
                    latestFile.folder_id || fileInfo.folder_id, { key: targetKey, overwrite: false }
                );
                if (uploaded.fileId !== targetKey) throw new Error('WebDAV adapter returned an unexpected object key');
                operation.upload_complete = 1;
                await verifyWebDAVWrite(storage, targetKey, user.id, encodedContent);
            } else {
                operation.upload_complete = 1;
            }
            await updateFileSaveOperation(db, operation, 'replaced');
        }

        commitAttempted = true;
        await commitFileSaveOperation(db, operation, latestFile, sourceId);
    } catch (error) {
        if (error && typeof error === 'object' && !error.operationId) error.operationId = operation.operation_id;
        if (commitAttempted) {
            try {
                const result = await readFileSaveOperationState(db, operation);
                if (result.committed) {
                    if (result.journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
                    return up;
                }
            } catch (statusError) {
                // A lost D1 response makes the commit outcome uncertain. Do not blindly undo
                // the remote side; leave the journal for recovery once the database is reachable.
                try {
                    await db.run(
                        `UPDATE file_save_operations SET lease_until = 0, last_error = ?, updated_at = ?
                         WHERE operation_id = ? AND lease_token = ?`,
                        [String(statusError.message || error.message).slice(0, 1000), Date.now(),
                            operation.operation_id, operation.lease_token]
                    );
                } catch (journalError) {
                    console.error('无法标记 WebDAV 保存事务待恢复:', journalError);
                }
                throw fileSaveError('保存结果暂时无法确认；请勿重复覆盖，刷新或稍后重试以完成恢复。', 503, error);
            }
        }

        try {
            const committed = await rollbackWebDAVSaveOperation(db, storage, operation, error);
            if (committed) return up;
        } catch (rollbackError) {
            console.error('WebDAV 保存回滚未完成，保留事务日志等待重试:', rollbackError);
            try {
                await updateFileSaveOperation(db, operation, 'rollback_pending', {
                    needsRestore: !!operation.needs_restore,
                    lastError: rollbackError.message,
                    leaseMs: 60 * 1000
                });
            } catch (journalError) {
                console.error('无法记录 WebDAV 保存回滚状态:', journalError);
            }
            throw fileSaveError(
                'WebDAV 保存未能确认完成，自动恢复仍在重试。请勿继续覆盖；原内容可在版本历史中检查。',
                503,
                error
            );
        }

        if (operation.restore_conflict) {
            throw fileSaveError(
                'WebDAV 目标在保存期间被其他操作创建或修改，未覆盖该对象；请重新同步后再试。',
                409,
                error
            );
        }
        if (error.status) throw error;
        throw fileSaveError(
            mode === 'mounted'
                ? 'WebDAV 保存校验未通过或写入失败，原文件已恢复。'
                : 'WebDAV 保存校验未通过或写入失败，原文件仍保持不变。',
            502,
            error
        );
    }

    try {
        const evicted = await versions.pruneVersions(db, latestFile.message_id, user.id);
        if (evicted.length > 0) recycleObjects(c, evicted, user.id);
    } catch (error) {
        console.warn('清理过期 WebDAV 保存版本失败，保留额外历史版本:', error.message);
    }
    return up;
}

async function saveImmutableStorageFileTransaction(c, {
    db, storage, fileInfo, oldFile, user, sourceId, storageType, blob, encodedContent, contentBytes,
    operationId: requestedOperationId, contentSha256: suppliedContentSha256
}) {
    const fileRow = await db.get(
        `SELECT id, message_id, fileName, file_id, size, date, folder_id, tg_message_id,
                thumb_file_id, storage_type, storage_id
         FROM files
         WHERE message_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL
         ORDER BY id LIMIT 1`,
        [fileInfo.message_id, user.id]
    );
    if (!fileRow) throw fileSaveError('文件不存在或已被删除，请刷新后重试。', 409);

    const activeKey = `file-save:${storageType}:${sourceId || 'default'}:${user.id}:${fileRow.id}`;
    await recoverPendingFileSaveOperations(c, db, activeKey);
    const latestFile = await db.get(
        `SELECT id, message_id, fileName, file_id, size, date, folder_id, tg_message_id,
                thumb_file_id, storage_type, storage_id
         FROM files WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
        [fileRow.id, user.id]
    );
    if (!latestFile) throw fileSaveError('文件已被删除，请刷新后重试。', 409);

    if (String(latestFile.file_id || '') !== String(oldFile.file_id || '')
        || Number(latestFile.size || 0) !== Number(oldFile.size || 0)
        || Number(latestFile.date || 0) !== Number(oldFile.date || 0)
        || Number(latestFile.folder_id) !== Number(fileInfo.folder_id)
        || String(latestFile.fileName || '') !== String(fileInfo.fileName || '')
        || String(latestFile.storage_id || '') !== String(oldFile.storage_id || '')
        || String(latestFile.storage_type || '') !== String(oldFile.storage_type || '')) {
        throw fileSaveError('文件已被其他操作修改，请重新加载后再保存。', 409);
    }

    const operationId = requestedOperationId || crypto.randomUUID();
    const newDate = Math.max(Date.now(), (Number(latestFile.date) || 0) + 1);
    const operationKey = contentBytes > 0 && storageType !== 'telegram'
        ? buildObjectKey(user.id, latestFile.folder_id || fileInfo.folder_id, fileInfo.fileName)
        : '';
    const contentSha256 = suppliedContentSha256 || await sha256Hex(encodedContent);
    const operation = {
        operation_id: operationId,
        active_key: activeKey,
        message_id: latestFile.message_id,
        user_id: user.id,
        file_row_id: latestFile.id,
        storage_id: sourceId,
        storage_type: storageType,
        mode: 'ordinary',
        state: 'preparing',
        needs_restore: 0,
        upload_complete: 0,
        old_file_id: latestFile.file_id || '',
        old_size: Number(latestFile.size) || 0,
        old_date: Number(latestFile.date) || 0,
        old_tg_message_id: latestFile.tg_message_id ?? null,
        old_thumb_file_id: latestFile.thumb_file_id ?? null,
        old_storage_id: latestFile.storage_id ?? null,
        old_storage_type: latestFile.storage_type ?? null,
        old_file_name: latestFile.fileName,
        old_folder_id: latestFile.folder_id,
        target_key: operationKey,
        staging_key: operationKey,
        backup_key: null,
        new_file_id: operationKey || null,
        new_thumb_file_id: null,
        new_tg_message_id: null,
        new_size: contentBytes,
        new_sha256: contentSha256,
        new_date: newDate,
        lease_token: crypto.randomUUID()
    };

    try {
        await insertFileSaveOperation(db, operation);
    } catch (error) {
        if (error.status) throw error;
        try {
            const journal = await db.get(
                'SELECT state, lease_token FROM file_save_operations WHERE operation_id = ?',
                [operation.operation_id]
            );
            if (journal?.lease_token === operation.lease_token) {
                operation.state = journal.state;
                await markFileSaveOperationTerminal(db, operation, 'rolled_back', error.message);
            }
        } catch (statusError) {
            throw fileSaveError('保存事务日志结果暂时无法确认；文件内容尚未写入，请稍后重试。', 503, statusError);
        }
        throw fileSaveError('无法创建保存事务日志；文件内容尚未写入，请稍后重试。', 503, error);
    }

    let up = { fileId: operationKey, thumbId: null, tgMessageId: null, date: newDate, operationId };
    let uploadAttempted = false;
    let uploadReturned = false;
    let commitAttempted = false;
    const makeResponse = async () => {
        up.date = newDate;
        up.etag = await fileEtag({
            ...latestFile,
            file_id: up.fileId || '',
            thumb_file_id: up.thumbId || null,
            tg_message_id: up.tgMessageId || null,
            size: contentBytes,
            date: newDate,
            storage_type: storageType,
            storage_id: sourceId
        });
        return up;
    };
    const markPending = async (error) => {
        try {
            await updateFileSaveOperation(db, operation, 'rollback_pending', {
                needsRestore: false,
                lastError: error?.message || String(error || '保存结果待恢复'),
                leaseMs: 60 * 1000
            });
        } catch (journalError) {
            console.error(`${storageType} 保存事务待恢复状态无法记录:`, journalError);
        }
    };

    try {
        if (contentBytes > 0) {
            await updateFileSaveOperation(db, operation, 'uploading', { needsRestore: false });
            uploadAttempted = true;
            const uploaded = storageType === 'telegram'
                ? await storage.upload(blob, fileInfo.fileName, 'text/plain; charset=utf-8', user.id,
                    latestFile.folder_id || fileInfo.folder_id, { operationId })
                : await storage.upload(blob, fileInfo.fileName, 'text/plain; charset=utf-8', user.id,
                    latestFile.folder_id || fileInfo.folder_id, { key: operationKey, overwrite: false, operationId });
            uploadReturned = true;
            up = {
                ...uploaded,
                fileId: uploaded?.fileId || '',
                thumbId: uploaded?.thumbId || null,
                tgMessageId: uploaded?.tgMessageId ?? null,
                date: newDate
            };
            operation.new_file_id = up.fileId || null;
            operation.target_key = up.fileId || operation.target_key || '';
            operation.new_thumb_file_id = up.thumbId;
            operation.new_tg_message_id = up.tgMessageId;
            operation.upload_complete = 1;
            if (storageType !== 'telegram' && up.fileId !== operationKey) {
                throw new Error(`${storageType} adapter returned an unexpected object key`);
            }
            if (storageType === 'telegram' && (!up.fileId || up.tgMessageId == null)) {
                throw new Error('Telegram 上传响应缺少可验证的文件或消息 ID');
            }
            await updateFileSaveOperation(db, operation, 'staged', { needsRestore: false });
            const matches = await webDAVObjectMatchesDigest(
                storage, up.fileId, user.id, contentBytes, contentSha256
            );
            if (!matches) throw new Error(`${storageType} read-back bytes do not match the submitted content`);
        } else {
            up.fileId = '';
            operation.new_file_id = '';
            operation.upload_complete = 1;
            await updateFileSaveOperation(db, operation, 'staged', { needsRestore: false });
        }

        await makeResponse();
        await updateFileSaveOperation(db, operation, 'replaced', { needsRestore: false });
        commitAttempted = true;
        await commitFileSaveOperation(db, operation, latestFile, sourceId);
    } catch (error) {
        if (error && typeof error === 'object' && !error.operationId) error.operationId = operation.operation_id;
        if (commitAttempted) {
            try {
                const result = await readFileSaveOperationState(db, operation);
                if (result.committed) {
                    if (result.journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
                    return await makeResponse();
                }
            } catch (statusError) {
                try {
                    await db.run(
                        `UPDATE file_save_operations SET lease_until = 0, last_error = ?, updated_at = ?
                         WHERE operation_id = ? AND lease_token = ?`,
                        [String(statusError.message || error.message).slice(0, 1000), Date.now(),
                            operation.operation_id, operation.lease_token]
                    );
                } catch (journalError) {
                    console.error('无法标记保存事务结果待恢复:', journalError);
                }
                throw fileSaveError('保存结果暂时无法确认；请刷新或稍后重试以完成恢复。', 503, error);
            }
        }

        if (storageType === 'telegram' && uploadAttempted && operation.new_tg_message_id == null) {
            try {
                await markFileSaveOperationTerminal(db, operation, 'uncertain',
                    'Telegram 上传结果没有可用消息 ID；原文件仍有效，远端可能有孤立消息，需人工检查。');
            } catch (journalError) {
                console.error('无法记录 Telegram 上传结果不确定状态:', journalError);
            }
            throw fileSaveError(
                'Telegram 上传结果无法确认；原文件保持不变，但远端可能已产生孤立消息，请检查 Telegram 存储后再重试。',
                503,
                error
            );
        }

        let remoteExists = false;
        let remoteMatches = contentBytes === 0;
        let inspectionError = null;
        if (uploadAttempted && contentBytes > 0) {
            try {
                const candidateKey = storageType === 'telegram'
                    ? (operation.new_file_id || up.fileId)
                    : operationKey;
                if (storageType === 'telegram' && operation.new_tg_message_id != null && !candidateKey) {
                    remoteExists = true;
                    remoteMatches = false;
                } else if (candidateKey) {
                    const metadata = storageType === 'telegram' ? null : await storage.head(candidateKey);
                    remoteExists = storageType === 'telegram' ? true : !!metadata;
                    if (remoteExists) {
                        remoteMatches = await webDAVObjectMatchesDigest(
                            storage, candidateKey, user.id, contentBytes, contentSha256, metadata
                        );
                    }
                    if (remoteMatches) {
                        operation.new_file_id = candidateKey;
                        operation.target_key = candidateKey;
                        operation.new_thumb_file_id = up.thumbId || null;
                        operation.new_tg_message_id = up.tgMessageId ?? null;
                        operation.upload_complete = 1;
                        if (!['staged', 'replaced'].includes(operation.state)) {
                            await updateFileSaveOperation(db, operation, 'staged', { needsRestore: false });
                        }
                        if (operation.state !== 'replaced') {
                            await updateFileSaveOperation(db, operation, 'replaced', { needsRestore: false });
                        }
                        const retryCommit = async () => {
                            try {
                                await commitFileSaveOperation(db, operation, latestFile, sourceId);
                                return true;
                            } catch (commitError) {
                                const result = await readFileSaveOperationState(db, operation);
                                if (result.committed) {
                                    if (result.journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
                                    return true;
                                }
                                throw commitError;
                            }
                        };
                        commitAttempted = true;
                        if (await retryCommit()) return await makeResponse();
                    }
                }
            } catch (recoverError) {
                inspectionError = recoverError;
            }
        }

        if (inspectionError) {
            await markPending(db, inspectionError);
            throw fileSaveError(
                '保存结果暂时无法确认；原文件仍保持有效，自动恢复会重试。',
                503,
                inspectionError
            );
        }

        if (remoteMatches && contentBytes === 0) {
            operation.upload_complete = 1;
            operation.new_file_id = '';
            try {
                if (!['staged', 'replaced'].includes(operation.state)) {
                    await updateFileSaveOperation(db, operation, 'staged', { needsRestore: false });
                }
                if (operation.state !== 'replaced') {
                    await updateFileSaveOperation(db, operation, 'replaced', { needsRestore: false });
                }
                commitAttempted = true;
                await commitFileSaveOperation(db, operation, latestFile, sourceId);
                return await makeResponse();
            } catch (commitError) {
                try {
                    const result = await readFileSaveOperationState(db, operation);
                    if (result.committed) {
                        if (result.journal?.state !== 'committed') await markDetectedFileSaveCommitted(db, operation);
                        return await makeResponse();
                    }
                } catch (statusError) {
                    await markPending(db, statusError);
                    throw fileSaveError('保存结果暂时无法确认；请刷新或稍后重试以完成恢复。', 503, statusError);
                }
                error = commitError;
            }
        }

        if (remoteExists && remoteMatches && commitAttempted) {
            const result = await readFileSaveOperationState(db, operation).catch(() => null);
            if (result?.committed) return await makeResponse();
        }

        if (remoteExists && !remoteMatches && !uploadReturned) {
            operation.restore_conflict = true;
        }
        if (remoteExists && (uploadReturned || operation.upload_complete)) {
            try {
                await deletePendingSaveObject(storage, operation,
                    storageType === 'telegram' ? (operation.new_file_id || up.fileId) : operationKey);
            } catch (cleanupError) {
                await markPending(db, cleanupError);
                throw fileSaveError(
                    '保存未提交且新对象清理暂未完成；原文件仍保持有效，系统会重试清理。',
                    503,
                    cleanupError
                );
            }
        }

        try {
            await markFileSaveOperationTerminal(db, operation, 'rolled_back', operation.restore_conflict
                ? '新对象键已存在且内容不属于本次保存；为避免删除其他对象，保留远端内容。'
                : (error?.message || null));
        } catch (journalError) {
            await markPending(db, journalError);
            throw fileSaveError('保存未提交；事务日志清理等待重试。', 503, journalError);
        }

        if (error.status) throw error;
        if (operation.restore_conflict) {
            throw fileSaveError('存储对象键发生冲突，未覆盖或删除远端对象；原文件保持不变，请重试。', 409, error);
        }
        throw fileSaveError(`${storageType} 保存校验未通过或写入失败，原文件仍保持不变。`, 502, error);
    }

    try {
        const evicted = await versions.pruneVersions(db, latestFile.message_id, user.id);
        if (evicted.length > 0) recycleObjects(c, evicted, user.id);
    } catch (error) {
        console.warn(`清理过期 ${storageType} 保存版本失败，保留额外历史版本:`, error.message);
    }
    return up;
}

function resolveStoredSourceId(file, config, multiSource) {
    if (file?.storage_id) return file.storage_id;
    if (!multiSource) return null;

    // Mirror resolveStorageForFile for legacy rows without storage_id. Do not assume the
    // current upload's target is where an older untagged object lives, especially when
    // multiple Telegram sources point at different chats.
    const defaultId = defaultStorageId(config);
    const sameType = file?.storage_type && file.storage_type !== 'imported'
        ? listStorages(config).filter(source => source.type === file.storage_type)
        : [];
    const preferred = sameType.find(source => String(source.id) === String(defaultId)) || sameType[0];
    return preferred?.id || defaultId || null;
}

async function deleteTelegramOverwriteHistory(db, storage, userId, currentFile, versionRows, currentVersionId = null) {
    const currentMessageId = currentFile?.tg_message_id;
    const historicalMessageIds = new Map();
    for (const version of versionRows || []) {
        const messageId = version.tg_message_id;
        if (messageId === null || messageId === undefined) continue;
        if (currentMessageId !== null && currentMessageId !== undefined
            && String(messageId) === String(currentMessageId)) continue;
        historicalMessageIds.set(String(messageId), messageId);
    }

    // Remove chat messages, but preserve file_versions.file_id so old content remains
    // downloadable/restorable. Null the deleted message IDs to avoid treating archived
    // versions as live chat messages when they are restored or later removed.
    if (historicalMessageIds.size) {
        await storage.remove([...historicalMessageIds.values()].map(tg_message_id => ({ tg_message_id })), [], userId);
        for (const version of versionRows || []) {
            if (!historicalMessageIds.has(String(version.tg_message_id))) continue;
            try {
                await versions.clearVersionTelegramMessageId(db, version.id, userId);
            } catch (error) {
                console.error('清除已删除 Telegram 历史消息编号失败:', error);
            }
        }
    }

    if (currentMessageId !== null && currentMessageId !== undefined) {
        // This archive row is newly created for the current file. Clear its chat ID before
        // deletion so a failed Telegram request can be rolled back without losing the active ID.
        if (currentVersionId) {
            try {
                await versions.clearVersionTelegramMessageId(db, currentVersionId, userId);
            } catch (error) {
                console.error('清除 Telegram 当前版本消息编号失败:', error);
            }
        }
        await storage.remove([{ tg_message_id: currentMessageId }], [], userId);
        for (const version of versionRows || []) {
            if (version.tg_message_id === null || version.tg_message_id === undefined
                || String(version.tg_message_id) !== String(currentMessageId)) continue;
            try {
                await versions.clearVersionTelegramMessageId(db, version.id, userId);
            } catch (error) {
                console.error('清除已删除 Telegram 版本消息编号失败:', error);
            }
        }
    }
}

/**
 * 源级配额检查（①）：只有配置了 storages 且该源设了 quotaBytes 时才生效。
 * 返回 null 表示通过；返回字符串表示拒绝原因。
 */
async function sourceQuotaError(c, sourceId, incomingBytes) {
    if (!sourceId || !(incomingBytes > 0)) return null;
    const config = c.get('config') || {};
    if (!Array.isArray(config.storages) || config.storages.length === 0) return null;
    const source = findStorage(config, sourceId);
    if (!source) return null;
    const max = Number(source.quotaBytes) || 0;
    if (max <= 0) return null; // 未设上限 = 不限
    const fallbackId = defaultStorageId(config);
    const { allowed, used } = await data.checkSourceQuota(c.get('db'), sourceId, incomingBytes, max, fallbackId);
    if (allowed) return null;
    const fmt = (bytes) => {
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let n = Number(bytes) || 0;
        let i = 0;
        while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
        return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
    };
    return `存储源「${source.name || sourceId}」空间不足：已用 ${fmt(used)} / 上限 ${fmt(max)}`;
}

// 记录类开关（默认关闭）：见 src/config.js 的 RECORDING_FLAGS。
// 审计日志与操作记录共用 audit_logs 表，任一方开启就保持写入；两个都关才停写。
function auditEnabled(c) {
    const config = c.get('config') || {};
    return config.auditLogEnabled === true || config.operationLogEnabled === true;
}

function metricsEnabled(c) {
    const config = c.get('config') || {};
    return config.metricsEnabled === true;
}

// views 限定这条日志归哪个视图：只关掉其中一个开关时，不写「另一个视图看不到、却白占一行」的记录。
// 例如关闭「审计日志」时，这条 resting 记录只对「操作记录」有意义 —— 而此刻恰好也要清空它。
function audit(c, action, { userId = null, target = null, detail = null, views = null } = {}) {
    const db = c.get('db');
    if (!db) return;
    const config = c.get('config') || {};
    const allowed = views
        ? views.some(view => config[view] === true)
        : auditEnabled(c);
    if (!allowed) return;
    c.executionCtx.waitUntil(logAudit(db, { userId, action, target, detail, ip: clientIp(c) }).catch(() => {}));
}

function recordUsage(c, userId, metric, bytes = 0, count = 1) {
    const db = c.get('db');
    if (!db || !userId || !metricsEnabled(c)) return;
    c.executionCtx.waitUntil(recordMetric(db, userId, metric, { count, bytes }).catch(() => {}));
}

// 记录“最近访问”。所有会打开文件的入口都必须调用它（预览 / 下载 / 直链 / 在线编辑），
// 否则只有点过“预览”的文件才会出现在“最近”视图里。
// - 只负责 last_opened_at，下载用量仍由各路由自己按 Range 规则统计
// - Range 分段请求（音视频拖动、断点续传）不算一次新的访问；bytes=0- 等同于完整读取
// - 同一请求内对同一个文件只写一次
function markOpened(c, file) {
    const db = c.get('db');
    const user = c.get('user');
    if (!db || !user || !file || !file.message_id) return;
    const range = c.req.header('range');
    if (range && !/^bytes=0-\s*$/.test(range)) return;

    // 同一请求内对同一个文件只写一次
    let opened = c.get('openedFiles');
    if (!opened) {
        opened = new Set();
        c.set('openedFiles', opened);
    }
    if (opened.has(file.message_id)) return;
    opened.add(file.message_id);

    c.executionCtx.waitUntil(data.markFileOpened(db, file.message_id, user.id).catch(() => {}));
}

// 静态资源路径：带扩展名、且不属于 API / WebDAV / 分享 / 下载等动态路由
function isStaticAssetPath(path) {
    if (/^\/(api|dav|share|download|upload)(\/|$)/.test(path)) return false;
    return /\.(js|css|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot|map)$/.test(path);
}

// =================================================================================
// [重构] 系统自动维护任务 (数据库迁移 & WebDAV 推送)
// =================================================================================

async function executeSystemTasks(c, force = false) {
    try {
        const kv = c.env.CONFIG_KV;
        const kvKey = 'system_deployed_version';

        // 检查版本号，决定是否执行维护任务
        if (!force) {
            const lastVersion = await kv.get(kvKey);
            if (lastVersion === DEPLOY_VERSION) {
                return { success: true, skipped: true };
            }
        }

        console.log(`[System] 检测到新版本/强制执行 (${DEPLOY_VERSION})，开始数据库迁移...`);

        // 自动执行数据库迁移（建表 / 补列 / 建索引）
        const db = c.get('db');
        if (db) {
            await db.initDB();
            console.log('[System] 数据库自动迁移完成');
        }

        // 更新 KV 中的版本号，标记任务完成
        await kv.put(kvKey, DEPLOY_VERSION);
        return { success: true };

    } catch (e) {
        console.error('[System] 维护任务异常:', e);
        return { success: false, message: e.message };
    }
}

// =================================================================================
// 1. 全局错误处理
// =================================================================================
app.onError((err, c) => {
    const requestId = (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : String(Date.now())).slice(0, 8);
    console.error(`❌ [FATAL ${requestId}]`, err);

    const isApi = c.req.path.startsWith('/api') || (c.req.header('accept') || '').includes('json');
    const isSchemaError = err && typeof err.message === 'string' && err.message.includes('no such column');

    if (isApi) {
        return c.json({
            success: false,
            message: isSchemaError ? '数据库结构不匹配，请联系管理员执行数据库迁移。' : '服务器内部错误',
            requestId
        }, 500);
    }

    return c.text(`❌ 系统错误（请求号 ${requestId}），请稍后重试或联系管理员。`, 500);
});

// =================================================================================
// 安全响应头 + 跨站请求防护
// =================================================================================
function parseHttpOrigin(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol)
            || url.origin === 'null'
            || url.username || url.password
            || url.pathname !== '/' || url.search || url.hash) return null;
        return url.origin;
    } catch (e) {
        return null;
    }
}

function isSameOriginRequest(c) {
    const requestUrl = new URL(c.req.url);
    const hasOrigin = c.req.raw.headers.has('origin');
    const origin = c.req.header('origin');
    const secFetchSite = (c.req.header('sec-fetch-site') || '').trim().toLowerCase();

    if (hasOrigin) {
        // An opaque document origin is serialized as "null". Accept it only when browser Fetch
        // Metadata independently identifies the request as same-origin; same-site/none are not enough.
        if (typeof origin === 'string' && origin.trim().toLowerCase() === 'null') {
            return secFetchSite === 'same-origin';
        }
        // Origin is an origin, not merely a hostname: scheme and non-default port are security
        // boundaries. Malformed origins must not fall back to Fetch Metadata.
        if (parseHttpOrigin(origin) !== requestUrl.origin) return false;
        return !secFetchSite || secFetchSite === 'same-origin' || secFetchSite === 'none';
    }

    // Browsers generate Fetch Metadata; same-site is deliberately insufficient because sibling
    // subdomains and different ports are still cross-origin. Missing both headers is rejected for
    // cookie-authenticated APIs. The Basic-auth DAV protocol is kept usable by non-browser clients.
    if (secFetchSite) return secFetchSite === 'same-origin' || secFetchSite === 'none';
    return requestUrl.pathname === '/dav' || requestUrl.pathname.startsWith('/dav/');
}

// 预签名直传 / 直链：浏览器需要直接连接 S3 兼容后端。
// CSP 的 connect-src 只放行已配置的 S3 endpoint 源，不整体放开 https:。
function presignConnectSources(config) {
    const raw = config && config.s3 && config.s3.endpoint;
    if (!raw || typeof raw !== 'string') return '';
    try {
        const url = new URL(raw);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
        return ` ${url.origin}`;
    } catch (e) {
        return '';
    }
}

app.use('*', async (c, next) => {
    // 对写操作做 Origin 校验（Cookie 已设置 SameSite=Lax，这里再加一层）
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !isSameOriginRequest(c)) {
        console.warn('[CSRF] rejected:', {
            origin: c.req.header('origin'),
            host: c.req.header('host'),
            forwardedHost: c.req.header('x-forwarded-host'),
            secFetchSite: c.req.header('sec-fetch-site'),
            url: c.req.url
        });
        return c.json({ success: false, message: '跨站请求被拒绝' }, 403);
    }

    await next();

    const headers = c.res.headers;
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');

    // 在线预览（PDF 等）需要在同源 iframe 中展示：仅对预览路由放开同源嵌入，
    // 其余页面仍然禁止被任何站点嵌入。
    const requestPath = new URL(c.req.url).pathname;
    const sharePreview = /^\/share\/preview\//.test(requestPath);
    const previewEmbed = /^\/(api\/file\/preview|share\/preview)\//.test(requestPath);
    headers.set('X-Frame-Options', previewEmbed ? 'SAMEORIGIN' : 'DENY');
    // initMiddleware 在本中间件之后执行，这里才能读到已加载的配置
    const connectSrc = `'self'${presignConnectSources(c.get('config'))}`;
    headers.set(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
        `script-src ${sharePreview ? "'none'" : "'self'"}; connect-src ${connectSrc}; font-src 'self'; object-src 'none'; ` +
        `base-uri 'none'; frame-ancestors ${previewEmbed ? "'self'" : "'none'"}; form-action 'self'`
    );
});

// =================================================================================
// 解锁凭证 / 限流辅助
// =================================================================================
const FOLDER_AUTH_TTL_MS = 24 * 60 * 60 * 1000;
const SHARE_AUTH_TTL_MS = 60 * 60 * 1000;

const rateLimitBuckets = new Map();

function rateLimit(key, limit = 10, windowMs = 10 * 60 * 1000) {
    const now = Date.now();
    const record = rateLimitBuckets.get(key);

    if (!record || now - record.start > windowMs) {
        rateLimitBuckets.set(key, { start: now, count: 1 });
        if (rateLimitBuckets.size > 5000) {
            for (const [k, v] of rateLimitBuckets) {
                if (now - v.start > windowMs) rateLimitBuckets.delete(k);
            }
        }
        return true;
    }

    record.count += 1;
    return record.count <= limit;
}

function clientIp(c) {
    return c.req.header('cf-connecting-ip')
        || (c.req.header('x-forwarded-for') || '').split(',')[0].trim()
        || 'unknown';
}

function folderAuthCookieName(folderId) {
    return `folder_auth_${folderId}`;
}

function isShareUnlocked(c, token) {
    return verifySignedToken(`share:${token}`, getCookie(c, `share_auth_${token}`));
}

/**
 * 统一“锁定路径”访问控制：找到最近的已锁祖先，并校验针对该祖先的签名凭证。
 * 这修复了旧实现“判断祖先后锁、却用子目录 ID 取 Cookie”的键错位问题。
 */
async function getFolderAccess(c, db, folderId, userId) {
    if (userHasPermission(c, 'passwordBypass') && Number(userId) === Number(c.get('user')?.id)) {
        return { allowed: true, locked: null, bypassed: true };
    }
    const locked = await data.findLockedAncestor(db, folderId, userId);
    if (!locked) return { allowed: true, locked: null };

    const cookie = getCookie(c, folderAuthCookieName(locked.id));
    const unlocked = verifySignedToken(`folder:${userId}:${locked.id}`, cookie);
    return { allowed: unlocked, locked };
}

// =================================================================================
// 定时维护：Pages 不支持 scheduled，因此在请求驱动的路径上做“每天最多一次”的清理。
// 同时保留 scheduled 处理函数供 Worker 部署 / Cron Trigger 使用。
// =================================================================================
let maintenanceCheckedAt = 0;

async function runMaintenance(c, { force = false } = {}) {
    const kv = c.env.CONFIG_KV;
    const kvKey = 'last_maintenance_at';

    if (!force) {
        // 每个 isolate 每小时最多检查一次 KV
        if (Date.now() - maintenanceCheckedAt < 60 * 60 * 1000) return null;
        maintenanceCheckedAt = Date.now();

        const last = parseInt(await kv.get(kvKey), 10) || 0;
        if (Date.now() - last < 24 * 60 * 60 * 1000) return null;
    }

    const db = c.get('db');
    if (!db) return null;

    const result = { tokens: false, trash: false, audit: false, metrics: false, shares: false };

    try {
        await data.cleanupExpiredTokens(db);
        result.tokens = true;
    } catch (e) {
        console.error('[Maintenance] Token 清理失败:', e);
    }

    try {
        const config = c.get('config') || {};
        if (config.storageMode || defaultStorageId(config)) {
            let storage = c.get('storage');
            if (!storage) storage = initStorage(config, c.env);
            const retentionDays = Number(c.env.TRASH_RETENTION_DAYS) > 0 ? Number(c.env.TRASH_RETENTION_DAYS) : 30;
            // 全局挂载回收站必须先按共享路径删除一次，并清掉所有别名镜像，
            // 否则逐用户清理会留下其他用户仍可见的悬空条目。
            await purgeExpiredMountedWebDAVTrash(c, Date.now() - retentionDays * 24 * 60 * 60 * 1000);
            // 切换过存储后端时，回收站里的旧对象要交给原来的后端回收
            const resolveStorage = (row) => resolveStorageForFile(row, config, c.env, storage);
            await data.cleanupTrash(db, storage, retentionDays, resolveStorage);
            result.trash = true;
        }
    } catch (e) {
        console.error('[Maintenance] 回收站清理失败:', e);
    }

    try {
        await cleanupAuditLogs(db, 90);
        result.audit = true;
    } catch (e) {
        console.error('[Maintenance] 审计日志清理失败:', e);
    }

    try {
        await cleanupMetrics(db, 180);
        result.metrics = true;
    } catch (e) {
        console.error('[Maintenance] 用量统计清理失败:', e);
    }

    try {
        // 过期超过 7 天的分享链接（用尽但未过期的链接保留，方便用户在 /shares 里查看）
        await db.run(
            `DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at < ?`,
            [Date.now() - 7 * 24 * 60 * 60 * 1000]
        );
        result.shares = true;
    } catch (e) {
        console.error('[Maintenance] 分享链接清理失败:', e);
    }

    await kv.put(kvKey, String(Date.now()));
    console.log('[Maintenance] 清理完成', result);
    return result;
}

// =================================================================================
// 2. 静态页面路由
// =================================================================================
// 首次访问（含拖拽部署后的直接打开）：还没管理员时先引导到 /setup，避免用户卡在登录页。
// /login 这类静态页路由注册在 initMiddleware 之前，这里可能拿不到 c.get('db')，需要自己兜住。
async function isUninstalled(c) {
    try {
        if (!c.env.DB) return false;
        // 全新部署时 users 表还不存在：用带缓存的 ensureSchema 建表，避免拖慢每个请求
        const db = await ensureSchema(c, c.get('db') || new Database(c.env.DB));
        return !(await findAdmin(db));
    } catch (e) {
        // 全新数据库还没有 users 表，这时同样属于“未初始化”
        if (/no such table/i.test(e.message)) return true;
        console.warn('[Setup] 检查初始化状态失败:', e.message);
        return false;
    }
}

const redirectToSetupIfUninstalled = async (c, next) => {
    if (await isUninstalled(c)) return c.redirect('/setup');
    return await next();
};
// /setup 之前的路由就要判断“有没有管理员”，因此把建表做成每实例一次、
// 结果缓存在 KV（而不是每个请求都跑一遍 CREATE TABLE IF NOT EXISTS）。
//
// 关键：缓存值必须带上结构版本号。以前只存一个时间戳，导致升级后再加了新列也
// 永远不会补——老部署会直接报「no such column」。现在版本号一变就会重跑迁移。
const SCHEMA_VERSION = '16';
const schemaInitByBinding = new WeakMap();
async function ensureSchema(c, db) {
    const binding = c.env && c.env.DB;
    const cacheable = binding && (typeof binding === 'object' || typeof binding === 'function');
    const existing = cacheable ? schemaInitByBinding.get(binding) : null;
    if (existing) {
        await existing;
        return db;
    }

    const initialization = (async () => {
        const kv = c.env.CONFIG_KV;
        const key = 'schema_ready_v1';
        if (kv) {
            try {
                const cached = await kv.get(key);
                if (cached && String(cached).startsWith(`v${SCHEMA_VERSION}:`)) return;
            } catch (e) { /* KV 不可用时退化为直接建表 */ }
        }

        // 不要临时覆盖全局 console.log：并发冷启动请求会互相覆盖/恢复 logger，
        // 甚至把它永久留成 no-op。只静默这一次数据库初始化自身的普通日志。
        await db.initDB({ silent: true });
        // 全局挂载迁移的目录别名属于业务数据，随 schema 升级/首次安装补齐；
        // 新用户和新挂载点会在各自创建流程中单独补齐。
        await data.ensureGlobalMountAliasesForAllUsers(db);
        if (kv) {
            try { await kv.put(key, `v${SCHEMA_VERSION}:${Date.now()}`); } catch (e) { /* 忽略 */ }
        }
    })();
    if (cacheable) schemaInitByBinding.set(binding, initialization);

    try {
        await initialization;
        return db;
    } catch (e) {
        if (cacheable && schemaInitByBinding.get(binding) === initialization) {
            schemaInitByBinding.delete(binding);
        }
        throw e;
    }
}

// Public entry pages intentionally remain available when the database is unavailable; setup/login
// perform their own guarded state checks. Private application pages are registered after auth below.
app.get('/login', redirectToSetupIfUninstalled, c => servePage(c, 'login.html'));
app.get('/register', c => servePage(c, 'register.html'));

// =================================================================================
// 3. 环境初始化中间件
// =================================================================================
const initMiddleware = async (c, next) => {
    const path = new URL(c.req.url).pathname;

    if (isStaticAssetPath(path)) {
        return await next();
    }

    try {
        // 绑定缺失时给出可操作的自助修复页（网页拖拽部署后最常遇到）
        const missing = [];
        if (!c.env.DB) missing.push({ binding: 'DB', what: 'D1 数据库' });
        if (!c.env.CONFIG_KV) missing.push({ binding: 'CONFIG_KV', what: 'KV 命名空间' });
        if (missing.length) {
            const message = `缺少绑定：${missing.map(m => `${m.binding} (${m.what})`).join('、')}`;
            if (path.startsWith('/api')) return c.json({ success: false, message, missing: missing.map(m => m.binding) }, 500);
            const wantsHtml = (c.req.header('accept') || '').includes('text/html');
            const res = wantsHtml
                ? c.html(missingBindingsPage(missing), 503)
                : c.text(`${message}\n\n请在 Pages 项目 Settings → Bindings 里添加后 Redeploy，` +
                    `或在仓库里执行 \`npm run deploy:pages\` 自动完成。`, 503);
            res.headers.set('Cache-Control', 'no-store');
            return res;
        }

        // 会话密钥：优先用 SESSION_SECRET；未配置时自动在 CONFIG_KV 里生成并复用，
        // 这样拖拽部署后无需任何手动配置即可启动（不共用内置默认密钥）。
        const secret = await resolveSessionSecret(c.env);
        if (!secret || String(secret).length < 16) {
            const hint = '无法确定会话密钥：请配置 SESSION_SECRET（至少 16 字符），并确认 CONFIG_KV 绑定可用。';
            if (path.startsWith('/api')) return c.json({ success: false, message: hint }, 500);
            return c.text(hint, 500);
        }

        initCrypto(secret);
        const diagnosticsFlag = String(c.env.D1_READ_DIAGNOSTICS || '').toLowerCase();
        const diagnosticsEnabled = ['1', 'true', 'on'].includes(diagnosticsFlag);
        const routeFamily = `/${path.split('/').filter(Boolean).slice(0, 2).join('/')}` || '/';
        c.set('db', new Database(c.env.DB, diagnosticsEnabled ? {
            enabled: true,
            method: c.req.method,
            route: routeFamily
        } : null));
        c.set('configManager', new ConfigManager(c.env.CONFIG_KV));
        // 每次请求都要确认结构是最新的（内部按 KV 标记短路，正常情况只是一次 KV 读）。
        // 以前只有 /setup 那条路径会迁移，升级后新增的列永远不会被补上。
        await ensureSchema(c, c.get('db'));

        const config = await c.get('configManager').load();
        c.set('config', config);

        if (!path.startsWith('/setup')) {
            c.executionCtx.waitUntil((async () => {
                try {
                    await executeSystemTasks(c);
                    await recoverPendingFileSaveOperations(c, c.get('db'));
                    await runMaintenance(c);
                } catch (e) {
                    console.error('[Background] 维护任务失败:', e);
                }
            })());
        }

        // 默认存储：多源取 defaultStorageId，旧配置取 storageMode
        try {
            const id = defaultStorageId(config);
            if (id) {
                c.set('storage', getStorageById(id, config, c.env));
                c.set('storageId', id);
                c.set('storageError', null);
            } else {
                c.set('storage', null);
                c.set('storageId', null);
                c.set('storageError', listStorages(config).length
                    ? '没有已启用的默认存储源，请在管理后台启用一个存储源。'
                    : '尚未配置存储源，请先在管理后台添加存储源。');
            }
        } catch (storageErr) {
            console.warn("⚠️ 存储初始化警告:", storageErr.message);
            c.set('storage', null);
            c.set('storageId', null);
            c.set('storageError', safeStorageInitializationMessage(storageErr));
        }
        try {
            await next();
        } finally {
            c.get('db')?.flushDiagnostics?.();
        }
        if (!path.startsWith('/setup') && !path.startsWith('/api/admin/backups')) {
            c.executionCtx.waitUntil(maybeRunAutomaticBackup({ db: c.get('db'), env: c.env }).catch(error => {
                console.error('[Backup] 自动备份检查失败:', error);
            }));
        }
    } catch (e) { throw e; }
};
// 静态资源缓存头：带 ?v=<内容指纹> 的可长缓存（见 versionAssetRefs）
app.use('*', async (c, next) => {
    await next();
    const path = new URL(c.req.url).pathname;
    if (!isStaticAssetPath(path) || !c.res || c.res.status !== 200) return;
    try {
        const res = new Response(c.res.body, { status: c.res.status, headers: new Headers(c.res.headers) });
        if (c.req.query('v')) res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
        else if (!res.headers.has('Cache-Control')) res.headers.set('Cache-Control', 'public, max-age=3600');
        c.res = res;
    } catch (e) { /* 头不可写时忽略 */ }
});

app.use('*', initMiddleware);

// Share bodies may be stored by the user's private cache, but every reuse must revalidate.
// sendFile's ETag is derived from the current file metadata and changes on save/overwrite.
const SHARE_REVALIDATE_CACHE_CONTROL = 'private, no-cache, must-revalidate';

// Public share pages still require initialized storage/database context, but not a signed-in user.
app.get('/share/view/:type/:token', async (c) => {
    if (c.req.param('type') === 'file') {
        const token = c.req.param('token');
        try {
            const loaded = await loadSharedFile(c, token, undefined);
            if (!loaded.error) {
                const { share, item, file } = loaded;
                const unlocked = !share.password || isShareUnlocked(c, token);
                if (unlocked && typeof file.mimetype === 'string' && file.mimetype.startsWith('text/')) {
                    return await sendFile(c, file, {
                        inline: true,
                        contentType: 'text/plain; charset=utf-8',
                        cacheControl: SHARE_REVALIDATE_CACHE_CONTROL,
                        userId: item.user_id
                    });
                }
            }
        } catch (e) {
            // 读取失败时回退到分享页，由页面给出错误提示
            console.warn('纯文本分享直出失败，回退到分享页:', e.message);
        }
    }
    return servePage(c, 'share.html');
});
app.get('/share/view/:token', (c) => {
    return servePage(c, 'share.html');
});

// =================================================================================
// 4. 认证中间件
// =================================================================================
const STORAGE_READ_API_ROUTES = Object.freeze([
    ['GET', /^\/api\/folder\/[^/]+$/],
    ['POST', /^\/api\/folder\/auth$/],
    ['GET', /^\/api\/folders$/],
    ['POST', /^\/api\/file\/check$/],
    ['GET', /^\/download\/proxy\/[^/]+$/],
    ['GET', /^\/api\/file\/preview\/[^/]+$/],
    ['GET', /^\/api\/thumbnail\/[^/]+$/],
    ['GET', /^\/api\/trash$/],
    ['POST', /^\/api\/trash\/check$/],
    ['GET', /^\/api\/search$/],
    ['GET', /^\/api\/shares$/],
    ['POST', /^\/api\/share\/create$/],
    ['POST', /^\/api\/item\/meta$/],
    ['GET', /^\/api\/items\/(?:starred|recent|tag)$/],
    ['GET', /^\/api\/tags$/],
    ['GET', /^\/api\/file\/versions$/],
    ['GET', /^\/api\/file\/version\/download$/],
    ['GET', /^\/api\/file\/presign\/[^/]+$/]
]);

const requiresStorageRead = (method, path) => {
    const requestMethod = method.toUpperCase();
    return STORAGE_READ_API_ROUTES.some(([routeMethod, pattern]) =>
        (requestMethod === routeMethod || (requestMethod === 'HEAD' && routeMethod === 'GET')) && pattern.test(path)
    );
};

const authMiddleware = async (c, next) => {
    const url = new URL(c.req.url);
    const path = url.pathname;
    if (isStaticAssetPath(path)) return await next();

    // /dav 使用 HTTP Basic 自行认证（供系统文件管理器、rclone 等客户端挂载）
    const publicPaths = ['/login', '/register', '/setup', '/logout', '/api/public', '/share', '/dav'];
    if (publicPaths.some(p => path === p || path.startsWith(p + '/'))) return await next();

    const token = getCookie(c, 'remember_me');
    if (!token) {
        if (path.startsWith('/api')) return c.json({ success: false, message: '未登录' }, 401);
        if (await isUninstalled(c)) return c.redirect('/setup');
        return c.redirect('/login');
    }

    const session = await data.findAuthToken(c.get('db'), token);
    if (!session || session.expires_at < Date.now()) {
        if (session) await data.deleteAuthToken(c.get('db'), token);
        deleteCookie(c, 'remember_me');
        if (path.startsWith('/api')) return c.json({ success: false, message: '会话已过期' }, 401);
        return c.redirect('/login');
    }
    if (session.is_disabled) {
        await data.deleteAuthToken(c.get('db'), token);
        deleteCookie(c, 'remember_me');
        if (path.startsWith('/api')) return c.json({ success: false, message: '账号已停用' }, 403);
        return c.text('账号已停用，请联系管理员。', 403);
    }
    c.set('user', {
        id: session.user_id,
        username: session.username,
        isAdmin: !!session.is_admin,
        permissions: normalizeUserPermissions(session.permissions),
        isDisabled: !!session.is_disabled,
        sessionId: session.id,
        sessionToken: token
    });
    if (requiresStorageRead(c.req.method, path) && !hasUserPermission(c.get('user'), 'storageRead')) {
        return c.json({ success: false, message: '当前账号没有存储源读取权限' }, 403);
    }
    await next();
};
app.use('*', authMiddleware);

// Private application pages are registered after the session middleware so their HTML shell is
// protected just like the APIs it calls.
app.get('/admin', c => servePage(c, 'admin.html'));
app.get('/editor', c => servePage(c, 'editor.html'));
app.get('/shares', c => servePage(c, 'shares.html'));
app.get('/scan', c => servePage(c, 'scan.html'));
app.get('/view/*', c => servePage(c, 'manager.html'));

const adminMiddleware = async (c, next) => {
    const user = c.get('user');
    if (!user || !user.isAdmin) return c.json({ success: false, message: '权限不足' }, 403);
    await next();
};

const isDefaultAdminUser = (user) => String(user?.username || '').toLowerCase() === 'admin';

async function applyBackupRestore(c, payload, { alreadyLocked = false } = {}) {
    validateBackupPayload(payload);
    const db = c.get('db');
    const kv = c.env.CONFIG_KV;
    const manager = c.get('configManager');
    const restoredSettings = payload.settings
        ? validateBackupSettingsInput(payload.settings, payload.config, c.env)
        : normalizeBackupSettings({});

    const restore = async () => {
        const oldConfig = await manager.load({ force: true });
        const oldSettings = await loadBackupSettings(kv);
        const oldConfigRevision = Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0;
        const rollbackPayload = await createBackupPayload(db, {
            config: prepareBackupConfig(oldConfig, c.env),
            settings: oldSettings,
            configRevision: oldConfigRevision
        });

        await restoreDatabase(db, payload);
        try {
            await kv.put('config', JSON.stringify(payload.config));
            await incrementBackupConfigRevision(kv);
            await saveBackupSettings(kv, restoredSettings);
            invalidateConfigCache();
        } catch (error) {
            try { await restoreDatabase(db, rollbackPayload); } catch (rollbackError) {
                console.error('[Backup] 数据库回滚失败:', rollbackError);
            }
            try {
                await kv.put('config', JSON.stringify(oldConfig));
                await saveBackupSettings(kv, oldSettings);
            } catch (rollbackError) {
                console.error('[Backup] 配置回滚失败:', rollbackError);
            }
            invalidateConfigCache();
            throw error;
        }
        try { await saveRestoreState({ kv, db }); } catch (error) {
            console.error('[Backup] 恢复后更新备份状态失败:', error);
        }
    };

    if (alreadyLocked) return restore();
    return withBackupLock(db, restore);
}

app.get('/api/admin/backups', adminMiddleware, async (c) => {
    try {
        const config = await c.get('configManager').load({ force: true });
        return c.json(await getBackupDashboard({ kv: c.env.CONFIG_KV, config, env: c.env }));
    } catch (error) {
        return c.json({ success: false, message: error.message || '读取备份状态失败' }, 500);
    }
});

app.post('/api/admin/backups/settings', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
        return await withBackupLock(c.get('db'), async () => {
            const config = await c.get('configManager').load({ force: true });
            const settings = validateBackupSettingsInput(body, config, c.env);
            const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : '';
            if (settings.enabled && !passphrase) await getBackupEncryptionKey(c.env.CONFIG_KV, c.env);
            if (passphrase.length > 0) await saveBackupEncryptionKey(c.env.CONFIG_KV, passphrase);
            await saveBackupSettings(c.env.CONFIG_KV, settings);
            return c.json({ success: true, settings });
        });
    } catch (error) {
        return c.json({ success: false, message: error.message || '保存备份设置失败' }, 400);
    }
});

app.post('/api/admin/backups/webdav-source', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
        return await withBackupLock(c.get('db'), async () => {
            const endpoint = String(body?.endpoint || '').trim();
            let parsedEndpoint;
            try { parsedEndpoint = new URL(endpoint); } catch (error) {
                throw new Error('请输入有效的 WebDAV 地址');
            }
            if (!['http:', 'https:'].includes(parsedEndpoint.protocol)) throw new Error('WebDAV 地址必须使用 HTTP 或 HTTPS');

            const manager = c.get('configManager');
            const config = await manager.load({ force: true });
            const previous = config.backupWebDAV?.id === BACKUP_WEBDAV_SOURCE_ID ? config.backupWebDAV : null;
            const name = data.sanitizeName(body?.name) || '专用 WebDAV 备份';
            const username = body?.clearUsername === true
                ? ''
                : (typeof body?.username === 'string' && body.username.trim().length > 0
                    ? body.username.trim()
                    : previous?.config?.username || '');
            const password = body?.clearPassword === true
                ? ''
                : (typeof body?.password === 'string' && body.password.length > 0
                    ? body.password
                    : previous?.config?.password || '');
            const source = {
                id: BACKUP_WEBDAV_SOURCE_ID,
                type: 'webdav',
                name,
                enabled: true,
                backupOnly: true,
                config: { endpoint, username, password }
            };
            // 只验证适配器配置，不创建挂载目录，也不改变网盘默认存储源。
            getStorageById(source.id, getBackupStorageConfig({ ...config, backupWebDAV: source }), c.env);
            await manager.patch({ backupWebDAV: source });
            const currentSettings = await loadBackupSettings(c.env.CONFIG_KV);
            // 新增时默认选作备份目标；编辑已有源时，不覆盖管理员后来选择的其他目标。
            const settings = !previous || currentSettings.storageId === source.id
                ? await saveBackupSettings(c.env.CONFIG_KV, { ...currentSettings, storageId: source.id })
                : currentSettings;
            return c.json({ success: true, source: { id: source.id, type: source.type, name: source.name, enabled: true }, settings });
        });
    } catch (error) {
        return c.json({ success: false, message: error.message || '保存 WebDAV 备份源失败' }, 400);
    }
});

app.delete('/api/admin/backups/webdav-source', adminMiddleware, async (c) => {
    try {
        return await withBackupLock(c.get('db'), async () => {
            const manager = c.get('configManager');
            const config = await manager.load({ force: true });
            const hasSource = config.backupWebDAV?.id === BACKUP_WEBDAV_SOURCE_ID;
            const currentSettings = await loadBackupSettings(c.env.CONFIG_KV);
            const backupTargetCleared = currentSettings.storageId === BACKUP_WEBDAV_SOURCE_ID;
            const automaticBackupDisabled = backupTargetCleared && currentSettings.enabled === true;

            // 先清理引用并停用自动备份，再删除配置，避免任何失败路径留下失效的活动目标。
            const settings = backupTargetCleared
                ? await saveBackupSettings(c.env.CONFIG_KV, { ...currentSettings, enabled: false, storageId: '' })
                : currentSettings;
            if (hasSource) await manager.patch({ backupWebDAV: null });

            return c.json({
                success: true,
                removed: hasSource,
                backupTargetCleared,
                automaticBackupDisabled,
                settings
            });
        });
    } catch (error) {
        return c.json({ success: false, message: error.message || '删除 WebDAV 备份源失败' }, 400);
    }
});

app.post('/api/admin/backups/run', adminMiddleware, async (c) => {
    try {
        const result = await createOnlineBackup({ db: c.get('db'), env: c.env, reason: 'manual' });
        return c.json({ success: true, backup: result });
    } catch (error) {
        return c.json({ success: false, message: error.message || '创建在线备份失败' }, 400);
    }
});

app.post('/api/admin/backups/export', adminMiddleware, async (c) => {
    try {
        return await withBackupLock(c.get('db'), async () => {
            const configRevision = Number(await c.env.CONFIG_KV.get(BACKUP_CONFIG_REVISION_KEY)) || 0;
            const encryptionKey = await getBackupEncryptionKey(c.env.CONFIG_KV, c.env);
            const config = await c.get('configManager').load({ force: true });
            const settings = await loadBackupSettings(c.env.CONFIG_KV);
            const payload = await createBackupPayload(c.get('db'), {
                config: prepareBackupConfig(config, c.env),
                settings,
                configRevision
            });
            if ((Number(await c.env.CONFIG_KV.get(BACKUP_CONFIG_REVISION_KEY)) || 0) !== configRevision) {
                throw new Error('系统配置在生成备份时发生了变化，请稍后重试');
            }
            const archive = await encryptBackup(payload, encryptionKey);
            if ((Number(await c.env.CONFIG_KV.get(BACKUP_CONFIG_REVISION_KEY)) || 0) !== configRevision) {
                throw new Error('系统配置在生成备份时发生了变化，请稍后重试');
            }
            const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
            return c.body(archive, 200, {
                'Content-Type': 'application/vnd.webdisk.backup+json',
                'Content-Disposition': `attachment; filename="webdisk-backup-${stamp}.wdbak"`,
                'Cache-Control': 'no-store'
            });
        });
    } catch (error) {
        return c.json({ success: false, message: error.message || '导出备份失败' }, 400);
    }
});

app.post('/api/admin/backups/restore-file', adminMiddleware, bodyLimit({
    // The multipart boundary, headers, and the required `replace` field need a little room
    // beyond the encrypted archive's own limit. Do not buffer an unbounded upload in parseBody().
    maxSize: BACKUP_LIMITS.maxEnvelopeBytes + 64 * 1024,
    onError: (c) => c.json({ success: false, message: '备份文件超过安全大小上限' }, 413)
}), async (c) => {
    try {
        const body = await c.req.parseBody();
        const file = body.backupFile || body.file;
        if (!file || typeof file.text !== 'function') return c.json({ success: false, message: '请选择备份文件' }, 400);
        if (Number(file.size) > BACKUP_LIMITS.maxEnvelopeBytes) return c.json({ success: false, message: '备份文件超过安全大小上限' }, 400);
        if (String(body.replace || '') !== 'true') return c.json({ success: false, message: '恢复前必须确认替换现有数据' }, 400);
        const archive = await file.text();
        return await withBackupLock(c.get('db'), async () => {
            const encryptionKey = await getBackupEncryptionKey(c.env.CONFIG_KV, c.env);
            const payload = await decryptBackup(archive, encryptionKey);
            await applyBackupRestore(c, payload, { alreadyLocked: true });
            return c.json({ success: true, message: '恢复成功；为保护账户安全，所有登录会话已注销，请重新登录' });
        });
    } catch (error) {
        return c.json({ success: false, message: error.message || '恢复备份失败' }, 400);
    }
});

app.post('/api/admin/backups/restore-online', adminMiddleware, async (c) => {
    const parsedBody = await c.req.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' ? parsedBody : {};
    if (body.replace !== true) return c.json({ success: false, message: '恢复前必须确认替换现有数据' }, 400);
    try {
        await withBackupLock(c.get('db'), async () => {
            const payload = await restoreOnlineBackup({ db: c.get('db'), env: c.env, backupId: body.backupId });
            await applyBackupRestore(c, payload, { alreadyLocked: true });
        });
        return c.json({ success: true, message: '恢复成功；为保护账户安全，所有登录会话已注销，请重新登录' });
    } catch (error) {
        return c.json({ success: false, message: error.message || '恢复在线备份失败' }, 400);
    }
});

const USER_PERMISSION_DENIAL_MESSAGES = Object.freeze({
    viewHidden: '当前账号没有查看隐藏挂载目录的权限',
    passwordBypass: '当前账号无权免密访问该目录',
    write: '当前账号没有写入权限',
    rename: '当前账号没有重命名权限',
    move: '当前账号没有移动权限',
    copy: '当前账号没有复制权限',
    delete: '当前账号没有删除权限',
    storageRead: '当前账号没有存储源读取权限',
    storageManage: '当前账号没有存储源管理权限',
    share: '当前账号没有创建分享的权限'
});

function userHasPermission(c, permission) {
    return hasUserPermission(c.get('user'), permission);
}

const storageSourceManageMiddleware = async (c, next) => {
    if (!userHasPermission(c, 'storageManage')) {
        return c.json({ success: false, message: USER_PERMISSION_DENIAL_MESSAGES.storageManage }, 403);
    }
    await next();
};

function userFolderOptions(c) {
    return {
        allowHiddenMounts: userHasPermission(c, 'viewHidden'),
        allowLocked: userHasPermission(c, 'passwordBypass')
    };
}

function requireUserPermission(c, permission) {
    if (userHasPermission(c, permission)) return null;
    return c.json({ success: false, message: USER_PERMISSION_DENIAL_MESSAGES[permission] || '权限不足' }, 403);
}

async function isFolderLockedForRequest(c, db, folderId, userId = c.get('user')?.id) {
    const access = await getFolderAccess(c, db, folderId, userId);
    return !access.allowed;
}

async function isFolderTreeLockedForRequest(c, db, folderId, userId = c.get('user')?.id) {
    const subtree = await data.getFolderDeletionData(db, folderId, userId);
    for (const folder of subtree.folders) {
        if (await isFolderLockedForRequest(c, db, folder.id, userId)) return true;
    }
    return false;
}

async function isFolderMergeTargetLockedForRequest(c, db, sourceFolderId, targetFolderId, userId, visited = new Set()) {
    const pair = `${sourceFolderId}:${targetFolderId}`;
    if (visited.has(pair)) return false;
    visited.add(pair);
    if (await isFolderLockedForRequest(c, db, targetFolderId, userId)) return true;

    const sourceChildren = await db.all(
        'SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL',
        [sourceFolderId, userId]
    );
    for (const sourceChild of sourceChildren) {
        const targetChild = await db.get(
            'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND deleted_at IS NULL LIMIT 1',
            [targetFolderId, userId, sourceChild.name]
        );
        if (targetChild && await isFolderMergeTargetLockedForRequest(
            c, db, sourceChild.id, targetChild.id, userId, visited
        )) return true;
    }
    return false;
}

async function isItemLockedForRequest(c, db, itemId, itemType, userId = c.get('user')?.id) {
    let folderId;
    if (itemType === 'file') {
        const file = await db.get(
            'SELECT folder_id FROM files WHERE message_id = ? AND user_id = ?',
            [String(itemId), userId]
        );
        if (!file) return false;
        folderId = file.folder_id;
    } else if (itemType === 'folder') {
        folderId = parseInt(itemId, 10);
        if (!Number.isInteger(folderId)) return false;
        const folder = await db.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', [folderId, userId]);
        if (!folder) return false;
    } else {
        return false;
    }
    return await isFolderLockedForRequest(c, db, folderId, userId);
}

// =================================================================================
// 6. 分享相关 API（单文件唯一链接、访问/下载统计、下载次数上限、子目录浏览）
// =================================================================================

const shareItemName = (item, type) => (type === 'file' ? item.fileName : item.name);

function shareSummary(share) {
    const used = share.download_count || 0;
    return {
        viewCount: share.view_count || 0,
        downloadCount: used,
        maxDownloads: share.max_downloads ?? null,
        remaining: share.max_downloads == null ? null : Math.max(0, share.max_downloads - used),
        expiresAt: share.expires_at ?? null
    };
}

async function shareOwnerCanRead(db, share) {
    const owner = await db.get('SELECT is_admin, permissions FROM users WHERE id = ?', [share.user_id]);
    return hasUserPermission(owner, 'storageRead');
}

// 解析 token → { db, share, item }；失效时返回 { error: Response }
async function resolveShare(c, token) {
    const db = c.get('db');
    const share = await shares.getShare(db, token);
    if (!share) return { error: c.json({ success: false, message: '分享不存在或已过期' }, 404) };
    if (!(await shareOwnerCanRead(db, share))) {
        return { error: c.json({ success: false, message: '分享不存在或已过期' }, 404) };
    }
    const item = await shares.getShareItem(db, share);
    if (!item) return { error: c.json({ success: false, message: '分享内容已被删除' }, 404) };
    return { db, share, item };
}

// 校验并返回分享范围内要访问的目录（分享根目录本身或其未加密的后代）
async function resolveSharedFolder(c, db, root, requested) {
    if (!requested) return { folderId: root.id };
    const parsed = parseInt(requested, 10);
    if (!Number.isInteger(parsed)) return { error: c.json({ success: false, message: '无效的目录' }, 400) };
    if (parsed !== root.id && !(await data.isDescendant(db, root.id, parsed, root.user_id))) {
        return { error: c.json({ success: false, message: '该目录不在分享范围内' }, 404) };
    }
    const row = parsed === root.id ? root : await data.getFolder(db, parsed, root.user_id);
    if (!row || row.is_deleted || row.deleted_at) return { error: c.json({ success: false, message: '目录不存在' }, 404) };
    if (await data.isFolderPathLocked(db, parsed, root.user_id)) {
        return { error: c.json({ success: false, message: '该目录已加密' }, 403) };
    }
    return { folderId: parsed };
}

async function buildSharePath(db, root, folderId) {
    const path = [];
    const visited = new Set();
    let current = folderId;
    while (current && !visited.has(String(current))) {
        visited.add(String(current));
        const row = current === root.id ? root : await data.getFolder(db, current, root.user_id);
        if (!row) break;
        path.unshift({ id: row.id, name: row.name });
        if (String(current) === String(root.id)) break;
        current = row.parent_id;
    }
    return path;
}

app.get('/api/public/share/:token', async (c) => {
    // Dynamic counters and password state require validation; keep responses private to this browser.
    c.header('Cache-Control', SHARE_REVALIDATE_CACHE_CONTROL);
    const token = c.req.param('token');
    const resolved = await resolveShare(c, token);
    if (resolved.error) return resolved.error;
    const { db, share, item } = resolved;
    const type = share.item_type;
    const name = shareItemName(item, type);

    if (share.password && !isShareUnlocked(c, token)) {
        return c.json({ isLocked: true, isUnlocked: false, name, type });
    }
    c.executionCtx.waitUntil(shares.incrementShareView(db, token).catch(() => {}));

    if (type === 'file') {
        // 位于加密目录中的文件不能通过分享链接访问
        if (await data.isFolderPathLocked(db, item.folder_id, item.user_id)) {
            return c.json({ success: false, message: '该分享已失效' }, 404);
        }
        return c.json({
            type: 'file',
            name,
            size: item.size,
            date: item.date,
            mimetype: item.mimetype,
            downloadUrl: `/share/download/${token}`,
            previewUrl: `/share/preview/${token}`,
            ...shareSummary(share)
        });
    }

    // 位于加密路径中的文件夹，分享链接整体失效（锁定即不可见）
    if (await data.isFolderPathLocked(db, item.id, item.user_id)) {
        return c.json({ success: false, message: '该分享已失效' }, 404);
    }

    const target = await resolveSharedFolder(c, db, item, c.req.query('folder'));
    if (target.error) return target.error;

    // 只暴露展示所需字段，避免外泄 file_id / tg_message_id / user_id
    const contents = await data.getPublicFolderContents(db, target.folderId, item.user_id);
    const path = await buildSharePath(db, item, target.folderId);
    return c.json({
        type: 'folder',
        name,
        folderId: target.folderId,
        path,
        files: contents.files,
        folders: contents.folders,
        zipUrl: `/share/download-folder/${token}?folder=${target.folderId}`,
        ...shareSummary(share)
    });
});

app.post('/api/public/share/:token/auth', smallRequestBodyLimit(), async (c) => {
    c.header('Cache-Control', 'no-store');
    const token = c.req.param('token');
    const db = c.get('db');

    if (!rateLimit(`share:${clientIp(c)}:${token}`, 8, 10 * 60 * 1000)) {
        return c.json({ success: false, message: '尝试次数过多，请稍后再试' }, 429);
    }

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const password = typeof body?.password === 'string' ? body.password : '';

    const share = await shares.getShare(db, token);
    if (!share) return c.json({ success: false, message: '分享不存在或已过期' }, 404);
    if (!(await shareOwnerCanRead(db, share))) return c.json({ success: false, message: '分享不存在或已过期' }, 404);
    if (!share.password) return c.json({ success: false, message: '该分享无需密码' }, 400);

    if (bcrypt.compareSync(password, share.password)) {
        setCookie(c, `share_auth_${token}`, createSignedToken(`share:${token}`, SHARE_AUTH_TTL_MS), {
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
            maxAge: Math.floor(SHARE_AUTH_TTL_MS / 1000)
        });
        return c.json({ success: true });
    }
    return c.json({ success: false, message: '密码错误' }, 401);
});

// 解析分享中的单个文件：文件分享直接返回该文件；目录分享需确认文件位于分享子树内
async function loadSharedFile(c, token, fileId) {
    const resolved = await resolveShare(c, token);
    if (resolved.error) return resolved;
    const { db, share, item } = resolved;

    if (share.item_type === 'file') {
        if (fileId && String(fileId) !== String(item.message_id)) return { error: c.text('File Not Found', 404) };
        if (await data.isFolderPathLocked(db, item.folder_id, item.user_id)) {
            return { error: c.text('该分享已失效', 403) };
        }
        return { db, share, item, file: item };
    }

    if (!fileId) return { error: c.text('File Not Found', 404) };
    const files = await data.getFilesByIds(db, [String(fileId)], item.user_id);
    if (!files.length) return { error: c.text('File Not Found', 404) };
    const file = files[0];
    if (file.is_deleted || file.deleted_at) return { error: c.text('File Not Found', 404) };

    const inSubtree = file.folder_id === item.id
        || await data.isDescendant(db, item.id, file.folder_id, item.user_id);
    if (!inSubtree) return { error: c.text('该文件不在分享范围内', 403) };
    if (await data.isFolderPathLocked(db, file.folder_id, item.user_id)) {
        return { error: c.text('该文件位于已加密目录，禁止访问', 403) };
    }
    return { db, share, item, file };
}

const requireShareUnlocked = (c, share, token) => !share.password || isShareUnlocked(c, token);

async function handleShareFile(c, { countDownload }) {
    c.header('Cache-Control', SHARE_REVALIDATE_CACHE_CONTROL);
    const token = c.req.param('token');
    const loaded = await loadSharedFile(c, token, c.req.param('fileId'));
    if (loaded.error) return loaded.error;
    const { db, share, item, file } = loaded;

    if (!requireShareUnlocked(c, share, token)) return c.text('Unauthorized', 401);

    if (countDownload) {
        // 只在“完整下载”（非 Range 续传）时扣减次数，避免视频拖动进度把次数用光
        const range = c.req.header('range');
        const fullDownload = c.req.method === 'GET' && (!range || /^bytes=0-/.test(range));
        if (fullDownload && !(await shares.consumeShareDownload(db, token))) {
            return c.text('下载次数已达上限', 403);
        }
        const response = await sendFile(c, file, {
            userId: item.user_id,
            cacheControl: SHARE_REVALIDATE_CACHE_CONTROL
        });
        if (fullDownload && (response.ok || response.status === 304)) {
            // 304 表示浏览器复用已缓存正文：仍计一次成功下载，但不重复计入传输字节。
            recordUsage(c, item.user_id, 'share_download', response.status === 304 ? 0 : (Number(file.size) || 0));
        }
        return response;
    }
    return await sendFile(c, file, {
        inline: true,
        userId: item.user_id,
        cacheControl: SHARE_REVALIDATE_CACHE_CONTROL,
        safeSharePreview: true
    });
}

// 在线预览（不扣减下载次数）
app.get('/share/preview/:token', (c) => handleShareFile(c, { countDownload: false }));
app.get('/share/preview/:token/:fileId', (c) => handleShareFile(c, { countDownload: false }));

// 实际下载（扣减下载次数）
app.get('/share/download/:token', (c) => handleShareFile(c, { countDownload: true }));
app.get('/share/download/:token/:fileId', (c) => handleShareFile(c, { countDownload: true }));

app.get('/share/download-folder/:token', async (c) => {
    c.header('Cache-Control', 'no-store');
    const token = c.req.param('token');
    const resolved = await resolveShare(c, token);
    if (resolved.error) return resolved.error;
    const { db, share, item } = resolved;

    if (share.item_type !== 'folder') return c.text('Shared folder not found', 404);
    if (!requireShareUnlocked(c, share, token)) return c.text('Unauthorized: Password required', 401);
    if (await data.isFolderPathLocked(db, item.id, item.user_id)) {
        return c.text('该共享文件夹位于已加密目录，禁止打包下载。', 403);
    }

    const target = await resolveSharedFolder(c, db, item, c.req.query('folder'));
    if (target.error) return target.error;

    const storage = c.get('storage');
    if (!storage) return c.text('Storage not configured', 500);

    if (c.req.method === 'GET' && !(await shares.consumeShareDownload(db, token))) {
        return c.text('下载次数已达上限', 403);
    }

    try {
        const files = await data.getShareFolderAllFiles(db, target.folderId, item.user_id);
        const zipStream = createZipStream(files, storage, item.user_id, (row) => storageForRow(c, row));

        const folderRow = target.folderId === item.id ? item : await data.getFolder(db, target.folderId, item.user_id);
        const encodedName = encodeURIComponent((folderRow ? folderRow.name : item.name) + '.zip');
        const totalBytes = files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
        recordUsage(c, item.user_id, 'share_download', totalBytes);
        return new Response(zipStream, {
            headers: {
                'Content-Type': 'application/zip',
                'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
                'Cache-Control': 'no-store'
            }
        });
    } catch (e) {
        console.error('Zip Error:', e);
        return c.text('打包下载失败', 500);
    }
});

// =================================================================================
// 7. 核心业务路由
// =================================================================================

// ---- 零配置启动：会话密钥 ----
// 不配置 SESSION_SECRET 时，第一次请求在 KV 里生成一个随机密钥并复用：
// 同一部署的所有 isolate 都会读到它，会话/解锁凭证因此能跨请求保持一致。
// 想更安全（或需要轮换）时，仍可用 secret 覆盖，环境变量优先级最高。
const FALLBACK_SECRET_KV_KEY = 'auto_session_secret';
let fallbackSecretPromise = null;

function autoSessionSecret(env) {
    if (!env || !env.CONFIG_KV) return null;
    if (!fallbackSecretPromise) {
        fallbackSecretPromise = (async () => {
            try {
                const existing = await env.CONFIG_KV.get(FALLBACK_SECRET_KV_KEY);
                if (existing && String(existing).length >= 16) return String(existing);
                const generated = Array.from(crypto.getRandomValues(new Uint8Array(24)))
                    .map(b => b.toString(16).padStart(2, '0'))
                    .join('');
                await env.CONFIG_KV.put(FALLBACK_SECRET_KV_KEY, generated);
                console.warn('[Security] 未配置 SESSION_SECRET，已在 KV 中生成自动密钥。生产环境建议执行 `wrangler pages secret put SESSION_SECRET`。');
                return generated;
            } catch (e) {
                console.warn('[Security] 自动生成会话密钥失败:', e.message);
                fallbackSecretPromise = null; // 允许下次重试
                return null;
            }
        })();
    }
    return fallbackSecretPromise;
}

async function resolveSessionSecret(env) {
    const configured = env && env.SESSION_SECRET;
    if (configured && String(configured).length >= 16) return String(configured);
    return await autoSessionSecret(env);
}

// ---- 零配置启动：自动初始化 ----
// 已初始化时返回 { done: true }；未初始化时：
//   - 自动创建 admin（密码来自 INITIAL_ADMIN_PASSWORD，否则随机生成）
//   - 设置了 SETUP_TOKEN 时，首次访问需要带上 ?token=
//   - 随机密码只在本次响应里展示，用户没记下可以点“重置初始密码”
const BOOTSTRAP_FORM_HEADERS = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex'
};

async function findAdmin(db) {
    // 多管理员时，初始化密码重置仍必须指向系统默认 admin，而不是任意获提权的账号。
    return await db.get("SELECT id FROM users WHERE is_admin = 1 ORDER BY CASE WHEN username = 'admin' THEN 0 ELSE 1 END, id ASC LIMIT 1");
}

function bootstrapPage({ mode = 'form', password = '', error = '', setupTokenRequired = false, status = null }) {
    const title = mode === 'done' ? '系统已初始化' : '初始化网盘';
    const passwordBlock = password
        ? `<p class="pw">账号：<b>admin</b><br>密码：<code id="pw">${escapeHtml(password)}</code></p>
           <p class="hint"><b>请先复制保存</b>（自动生成的随机串刷新后不会显示；忘了可随时在本页重置）。</p>
           <p class="hint">忘了也不要紧：随时回到本页，填「当前密码」或 SETUP_TOKEN 就能再重置一次。</p>`
        : mode === 'done'
            ? '<p class="hint">管理员已存在。用你的密码登录；忘了就在下面重置。</p>'
            : '<p class="hint">填一个初始密码（留空则自动生成随机密码）。<b>点提交后密码会显示在本页</b>。</p>';
    const tokenField = setupTokenRequired
        ? '<label>SETUP_TOKEN<input name="token" placeholder="部署时设置的 SETUP_TOKEN" autocomplete="off"></label>'
        : '';
    const actions = mode === 'done'
        ? `<a class="btn" href="/login">去登录</a>
           <details style="margin-top:18px"${error ? ' open' : ''}>
             <summary class="hint" style="cursor:pointer">忘了 admin 密码？点这里重置</summary>
             <form method="POST" action="/setup">
               <label>当前的 admin 密码<input name="currentPassword" type="password" autocomplete="current-password" placeholder="已彻底丢失时留空，改用 SETUP_TOKEN"></label>
               <label>SETUP_TOKEN（若部署时设置过）<input name="token" type="text" autocomplete="off"></label>
               <label>新的密码（至少 6 位，留空自动生成）<input name="password" type="password" autocomplete="new-password" placeholder="至少 6 位，留空自动生成"></label>
               <button class="btn secondary" type="submit">重置密码</button>
             </form>
           </details>`
        : `<form method="POST" action="/setup">
             ${tokenField}
             <label>初始管理员密码（至少 6 位，可留空自动生成）<input name="password" type="password" autocomplete="new-password" placeholder="至少 6 位，留空自动生成"></label>
             <button type="submit">创建管理员并显示密码</button>
           </form>`;

    const statusBlock = status
        ? `<p class="hint" style="margin-top:22px;border-top:1px solid #eef2f7;padding-top:14px">
             <b>状态</b>：管理员 ${status.adminCount ? `已存在（${status.adminCount} 个）` : '尚未创建'}；
             D1 ${status.db ? '✓' : '✗'}；KV ${status.kv ? '✓' : '✗'}
             ${status.initialPasswordEnv ? '；已通过 INITIAL_ADMIN_PASSWORD 指定密码' : ''}
           </p>`
        : '';

    return renderPage(`${title} · 网盘`, `<h1>${title}</h1>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
${passwordBlock}
${actions}
${statusBlock}`);
}

app.all('/setup', async (c) => {
    const db = c.get('db');
    const wantsHtml = (c.req.header('accept') || '').includes('text/html');
    const isPost = c.req.method === 'POST';
    try {
        await db.initDB();

        const setupToken = c.env.SETUP_TOKEN;
        const body = isPost ? await c.req.parseBody().catch(() => ({})) : {};
        const providedToken = c.req.query('token') || (typeof body.token === 'string' ? body.token : '');

        // 配置了 SETUP_TOKEN 时，带错 token 的请求一律拒绝（按 IP 限速防暴力猜测）
        if (setupToken && providedToken !== setupToken) {
            if (!rateLimit(`setup-token:${clientIp(c)}`, 10, 60 * 60 * 1000)) {
                return c.text('尝试次数过多，请稍后再试', 429);
            }
            if (wantsHtml) {
                return c.html(bootstrapPage({ mode: 'form', setupTokenRequired: true, error: '需要 SETUP_TOKEN 才能完成初始化' }), 403, BOOTSTRAP_FORM_HEADERS);
            }
            return c.text('需要 SETUP_TOKEN 才能完成初始化：请访问 /setup?token=<你的 SETUP_TOKEN>', 403);
        }

        const existingAdmin = await findAdmin(db);

        // ---- GET：只展示状态，绝不创建任何东西 ----
        // 注意：早期版本在这里会自动建号，导致「先打开一次页面」就把密码用掉了；
        // 现在必须显式 POST 才会创建，避免链接预览/扫描器把初始化机会消耗掉。
        if (!isPost) {
            const adminCount = existingAdmin
                ? ((await db.get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1'))?.n || 1)
                : 0;
            const status = {
                adminCount,
                db: !!c.env.DB,
                kv: !!c.env.CONFIG_KV,
                initialPasswordEnv: !!c.env.INITIAL_ADMIN_PASSWORD
            };
            if (wantsHtml) {
                return c.html(bootstrapPage({ mode: existingAdmin ? 'done' : 'form', setupTokenRequired: !!setupToken, status }), 200, BOOTSTRAP_FORM_HEADERS);
            }
            return c.json({
                initialized: !!existingAdmin,
                adminCount,
                db: status.db,
                kv: status.kv,
                setupTokenRequired: !!setupToken,
                hint: existingAdmin
                    ? '已初始化。POST /setup 时带上 currentPassword 或 token 可重置密码。'
                    : 'POST /setup 创建管理员，响应里会给出一次性密码。'
            }, 200, { 'Cache-Control': 'no-store' });
        }

        if (!rateLimit(`setup:${clientIp(c)}`, 10, 60 * 60 * 1000)) {
            return c.text('尝试次数过多，请稍后再试', 429);
        }

        // ---- POST：初始化 / 重置 ----
        const requestedPassword = typeof body.password === 'string' ? body.password : '';
        const configuredPassword = typeof c.env.INITIAL_ADMIN_PASSWORD === 'string'
            ? c.env.INITIAL_ADMIN_PASSWORD
            : '';
        const selectedPassword = configuredPassword || requestedPassword;
        if (selectedPassword && !isValidAdminPassword(selectedPassword)) {
            const message = configuredPassword
                ? 'INITIAL_ADMIN_PASSWORD 至少需要 6 个字符'
                : '管理员密码至少需要 6 个字符；留空将自动生成随机密码';
            if (wantsHtml) {
                return c.html(bootstrapPage({
                    mode: existingAdmin ? 'done' : 'form',
                    setupTokenRequired: !!setupToken,
                    error: message
                }), 400, BOOTSTRAP_FORM_HEADERS);
            }
            return c.text(message, 400);
        }

        if (!existingAdmin) {
            const initialPassword = selectedPassword || crypto.randomUUID().replace(/-/g, '').slice(0, 16);

            const newUser = await data.createUser(db, 'admin', await hashAccountPassword(initialPassword, 10));
            await data.createFolder(db, '/', null, newUser.id);
            await data.ensureGlobalMountAliasesForUser(db, newUser.id);
            await db.run('UPDATE users SET is_admin = 1 WHERE id = ?', [newUser.id]);

            const plain = `✅ 初始化成功\n\n账号: admin\n密码: ${initialPassword}\n\n请立即登录并修改密码（重新访问 /setup 也可以重新生成）。`;
            if (wantsHtml) {
                return c.html(bootstrapPage({ mode: 'done', password: initialPassword }), 200, BOOTSTRAP_FORM_HEADERS);
            }
            return c.text(plain, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        }

        // 已初始化：重置需要凭据（原密码或 SETUP_TOKEN），避免任何人 POST 就接管
        const adminRow = await db.get('SELECT id, password FROM users WHERE id = ?', [existingAdmin.id]);
        const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
        const passwordProven = adminRow && await verifyAccountPassword(currentPassword, adminRow.password);
        if (!setupToken && !passwordProven) {
            if (!rateLimit(`setup-reset-denied:${clientIp(c)}`, 10, 60 * 60 * 1000)) {
                return c.text('尝试次数过多，请稍后再试', 429);
            }
            if (wantsHtml) {
                return c.html(bootstrapPage({
                    mode: 'done',
                    error: '重置密码需要 SETUP_TOKEN，或输入当前管理员密码。'
                }), 403, BOOTSTRAP_FORM_HEADERS);
            }
            return c.text('系统已初始化，无法通过 /setup 重置密码。请登录后在管理后台操作，或在 D1 中执行 DELETE FROM auth_tokens 后重新登录。', 403);
        }
        if (!rateLimit(`setup-reset:${clientIp(c)}`, 5, 60 * 60 * 1000)) {
            return c.text('尝试次数过多，请稍后再试', 429);
        }

        const resetPassword = selectedPassword || crypto.randomUUID().replace(/-/g, '').slice(0, 16);
        await db.run('UPDATE users SET password = ? WHERE id = ?', [await hashAccountPassword(resetPassword, 10), existingAdmin.id]);
        await db.run('DELETE FROM auth_tokens WHERE user_id = ?', [existingAdmin.id]);

        if (wantsHtml) {
            return c.html(bootstrapPage({ mode: 'done', password: resetPassword }), 200, BOOTSTRAP_FORM_HEADERS);
        }
        return c.text(`✅ 已重置管理员密码：${resetPassword}`, 200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    } catch (e) {
        console.error('Setup failed:', e);
        return c.text('初始化失败，请检查数据库绑定与日志。', 500);
    }
});

// =================================================================================
// 登录 / 注册 / 两步验证
// =================================================================================
const SESSION_TTL_SHORT_MS = 12 * 60 * 60 * 1000;
const SESSION_TTL_LONG_MS = 30 * 24 * 60 * 60 * 1000;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
));

// 极简 HTML 页面封装：只供 SSR 页面（初始化 / 两步验证）使用，避免各页面重复写 <head>。
function renderPage(title, body, extraCss = '') {
    return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f6f8;margin:0;padding:32px 16px;color:#222}
.card{max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;box-shadow:0 6px 24px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 16px}
.pw{background:#f0f7ff;border:1px solid #cfe3ff;border-radius:8px;padding:14px;line-height:1.9}
code{font-size:16px;background:#fff;border:1px solid #dde4ee;border-radius:4px;padding:2px 6px}
.hint{color:#666;font-size:14px;line-height:1.7}
label{display:block;margin:14px 0;font-size:14px;color:#444}
input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:10px;border:1px solid #d7dbe2;border-radius:8px;font-size:15px}
button,a.btn{display:inline-block;margin-top:16px;padding:10px 18px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:15px;text-decoration:none;cursor:pointer}
a.btn.secondary{background:#eef2f7;color:#334155;margin-left:8px}
.err{color:#b91c1c;font-size:14px}
${extraCss}
</style></head><body><div class="card">
${body}
</div></body></html>`;
}


// 手动上传（网页拖拽）部署后最常见的状态：文件传上去了，但项目里没有 D1/KV 绑定。
// Cloudflare 的拖拽上传没有绑定入口，所以这里给一张自助修复页，而不是一句 500 报错。
function missingBindingsPage(missing) {
    const items = missing.map(m => `<li><code>${escapeHtml(m.binding)}</code> — ${escapeHtml(m.what)}</li>`).join('');
    return renderPage(`还差 ${missing.length} 个绑定 · 网盘`, `
<h1>还差一步：绑定 ${missing.length} 个资源</h1>
<p class="hint">文件已经上传成功了。Cloudflare 的「拖拽上传」没有绑定入口，
下面 ${missing.length} 个绑定需要补上才能启动；补完点一下 Redeploy 即可。</p>
<ul class="hint" style="padding-left:20px;line-height:2">${items}</ul>

<h2 style="font-size:15px;margin:22px 0 8px">方式 A：控制台手动（约 1 分钟）</h2>
<ol class="hint" style="padding-left:20px;line-height:1.9">
  <li>本页面对应的项目 → <b>Settings</b> → <b>Bindings</b></li>
  <li><b>Add</b> → D1 database：Variable name <code>DB</code>，选择（或新建）一个数据库</li>
  <li><b>Add</b> → KV namespace：Variable name <code>CONFIG_KV</code>，选择（或新建）一个命名空间</li>
  <li>回到 <b>Deployments</b>，对最新一次部署点 <b>Redeploy</b></li>
</ol>

<h2 style="font-size:15px;margin:22px 0 8px">方式 B：一条命令全自动</h2>
<p class="hint">在仓库里执行下面这行：它会自动创建/复用 KV 与 D1、回写配置并重新部署。</p>
<pre style="background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;font-size:13px">export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
npm run deploy:pages</pre>
<p class="hint">不需要兼容性标志，也不需要 SESSION_SECRET。</p>
<button class="btn" onclick="location.reload()">我配好了，重新检查</button>
`);
}

async function establishSession(c, user, rememberMe) {
    const db = c.get('db');
    const ttlMs = rememberMe ? SESSION_TTL_LONG_MS : SESSION_TTL_SHORT_MS;
    const token = crypto.randomUUID().replace(/-/g, '');
    await data.createAuthToken(db, user.id, token, Date.now() + ttlMs, {
        userAgent: c.req.header('user-agent'),
        ip: clientIp(c)
    });

    // 顺带清理过期会话，避免 auth_tokens 无限增长
    try {
        await data.cleanupExpiredTokens(db);
    } catch (e) {
        console.warn('清理过期会话失败:', e.message);
    }

    const cookieOptions = { httpOnly: true, secure: true, sameSite: 'Lax', path: '/' };
    if (rememberMe) cookieOptions.maxAge = Math.floor(ttlMs / 1000);
    setCookie(c, 'remember_me', token, cookieOptions);
    audit(c, 'login', { userId: user.id, detail: rememberMe ? 'remember=1' : null });
}

function twoFactorPage(challenge, error = '') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>两步验证 - 登录</title>
<link rel="stylesheet" href="/manager.css">
<style>
.box{max-width:380px;margin:12vh auto;padding:28px;background:#fff;border-radius:10px;box-shadow:0 4px 20px rgba(0,0,0,.12)}
.box h2{margin:0 0 8px;text-align:center}.box p.hint{color:#666;font-size:13px;text-align:center;margin:0 0 18px}
.box input[type=text]{width:100%;box-sizing:border-box;padding:10px 12px;font-size:18px;letter-spacing:3px;text-align:center;border:1px solid #d0d7de;border-radius:6px}
.box button{width:100%;margin-top:14px;padding:10px;border:none;border-radius:6px;background:#0d6efd;color:#fff;font-size:15px;cursor:pointer}
.box .err{color:#d93025;text-align:center;margin-top:12px;font-size:14px}.box .row{margin-top:12px;font-size:13px;color:#555}
</style>
</head>
<body>
<div class="box">
    <h2>两步验证</h2>
    <p class="hint">请输入身份验证器应用中的 6 位验证码，或一个备用恢复码。</p>
    <form method="POST" action="/login/2fa" autocomplete="off">
        <input type="hidden" name="challenge" value="${escapeHtml(challenge)}">
        <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="验证码 / 恢复码" required autofocus>
        <div class="row"><label><input type="checkbox" name="remember"> 记住我（30 天）</label></div>
        <button type="submit">验证并登录</button>
    </form>
    ${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
    <p class="row" style="text-align:center;"><a href="/login">返回登录</a></p>
</div>
</body>
</html>`;
}

app.post('/login', smallRequestBodyLimit(), async (c) => {
    const db = c.get('db');

    if (!rateLimit(`login:${clientIp(c)}`, 10, 15 * 60 * 1000)) {
        return c.text('登录尝试次数过多，请 15 分钟后再试', 429);
    }

    let body;
    try {
        body = await c.req.parseBody();
    } catch (e) {
        return c.text('请求格式错误', 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : null;
    if (!username || password === null || username.length > 64) {
        return c.text('账号或密码错误', 401);
    }

    const user = await data.findUserByName(db, username);
    if (!user
        || (user.is_admin && !isValidAdminPassword(password))
        || !await verifyAccountPassword(password, user.password)) {
        audit(c, 'login_failed', { target: username });
        return c.text('账号或密码错误', 401);
    }
    if (user.is_disabled) return c.text('账号已停用，请联系管理员。', 403);

    const rememberMe = body.remember === 'on' || body.remember === 'true' || body.remember === '1';

    // 开启了两步验证：密码已通过，但先不建立会话，改为签发 5 分钟有效的挑战
    if (user.totp_enabled && user.totp_secret) {
        const challenge = `${user.id}.${createSignedToken(`2fa:${user.id}:${user.password}`, 5 * 60 * 1000)}`;
        return c.html(twoFactorPage(challenge));
    }

    await establishSession(c, user, rememberMe);
    return c.redirect('/');
});

app.post('/login/2fa', smallRequestBodyLimit(), async (c) => {
    const db = c.get('db');

    if (!rateLimit(`login2fa:${clientIp(c)}`, 10, 15 * 60 * 1000)) {
        return c.text('验证尝试次数过多，请 15 分钟后再试', 429);
    }

    let body;
    try {
        body = await c.req.parseBody();
    } catch (e) {
        return c.text('请求格式错误', 400);
    }

    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    const rememberMe = body.remember === 'on' || body.remember === 'true' || body.remember === '1';

    const dot = challenge.indexOf('.');
    const userId = dot > 0 ? parseInt(challenge.slice(0, dot), 10) : NaN;
    const signed = dot > 0 ? challenge.slice(dot + 1) : '';
    if (!Number.isInteger(userId) || !code) return c.text('验证失败', 401);

    const user = await data.findUserById(db, userId);
    if (!user || user.is_disabled || !user.totp_enabled || !user.totp_secret) return c.text('验证失败', 401);

    // 挑战与“用户 ID + 当前密码哈希”绑定：改过密码后旧挑战自动失效
    if (!verifySignedToken(`2fa:${user.id}:${user.password}`, signed)) {
        return c.text('登录挑战已过期，请重新输入账号密码', 401);
    }

    const step = await verifyTotp(user.totp_secret, code);
    if (step !== null) {
        // 防重放：同一个时间步的验证码只能使用一次
        if (user.totp_last_step !== null && user.totp_last_step !== undefined && step <= user.totp_last_step) {
            return c.html(twoFactorPage(challenge, '该验证码已使用，请等待下一个验证码'), 401);
        }
        await data.updateTotpLastStep(db, user.id, step);
    } else {
        const codes = data.parseBackupCodes(user.totp_backup_codes);
        const matchedHash = await matchBackupCode(code, codes);
        if (!matchedHash) {
            audit(c, 'login_2fa_failed', { userId: user.id });
            return c.html(twoFactorPage(challenge, '验证码或恢复码错误'), 401);
        }
        // 恢复码一次性使用
        await data.updateTotpBackupCodes(db, user.id, codes.filter(hash => hash !== matchedHash));
        audit(c, 'login_backup_code', { userId: user.id });
    }

    await establishSession(c, user, rememberMe);
    return c.redirect('/');
});

app.post('/register', smallRequestBodyLimit(), async (c) => {
    // 默认关闭匿名注册（与 /register 页面的提示一致）。
    // 优先级：管理面板开关（KV config.allowRegistration）> 环境变量 ALLOW_REGISTRATION。
    // 面板开关可以在线切换、立即生效；默认值是 false，即关闭。
    const config = c.get('config') || {};
    const openRegistration = config.allowRegistration === true
        || (config.allowRegistration === undefined
            && String(c.env.ALLOW_REGISTRATION).toLowerCase() === 'true');

    const db = c.get('db');

    if (!rateLimit(`register:${clientIp(c)}`, 5, 60 * 60 * 1000)) {
        return c.text('注册过于频繁，请稍后再试', 429);
    }

    let body;
    try {
        body = await c.req.parseBody();
    } catch (e) {
        return c.text('请求格式错误', 400);
    }

    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : null;
    const inviteCode = invites.normalizeInviteCode(body.inviteCode);

    if (!openRegistration && !inviteCode) {
        return c.text('注册功能未开放，请联系管理员获取邀请码。', 403);
    }

    if (!/^[^\s/\\]{2,32}$/u.test(username)) {
        return c.text('用户名需为 2-32 个字符，且不能包含空格或斜杠', 400);
    }
    if (password === null) return c.text('密码参数无效', 400);
    if (await data.findUserByName(db, username)) return c.text('用户已存在', 400);

    // 先原子扣减邀请码，避免并发注册超发
    let consumed = false;
    if (inviteCode) {
        if (!(await invites.consumeInvite(db, inviteCode))) {
            return c.text('邀请码无效、已过期或使用次数已达上限', 403);
        }
        consumed = true;
    }

    try {
        const user = await data.createUser(db, username, await hashAccountPassword(password, 10));
        await data.createFolder(db, '/', null, user.id);
        await data.ensureGlobalMountAliasesForUser(db, user.id);
        audit(c, 'register', { userId: user.id, target: username, detail: consumed ? `invite=${inviteCode}` : null });
        return c.redirect('/login?registered=true');
    } catch (e) {
        console.error('Register failed:', e);
        if (consumed) {
            // 注册失败时归还邀请码次数
            try {
                await db.run(`UPDATE invites SET used_count = used_count - 1 WHERE code = ? AND used_count > 0`, [inviteCode]);
            } catch (refundError) {
                console.warn('归还邀请码次数失败:', refundError.message);
            }
        }
        return c.text('注册失败', 500);
    }
});

app.get('/logout', c => c.redirect('/login'));

app.post('/logout', async (c) => {
    const token = getCookie(c, 'remember_me');
    if (token) await data.deleteAuthToken(c.get('db'), token);
    deleteCookie(c, 'remember_me');
    return c.redirect('/login');
});

app.get('/', async (c) => {
    const db = c.get('db'); const user = c.get('user');
    let root = await data.getRootFolder(db, user.id);
    if (!root) {
        await db.run("DELETE FROM folders WHERE user_id = ? AND parent_id IS NULL", [user.id]);
        await data.createFolder(db, '/', null, user.id);
        root = await data.getRootFolder(db, user.id);
        await data.ensureGlobalMountAliasesForUser(db, user.id);
    }
    return c.redirect(`/view/${encrypt(root.id)}`);
});
app.get('/fix-root', async (c) => c.redirect('/'));

// =================================================================================
// 8. 文件/文件夹管理 API
// =================================================================================
app.get('/api/folder/:encryptedId', async (c) => {
    try {
        const user = c.get('user');
        const db = c.get('db');
        const id = parseInt(decrypt(c.req.param('encryptedId')));
        if (isNaN(id)) return c.json({ success: false, message: '无效的文件夹 ID' }, 400);

        const folder = await data.getFolder(db, id, user.id, userFolderOptions(c));
        if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);

        const access = await getFolderAccess(c, db, id, user.id);
        if (!access.allowed) {
            return c.json({
                success: false,
                error: 'LOCKED',
                message: '文件夹已加密',
                lockedFolderId: encrypt(access.locked.id),
                lockedFolderName: access.locked.name
            }, 403);
        }

        const localOnly = c.req.query('localOnly') === '1';
        const syncNow = c.req.query('syncNow') === '1';
        let remoteListing = null;
        let mountedSyncState = null;
        let mountedSyncContext = null;
        if (syncNow) {
            try {
                remoteListing = await syncMountedWebDAVFolder(c, folder);
            } catch (e) {
                console.error('Sync mounted WebDAV folder failed:', e);
                return c.json({ success: false, message: `读取 WebDAV 挂载目录失败：${e.message}` }, 502);
            }
        } else {
            try {
                mountedSyncContext = await getWebDAVMountContext(c, db, id, user.id, c.get('config') || {});
                if (mountedSyncContext) {
                    if (localOnly) {
                        mountedSyncState = await getMountedWebDAVSyncState(db, user.id, id);
                        if (mountedSyncState.pending
                            && mountedSyncState.startedAt < Date.now() - MOUNTED_WEBDAV_SYNC_LOCK_MS) {
                            mountedSyncState = await scheduleMountedWebDAVFolderSync(c, folder, user.id, mountedSyncContext);
                        }
                    } else {
                        mountedSyncState = await scheduleMountedWebDAVFolderSync(c, folder, user.id, mountedSyncContext);
                    }
                }
            } catch (e) {
                console.error('Start mounted WebDAV background sync failed:', e);
                try {
                    mountedSyncState = mountedSyncContext
                        ? await getMountedWebDAVSyncState(db, user.id, id)
                        : null;
                } catch { /* keep a local-only response even if sync-state lookup failed */ }
                if (!mountedSyncState) {
                    mountedSyncState = { status: 'failed', pending: false, failed: true, revision: '', completedAt: 0 };
                }
            }
        }

        const publishedSnapshot = mountedSyncContext && mountedSyncState?.revision
            ? await getMountedWebDAVSyncSnapshot(db, user.id, id, mountedSyncState.revision)
            : null;
        let res = await data.getFolderContents(db, id, user.id, {
            ...userFolderOptions(c),
            includeRemoteSyncToken: !!publishedSnapshot || !!mountedSyncState?.pending
        });
        if (remoteListing) {
            res = filterMountedWebDAVContents(res, remoteListing);
        } else if (publishedSnapshot) {
            res = mergeMountedWebDAVSnapshot(publishedSnapshot, res, mountedSyncState.revision);
        } else if (mountedSyncContext && mountedSyncState?.pending) {
            res = filterUnpublishedMountedWebDAVContents(res, mountedSyncContext);
        }
        res = stripRemoteSyncTokens(res);

        const path = await data.getFolderPath(db, id, user.id);
        const mountContext = await data.getMountContext(db, id, user.id);
        return c.json({
            contents: res,
            path,
            mount: mountContext ? { rootFolderId: mountContext.aliasFolderId } : null,
            sync: mountedSyncState ? {
                pending: mountedSyncState.pending,
                failed: mountedSyncState.failed,
                completedAt: mountedSyncState.completedAt
            } : null
        });
    } catch (e) {
        console.error('Load folder failed:', e);
        return c.json({ success: false, message: '加载文件夹失败' }, 500);
    }
});

app.post('/api/folder/auth', async (c) => {
    const user = c.get('user');
    const db = c.get('db');

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const rawId = typeof body?.folderId === 'string' ? body.folderId : '';
    const id = parseInt(decrypt(rawId));
    if (isNaN(id)) return c.json({ success: false, message: '无效 ID' }, 400);

    if (!rateLimit(`folder:${user.id}:${id}`, 8, 10 * 60 * 1000)) {
        return c.json({ success: false, message: '尝试次数过多，请稍后再试' }, 429);
    }

    const password = typeof body?.password === 'string' ? body.password : '';
    const folder = await data.getFolder(db, id, user.id, userFolderOptions(c));
    if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);

    // 密码可能设置在当前目录，也可能设置在某个祖先目录
    let lockedId = null;
    let passwordHash = null;
    if (folder.password) {
        lockedId = folder.id;
        passwordHash = folder.password;
    } else {
        const ancestor = await data.findLockedAncestor(db, id, user.id);
        if (ancestor) {
            lockedId = ancestor.id;
            const ancestorRow = await data.getFolder(db, ancestor.id, user.id, userFolderOptions(c));
            passwordHash = ancestorRow ? ancestorRow.password : null;
        }
    }

    if (!lockedId || !passwordHash) {
        return c.json({ success: false, message: '该文件夹未加密' }, 400);
    }

    if (bcrypt.compareSync(password, passwordHash)) {
        setCookie(c, folderAuthCookieName(lockedId), createSignedToken(`folder:${user.id}:${lockedId}`, FOLDER_AUTH_TTL_MS), {
            path: '/',
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
            maxAge: Math.floor(FOLDER_AUTH_TTL_MS / 1000)
        });
        return c.json({ success: true });
    }

    return c.json({ success: false, message: '密码错误' }, 403);
});

app.post('/api/folder/lock', async (c) => {
    // Folder-password changes affect access metadata, not storage objects; keep them governed by
    // the granular write permission without requiring global storage management.
    if (!userHasPermission(c, 'write')) {
        return c.json({ success: false, message: USER_PERMISSION_DENIAL_MESSAGES.write }, 403);
    }
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const user = c.get('user');
    const id = parseInt(decrypt(body.folderId));
    if (isNaN(id)) return c.json({ success: false, message: '无效的文件夹 ID' }, 400);
    const db = c.get('db');
    const folder = await data.getFolder(db, id, user.id, userFolderOptions(c));
    if (!folder) return c.json({ success: false, message: '文件夹不存在' }, 404);
    if (folder.password) {
        if (!body.oldPassword) return c.json({ success: false, message: '解除加密或修改密码需要提供原密码' }, 403);
        if (!bcrypt.compareSync(body.oldPassword, folder.password)) return c.json({ success: false, message: '原密码错误' }, 403);
    }
    const newPassword = typeof body.password === 'string' ? body.password.trim() : '';
    if (newPassword.length > 128) return c.json({ success: false, message: '密码过长' }, 400);

    let hashedPassword = null;
    if (newPassword !== '') hashedPassword = bcrypt.hashSync(newPassword, 10);
    // 记录变更前的锁定祖先，随后清除对应的解锁凭证
    const lockedAncestor = folder.password ? null : await data.findLockedAncestor(db, id, user.id);

    await data.setFolderPassword(db, id, hashedPassword, user.id);

    deleteCookie(c, folderAuthCookieName(id));
    if (lockedAncestor) deleteCookie(c, folderAuthCookieName(lockedAncestor.id));
    return c.json({ success: true });
});

app.get('/api/folders', async (c) => {
    const db = c.get('db');
    const userId = c.get('user').id;
    // The move picker needs to include encrypted destinations only when this request
    // carries a valid unlock credential for their locked ancestor.
    const folders = await data.getAllFolders(db, userId, {
        ...userFolderOptions(c),
        allowLocked: true
    });
    const accessibleFolders = [];
    for (const folder of folders) {
        if ((await getFolderAccess(c, db, folder.id, userId)).allowed) accessibleFolders.push(folder);
    }
    return c.json(accessibleFolders);
});

app.post('/api/file/check', async (c) => {
    try {
        const { folderId, fileName } = await c.req.json();
        const fid = parseInt(decrypt(folderId));
        if (isNaN(fid)) return c.json({ exists: false });
        const db = c.get('db');
        const userId = c.get('user').id;

        const folder = await data.getFolder(db, fid, userId, userFolderOptions(c));
        if (!folder) return c.json({ exists: false, message: '文件夹不存在' });
        const access = await getFolderAccess(c, db, fid, userId);
        if (!access.allowed) return c.json({ success: false, error: 'LOCKED', message: '文件夹已加密' }, 403);

        const existingActiveFile = await db.get("SELECT 1 FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND deleted_at IS NULL", [fid, fileName, userId]);
        return c.json({ exists: !!existingActiveFile });
    } catch (e) { return c.json({ exists: false, error: e.message }); }
});

const FILE_SAVE_OPERATION_MESSAGES = Object.freeze({
    preparing: '保存操作已登记，正在准备写入。',
    uploading: '正在将内容上传到存储源。',
    staged: '上传完成，正在校验远端内容。',
    archiving: '正在归档旧内容。',
    archived: '旧内容已归档，正在替换文件。',
    replacing: '正在替换目标文件。',
    replaced: '内容已写入，正在提交文件索引。',
    rollback_pending: '保存恢复尚未完成；系统会继续重试，请勿重复覆盖。',
    committed: '保存已提交。',
    rolled_back: '保存未提交，原文件保持不变；可以重新尝试保存。',
    uncertain: '保存结果无法确认；原文件仍保持不变。请先检查 Telegram 存储中的操作 ID，再联系管理员处理。',
    resolved_uncertain: '管理员已完成不确定操作的人工核查；旧的远端消息不会由系统自动删除。'
});
const FILE_SAVE_PENDING_STATES = new Set([
    'preparing', 'uploading', 'staged', 'archiving', 'archived', 'replacing', 'replaced', 'rollback_pending'
]);

function fileSaveOperationStatus(operation, etag = null) {
    return {
        success: true,
        operationId: operation.operation_id,
        state: operation.state,
        pending: FILE_SAVE_PENDING_STATES.has(operation.state),
        uncertain: operation.state === 'uncertain',
        resolved: ['committed', 'rolled_back', 'resolved_uncertain'].includes(operation.state),
        message: FILE_SAVE_OPERATION_MESSAGES[operation.state] || '保存操作状态已更新。',
        updatedAt: Number(operation.updated_at) || null,
        ...(etag ? { etag } : {})
    };
}

app.get('/api/file/save/status/:operationId', async (c) => {
    const user = c.get('user');
    const operationId = c.req.param('operationId');
    if (!isValidFileSaveOperationId(operationId)) {
        return c.json({ success: false, message: '无效的保存操作 ID' }, 400);
    }
    const db = c.get('db');
    let operation = await db.get(
        'SELECT operation_id, user_id, file_row_id, active_key, state, lease_until, updated_at FROM file_save_operations WHERE operation_id = ? AND user_id = ?',
        [operationId, user.id]
    );
    if (!operation) return c.json({ success: false, message: '保存操作不存在' }, 404);

    if (operation.active_key && Number(operation.lease_until) <= Date.now()) {
        await recoverPendingFileSaveOperations(c, db, operation.active_key).catch(error => {
            console.warn('查询保存状态时触发自动恢复失败:', error.message);
        });
        operation = await db.get(
            'SELECT operation_id, user_id, file_row_id, active_key, state, lease_until, updated_at FROM file_save_operations WHERE operation_id = ? AND user_id = ?',
            [operationId, user.id]
        );
        if (!operation) return c.json({ success: false, message: '保存操作不存在' }, 404);
    }

    let etag = null;
    if (operation.state === 'committed') {
        const file = await db.get(
            `SELECT message_id, file_id, thumb_file_id, tg_message_id, size, date,
                    storage_type, storage_id, is_deleted, deleted_at
             FROM files WHERE id = ? AND user_id = ?`,
            [operation.file_row_id, user.id]
        );
        if (file) etag = await fileEtag(file);
    }
    return c.json(fileSaveOperationStatus(operation, etag));
});

app.get('/api/admin/file-save-operations', adminMiddleware, async (c) => {
    const db = c.get('db');
    const now = Date.now();
    const requestedLimit = Number.parseInt(c.req.query('limit') || '100', 10);
    const limit = Math.max(1, Math.min(200, Number.isFinite(requestedLimit) ? requestedLimit : 100));
    const rows = await db.all(
        `SELECT op.operation_id, op.user_id, u.username, op.message_id,
                COALESCE(f.fileName, op.old_file_name) AS file_name,
                op.storage_id, op.storage_type, op.state, op.new_size,
                op.lease_until, op.last_error, op.created_at, op.updated_at
         FROM file_save_operations op
         LEFT JOIN users u ON u.id = op.user_id
         LEFT JOIN files f ON f.id = op.file_row_id
         WHERE op.state IN ('rollback_pending', 'uncertain')
            OR (op.active_key IS NOT NULL
                AND op.state NOT IN ('committed', 'rolled_back', 'uncertain', 'resolved_uncertain')
                AND op.lease_until <= ?)
         ORDER BY CASE WHEN op.state = 'uncertain' THEN 0 ELSE 1 END,
                  op.updated_at ASC
         LIMIT ?`,
        [now, limit]
    );
    const config = c.get('config') || {};
    return c.json({
        success: true,
        uncertainRetention: 'uncertain 操作不会自动删除；管理员完成人工检查后标记已核查，随后保留 30 天并自动清理。',
        completedRetention: '已提交、已回滚及已核查记录保留 30 天。',
        operations: rows.map(row => ({
            operationId: row.operation_id,
            userId: Number(row.user_id),
            username: row.username || `用户 ${row.user_id}`,
            messageId: row.message_id,
            fileName: row.file_name || '(文件记录已删除)',
            storageId: row.storage_id || null,
            storageType: row.storage_type || 'webdav',
            state: row.state,
            size: Number(row.new_size) || 0,
            leaseUntil: Number(row.lease_until) || 0,
            lastError: row.last_error ? redactConfiguredSecrets(row.last_error, config) : null,
            createdAt: Number(row.created_at) || null,
            updatedAt: Number(row.updated_at) || null,
            canAcknowledge: row.state === 'uncertain'
        }))
    });
});

app.post('/api/admin/file-save-operations/:operationId/acknowledge', adminMiddleware, async (c) => {
    const operationId = c.req.param('operationId');
    if (!isValidFileSaveOperationId(operationId)) {
        return c.json({ success: false, message: '无效的保存操作 ID' }, 400);
    }
    const body = await c.req.json().catch(() => null);
    if (body?.confirm !== true) {
        return c.json({ success: false, message: '请确认已完成人工核查' }, 400);
    }
    const db = c.get('db');
    const operation = await db.get(
        'SELECT operation_id, state FROM file_save_operations WHERE operation_id = ?',
        [operationId]
    );
    if (!operation) return c.json({ success: false, message: '保存操作不存在' }, 404);
    if (operation.state !== 'uncertain') {
        return c.json({ success: false, message: `当前状态为 ${operation.state}，仅 uncertain 操作可标记已核查。` }, 409);
    }
    const now = Date.now();
    const updated = await db.run(
        `UPDATE file_save_operations
         SET state = 'resolved_uncertain', last_error = ?, updated_at = ?, lease_until = 0, active_key = NULL
         WHERE operation_id = ? AND state = 'uncertain'`,
        ['管理员已确认完成人工核查；系统不会自动删除可能存在的 Telegram 孤立消息。', now, operationId]
    );
    if (Number(updated?.meta?.changes || 0) !== 1) {
        const latest = await db.get('SELECT state FROM file_save_operations WHERE operation_id = ?', [operationId]);
        if (latest?.state !== 'resolved_uncertain') {
            return c.json({ success: false, message: '保存操作状态已变化，请刷新后重试' }, 409);
        }
    }
    audit(c, 'file_save_uncertain_acknowledged', { target: operationId });
    return c.json({ success: true, operationId, state: 'resolved_uncertain' });
});

app.post('/api/file/save', async (c) => {
    let requestOperationId = null;
    try {
        const user = c.get('user');
        const denied = requireUserPermission(c, 'write');
        if (denied) return denied;
        const db = c.get('db');
        let storage = c.get('storage');

        let body;
        try {
            body = await c.req.json();
        } catch (e) {
            return c.json({ success: false, message: '请求格式错误' }, 400);
        }

        const { id, content, expectedEtag = null } = body || {};
        const requestedOperationId = body?.operationId ?? null;
        if (typeof id !== 'string' || typeof content !== 'string'
            || (expectedEtag !== null && (typeof expectedEtag !== 'string' || expectedEtag.length > 256))
            || (requestedOperationId !== null && !isValidFileSaveOperationId(requestedOperationId))) {
            return c.json({ success: false, message: '参数错误' }, 400);
        }

        const MAX_EDIT_BYTES = 5 * 1024 * 1024;
        const encodedContent = new TextEncoder().encode(content);
        const contentBytes = encodedContent.byteLength;
        if (contentBytes > MAX_EDIT_BYTES) {
            return c.json({ success: false, message: '在线编辑内容不能超过 5 MB' }, 413);
        }

        const operationId = requestedOperationId || crypto.randomUUID();
        requestOperationId = operationId;
        const contentSha256 = await sha256Hex(encodedContent);
        let previousOperation = await db.get(
            'SELECT * FROM file_save_operations WHERE operation_id = ?',
            [operationId]
        );
        if (previousOperation) {
            // A caller-supplied UUID makes a lost HTTP response recoverable. It is strictly
            // bound to the same account, file, length, and content digest; replays never upload twice.
            if (Number(previousOperation.user_id) !== Number(user.id)
                || String(previousOperation.message_id) !== String(id)) {
                return c.json({ success: false, message: '保存操作 ID 已使用，请重新加载后再保存。' }, 409);
            }
            if (Number(previousOperation.new_size) !== contentBytes
                || String(previousOperation.new_sha256 || '') !== contentSha256) {
                return c.json({
                    success: false,
                    message: '该保存操作 ID 已绑定到不同的内容；请先确认原操作状态。',
                    operationId
                }, 409);
            }
            if (previousOperation.active_key && Number(previousOperation.lease_until) <= Date.now()) {
                await recoverPendingFileSaveOperations(c, db, previousOperation.active_key).catch(error => {
                    console.warn('重放保存请求时触发自动恢复失败:', error.message);
                });
                previousOperation = await db.get(
                    'SELECT * FROM file_save_operations WHERE operation_id = ?',
                    [operationId]
                );
            }
            if (previousOperation?.state === 'committed') {
                const currentFile = await db.get(
                    `SELECT message_id, file_id, thumb_file_id, tg_message_id, size, date,
                            storage_type, storage_id, is_deleted, deleted_at
                     FROM files WHERE id = ? AND user_id = ?`,
                    [previousOperation.file_row_id, user.id]
                );
                const status = fileSaveOperationStatus(previousOperation,
                    currentFile ? await fileEtag(currentFile) : null);
                return c.json({ ...status, size: contentBytes }, 200,
                    status.etag ? { ETag: status.etag } : {});
            }
            if (previousOperation && FILE_SAVE_PENDING_STATES.has(previousOperation.state)) {
                return c.json(fileSaveOperationStatus(previousOperation), 202);
            }
            if (previousOperation?.state === 'uncertain') {
                return c.json(fileSaveOperationStatus(previousOperation), 202);
            }
            return c.json({
                success: false,
                operationId,
                state: previousOperation?.state || 'unknown',
                message: FILE_SAVE_OPERATION_MESSAGES[previousOperation?.state]
                    || '此保存操作已结束，若要再次保存请使用新的操作 ID。'
            }, 409);
        }

        const files = await data.getFilesByIds(db, [id], user.id, userFolderOptions(c));
        if (!files.length) return c.json({ success: false, message: '文件不存在或无权访问' }, 404);
        const fileInfo = files[0];
        if (expectedEtag && expectedEtag !== await fileEtag(fileInfo)) {
            return c.json({
                success: false,
                message: '文件已被其他操作修改，请重新加载后再保存。',
                conflict: true
            }, 409);
        }

        if (!fileInfo.folder_id) return c.json({ success: false, message: '文件所在目录无效' }, 400);

        // 位于加密目录中的文件必须先解锁
        const access = await getFolderAccess(c, db, fileInfo.folder_id, user.id);
        if (!access.allowed) {
            return c.json({ success: false, error: 'LOCKED', message: '文件所在目录已加密，请先解锁' }, 403);
        }

        const config = c.get('config') || {};
        const mountContext = await getWebDAVMountContext(c, db, fileInfo.folder_id, user.id, config);
        let mountStorageId = null;
        let targetStorageId = fileInfo.storage_id || null;
        if (mountContext) {
            mountStorageId = mountContext.sourceId;
            targetStorageId = mountStorageId;
            storage = getStorageById(mountStorageId, config, c.env);
            if (typeof storage.putObject !== 'function') {
                return c.json({ success: false, message: '当前 WebDAV 存储源不支持在线写入' }, 400);
            }
        } else {
            // Editing an ordinary file must follow its recorded source too. Using the request's
            // default adapter here would upload the replacement to one bucket while retaining the
            // old storage_id, making the new object unreadable (and risking cleanup on the wrong backend).
            storage = storageForRow(c, fileInfo);
            if (!storage) {
                const message = fileInfo.storage_id
                    ? '文件所属的存储源不可用'
                    : (c.get('storageError') || '存储服务未配置');
                return c.json({ success: false, message }, 500);
            }
        }
        if (!storage) return c.json({ success: false, message: '存储服务未配置' }, 500);
        if (!mountContext) {
            // Persist the actual source selected for this legacy row before starting a recoverable
            // transaction; recovery must not follow a later default-source change.
            targetStorageId = storageIdForFileRow(fileInfo, config);
        }
        const targetStorageType = findStorage(config, targetStorageId)?.type
            || fileInfo.storage_type || config.storageMode || null;
        const verifyWebDAV = !!mountContext || targetStorageType === 'webdav';

        // 用户配额按当前用户可访问的文件记录统计，挂载内容也计入个人配额。
        const delta = contentBytes - (Number(fileInfo.size) || 0);
        if (delta > 0 && !(await data.checkQuota(db, user.id, delta))) {
            return c.json({ success: false, message: '存储空间不足' }, 413);
        }
        if (delta > 0) {
            // 源级配额（①）：这个文件所在的源如果设了上限，也要拦
            const fileSourceId = fileInfo.storage_id
                || await lookupFolderStorageId(db, fileInfo.folder_id, c.get('config') || {});
            const sourceQuotaMsg = await sourceQuotaError(c, fileSourceId, delta);
            if (sourceQuotaMsg) return c.json({ success: false, message: sourceQuotaMsg }, 413);
        }

        const blob = new Blob([encodedContent], { type: 'text/plain; charset=utf-8' });
        const mountedKey = mountContext
            ? toSafeStorageKey(fileInfo.file_id || joinMountedPath(mountContext.path, fileInfo.fileName))
            : null;
        if (mountContext && !mountedKey) {
            return c.json({ success: false, message: 'WebDAV 文件对象路径无效' }, 400);
        }
        const oldFile = {
            message_id: fileInfo.message_id,
            file_id: fileInfo.file_id,
            tg_message_id: fileInfo.tg_message_id,
            thumb_file_id: fileInfo.thumb_file_id,
            storage_type: fileInfo.storage_type,
            storage_id: fileInfo.storage_id,
            size: fileInfo.size,
            date: fileInfo.date
        };

        let up;
        let savedDate = Math.max(Date.now(), (Number(fileInfo.date) || 0) + 1);
        if (verifyWebDAV) {
            try {
                up = await saveWebDAVFileTransaction(c, {
                    db, storage, fileInfo, oldFile, user,
                    sourceId: targetStorageId, mountContext, mountedKey,
                    blob, encodedContent, contentBytes, operationId, contentSha256
                });
            } catch (error) {
                if (error.status) return c.json({
                    success: false,
                    message: error.message,
                    ...(error.operationId ? { operationId: error.operationId } : {})
                }, error.status);
                throw error;
            }
            savedDate = up.date || savedDate;
        } else {
            try {
                up = await saveImmutableStorageFileTransaction(c, {
                    db, storage, fileInfo, oldFile, user,
                    sourceId: targetStorageId, storageType: targetStorageType,
                    blob, encodedContent, contentBytes, operationId, contentSha256
                });
            } catch (error) {
                if (error.status) return c.json({
                    success: false,
                    message: error.message,
                    ...(error.operationId ? { operationId: error.operationId } : {})
                }, error.status);
                throw error;
            }
            savedDate = up.date || savedDate;
        }

        recordUsage(c, user.id, 'upload', contentBytes);
        return c.json({
            success: true,
            size: contentBytes,
            operationId: up.operationId || operationId,
            state: 'committed'
        }, 200, up.etag ? { ETag: up.etag } : {});
    } catch (e) {
        console.error('Save file failed:', e);
        return c.json({
            success: false,
            message: '保存失败',
            ...(e?.operationId || requestOperationId ? { operationId: e?.operationId || requestOperationId } : {})
        }, 500);
    }
});

const MAX_UPLOAD_REQUEST_BYTES = 96 * 1024 * 1024; // 95 MiB file payload plus multipart overhead
app.post('/upload', async (c, next) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    await next();
}, bodyLimit({
    maxSize: MAX_UPLOAD_REQUEST_BYTES,
    onError: (c) => c.json({ success: false, message: '单次上传请求不能超过 95 MB，请分批上传' }, 413)
}), async (c) => {
    const db = c.get('db');
    let storage = c.get('storage');
    const user = c.get('user'); const config = c.get('config');
    try {
        const folderId = parseInt(decrypt(c.req.query('folderId')));
        const conflictMode = c.req.query('conflictMode') === 'overwrite' ? 'overwrite' : 'rename';
        if (isNaN(folderId)) return c.json({ success: false, message: '无效的目录 ID' }, 400);

        const folder = await data.getFolder(db, folderId, user.id, userFolderOptions(c));
        if (!folder) return c.json({ success: false, message: '目标目录不存在' }, 404);

        // 统一校验最近的加密祖先目录
        const access = await getFolderAccess(c, db, folderId, user.id);
        if (!access.allowed) {
            return c.json({ success: false, message: '目标目录已加密且未解锁，禁止上传' }, 403);
        }

        // 多存储源：目录可以挂在自己的源上（含挂载点），此时上传要写到那个源。
        // 旧配置（没有 storages 列表）不写 storage_id，避免切换 storageMode 后旧记录指向不存在的源。
        const multiSource = Array.isArray(config.storages) && config.storages.length > 0;
        let targetStorageId = multiSource ? (c.get('storageId') || null) : null;
        // 保留旧 storageMode 优先级用于兼容既有错误提示；实际上传类型在下方按目标源 ID 解析。
        let targetStorageType = config.storageMode
            || (targetStorageId ? findStorage(config, targetStorageId)?.type : null)
            || findStorage(config, defaultStorageId(config))?.type
            || null;
        let folderStorageId = folder.mount_source_id || folder.storage_id || null;
        if (!folderStorageId && multiSource) {
            const inheritedStorageId = await lookupFolderStorageId(db, folderId, config);
            // lookupFolderStorageId 在未找到明确归属时会回退默认源；只有非默认归属才需要覆盖中间件选择。
            if (inheritedStorageId && inheritedStorageId !== defaultStorageId(config)) {
                folderStorageId = inheritedStorageId;
            }
        }
        if (folderStorageId) {
            targetStorageId = folderStorageId;
            try {
                storage = getStorageById(targetStorageId, config, c.env);
                targetStorageType = findStorage(config, targetStorageId)?.type || targetStorageType;
            } catch (e) {
                console.warn('无法初始化目标目录的存储源:', e.message);
                return c.json({ success: false, message: safeStorageInitializationMessage(e, '目标目录的存储源') }, 400);
            }
        }
        const mountContext = await getWebDAVMountContext(c, db, folderId, user.id, config);
        if (mountContext) {
            if (mountContext.sourceId !== targetStorageId || !storage) {
                targetStorageId = mountContext.sourceId;
                try {
                    storage = getStorageById(targetStorageId, config, c.env);
                } catch (e) {
                    console.warn('无法初始化挂载目录的存储源:', e.message);
                    return c.json({
                        success: false,
                        message: safeStorageInitializationMessage(e, '挂载目录的存储源')
                    }, 400);
                }
            }
            if (typeof storage.putObject !== 'function') {
                return c.json({ success: false, message: 'WebDAV 挂载目录必须使用对应的 WebDAV 存储源' }, 400);
            }
            targetStorageType = 'webdav';
            await syncMountedWebDAVFolder(c, folder);
        }
        const actualTargetStorageType = (targetStorageId ? findStorage(config, targetStorageId)?.type : null)
            || targetStorageType;
        if (!storage) {
            return c.json({
                success: false,
                message: c.get('storageError') || '目标目录没有可用的存储源，请在管理后台启用一个存储源并设置默认源。'
            }, 503);
        }

        let formData;
        try {
            formData = await c.req.raw.formData();
        } catch (e) {
            return c.json({ success: false, message: '上传数据解析失败' }, 400);
        }

        const files = [];
        const thumbs = new Map();
        for (const [field, val] of formData.entries()) {
            if (!(val instanceof File)) continue;
            // thumb_<序号>：客户端为图片生成的缩略图，不作为独立文件入库
            if (field.startsWith('thumb_')) {
                const index = parseInt(field.slice(6), 10);
                if (Number.isInteger(index)) thumbs.set(index, val);
                continue;
            }
            if (val.size >= 0) files.push(val);
        }

        if (!files.length) return c.json({ success: false, message: '未接收到文件' }, 400);

        const totalSize = files.reduce((a, b) => a + b.size, 0);
        const MAX_REQUEST_BYTES = 95 * 1024 * 1024; // Workers 请求体上限约 100 MB
        if (totalSize > MAX_REQUEST_BYTES) {
            return c.json({ success: false, message: '单次上传总大小不能超过 95 MB，请分批上传' }, 413);
        }
        if (!await data.checkQuota(db, user.id, totalSize)) {
            return c.json({ success: false, message: '空间不足' }, 413);
        }
        // 源级配额（①）：目标目录所属的源如果设了上限，这里再拦一次
        const sourceQuotaMsg = await sourceQuotaError(c, targetStorageId, totalSize);
        if (sourceQuotaMsg) {
            return c.json({ success: false, message: sourceQuotaMsg }, 413);
        }

        const results = [];
        for (let index = 0; index < files.length; index++) {
            const file = files[index];
            try {
                let finalName = data.sanitizeName(file.name) || `unnamed_${Date.now()}`;
                let existing = null;

                if (conflictMode === 'overwrite') {
                    existing = await db.get(
                        "SELECT * FROM files WHERE fileName = ? AND folder_id = ? AND user_id = ? AND deleted_at IS NULL",
                        [finalName, folderId, user.id]
                    );
                } else {
                    finalName = await data.getUniqueName(db, folderId, finalName, user.id, 'file');
                }

                // WebDAV 挂载直接使用远端路径作为对象 key；零字节文件也要 PUT，
                // 否则目录同步会把一个没有远端对象的数据库记录误当成已存在文件。
                const remoteKey = mountContext ? toSafeStorageKey(joinMountedPath(mountContext.path, finalName)) : null;
                if (mountContext && isReservedWebDAVPath(remoteKey)) throw new Error('该名称是系统保留名称，不能用于 WebDAV 内容');
                const oldFile = existing ? {
                    message_id: existing.message_id,
                    file_id: existing.file_id,
                    tg_message_id: existing.tg_message_id,
                    thumb_file_id: existing.thumb_file_id,
                    storage_type: existing.storage_type,
                    storage_id: existing.storage_id,
                    size: existing.size,
                    date: existing.date,
                    mimetype: existing.mimetype
                } : null;
                const previousStorageId = existing
                    ? resolveStoredSourceId(existing, config, multiSource)
                    : null;
                const effectiveTargetStorageId = targetStorageId || (multiSource ? defaultStorageId(config) : null);
                const previousStorageType = existing
                    ? (previousStorageId
                        ? findStorage(config, previousStorageId)?.type || null
                        : (STORAGE_MODES.includes(existing.storage_type)
                            ? existing.storage_type
                            : (!multiSource ? config.storageMode : null)) || null)
                    : null;
                const telegramOverwrite = !!(existing && !mountContext && conflictMode === 'overwrite'
                    && actualTargetStorageType === 'telegram' && previousStorageType === 'telegram');
                let telegramCleanupStorage = storage;
                if (telegramOverwrite && previousStorageId
                    && String(previousStorageId) !== String(effectiveTargetStorageId ?? '')) {
                    telegramCleanupStorage = getStorageById(previousStorageId, config, c.env || {});
                }
                let telegramVersionRows = [];
                if (telegramOverwrite) {
                    const allVersions = await versions.getVersionsForFile(db, existing.message_id, user.id);
                    telegramVersionRows = allVersions.filter(version => {
                        const versionStorageId = resolveStoredSourceId(version, config, multiSource);
                        const sameVersionSource = String(versionStorageId ?? '') === String(previousStorageId ?? '');
                        return sameVersionSource && (version.storage_type === 'telegram'
                            || version.tg_message_id !== null && version.tg_message_id !== undefined);
                    });
                }
                if (mountContext && existing && conflictMode === 'overwrite' && oldFile.file_id) {
                    await archiveMountedFile(c, db, oldFile, user.id, storage, targetStorageId);
                }

                const thumb = thumbs.get(index);
                const up = mountContext
                    ? await storage.putObject(remoteKey, file, file.type, { overwrite: conflictMode === 'overwrite' })
                    : file.size === 0
                        ? { fileId: '', thumbId: null, tgMessageId: null }
                        : await storage.upload(file, finalName, file.type, user.id, folderId, config);

                // Telegram 只上传原文件，跳过客户端缩略图，避免在频道额外产生文件消息；
                // 其他后端仍以独立对象保存缩略图。
                let thumbFileId = up.thumbId || null;
                if (!mountContext && actualTargetStorageType !== 'telegram' && !thumbFileId && thumb && thumb.size > 0 && file.size > 0) {
                    try {
                        const thumbUp = await storage.upload(thumb, `${finalName}.thumb.jpg`, 'image/jpeg', user.id, folderId, config);
                        thumbFileId = thumbUp.fileId || null;
                    } catch (thumbError) {
                        console.warn('缩略图上传失败（不影响文件本身）:', thumbError.message);
                    }
                }

                if (existing) {
                    // 先记下旧对象：updateFile 之后 existing 就不再代表旧状态
                    // （覆盖为空文件时 file_id 会变成 ''，不能等更新后再读）
                    const previousFile = {
                        message_id: existing.message_id,
                        file_id: existing.file_id,
                        tg_message_id: existing.tg_message_id,
                        thumb_file_id: existing.thumb_file_id,
                        storage_type: existing.storage_type,
                        storage_id: existing.storage_id,
                        size: existing.size,
                        date: existing.date,
                        mimetype: existing.mimetype
                    };

                    await data.updateFile(db, existing.message_id, {
                        file_id: up.fileId,
                        size: file.size,
                        date: Date.now(),
                        mimetype: file.type,
                        thumb_file_id: thumbFileId,
                        tg_message_id: up.tgMessageId || null,
                        storage_type: actualTargetStorageType || existing.storage_type || null,
                        storage_id: targetStorageId || existing.storage_id || null
                    }, user.id);

                    // 非挂载 WebDAV 后端使用随机对象 key，上传成功后再归档旧对象。
                    // 挂载文件已在 PUT 前 COPY 到版本区；若旧 key 与新 key 不同，再清理旧路径。
                    if (telegramOverwrite) {
                        let archivedVersionId = null;
                        try {
                            if (previousFile.file_id) {
                                const archivedVersion = await versions.addVersion(db, {
                                    messageId: previousFile.message_id,
                                    userId: user.id,
                                    fileId: previousFile.file_id,
                                    tgMessageId: previousFile.tg_message_id ?? null,
                                    thumbFileId: previousFile.thumb_file_id ?? null,
                                    storageType: previousStorageType,
                                    storageId: previousStorageId ?? previousFile.storage_id ?? null,
                                    size: Number(previousFile.size) || 0
                                });
                                archivedVersionId = archivedVersion.id || null;
                            }
                            await deleteTelegramOverwriteHistory(
                                db, telegramCleanupStorage, user.id, previousFile,
                                telegramVersionRows, archivedVersionId
                            );
                        } catch (deleteError) {
                            console.warn('Telegram 覆盖时删除旧消息失败:', deleteError?.message || deleteError);
                            let recordRestored = false;
                            try {
                                const rollback = await data.updateFile(db, existing.message_id, {
                                    file_id: previousFile.file_id,
                                    size: previousFile.size,
                                    date: previousFile.date,
                                    mimetype: previousFile.mimetype,
                                    thumb_file_id: previousFile.thumb_file_id,
                                    tg_message_id: previousFile.tg_message_id,
                                    storage_type: previousFile.storage_type,
                                    storage_id: previousFile.storage_id
                                }, user.id);
                                if (!rollback.changes) throw new Error('原文件记录未能恢复');
                                recordRestored = true;
                            } catch (rollbackError) {
                                console.error('Telegram 覆盖失败后恢复原文件记录失败:', rollbackError);
                            }

                            let newMessageRemoved = up.tgMessageId === null || up.tgMessageId === undefined;
                            if (recordRestored && !newMessageRemoved) {
                                try {
                                    await storage.remove([{ tg_message_id: up.tgMessageId }], [], user.id);
                                    newMessageRemoved = true;
                                } catch (cleanupError) {
                                    console.error('Telegram 覆盖回滚时清理新消息失败:', cleanupError);
                                }
                            }
                            const rollbackMessage = !recordRestored
                                ? '自动回滚未完成，请检查文件状态'
                                : newMessageRemoved
                                    ? '已恢复原文件'
                                    : '原文件已恢复，但新消息清理失败';
                            throw new Error(`Telegram 上传失败：无法删除覆盖前的旧消息，${rollbackMessage}`);
                        }

                        if (archivedVersionId) {
                            try {
                                const evicted = await versions.pruneVersions(db, existing.message_id, user.id);
                                if (evicted.length > 0) recycleObjects(c, evicted, user.id);
                            } catch (pruneError) {
                                console.error('Telegram 覆盖后整理版本历史失败:', pruneError);
                            }
                        }
                    } else if (!mountContext && previousFile.file_id && previousFile.file_id !== up.fileId) {
                        await archiveOrRecycle(c, db, previousFile, user.id);
                    } else if (mountContext && previousFile.file_id && previousFile.file_id !== up.fileId) {
                        await storage.remove([{ file_id: previousFile.file_id }], [], user.id);
                    }
                } else {
                    const mid = crypto.randomUUID();
                    await data.addFile(db, {
                        message_id: mid,
                        fileName: finalName,
                        mimetype: file.type,
                        size: file.size,
                        file_id: up.fileId,
                        thumb_file_id: thumbFileId,
                        tg_message_id: up.tgMessageId || null,
                        date: Date.now()
                    }, folderId, user.id, actualTargetStorageType, targetStorageId);
                }
                recordUsage(c, user.id, 'upload', file.size);
                results.push({ name: finalName, success: true });
            } catch (e) {
                console.error(`Upload failed (${file.name}):`, e);
                const message = safeUploadFailureMessage(e, targetStorageType, config, c.env);
                results.push({ name: file.name, success: false, error: message || '上传失败' });
            }
        }

        return c.json({ success: results.every(r => r.success), results });
    } catch (e) {
        console.error('Upload route failed:', e);
        return c.json({ success: false, message: '上传失败' }, 500);
    }
});

app.get('/download/proxy/:messageId', async (c) => {
    const user = c.get('user');
    const files = await data.getFilesByIds(c.get('db'), [c.req.param('messageId')], user.id, userFolderOptions(c));
    if (!files.length) return c.text('File Not Found', 404);

    const fileToDownload = files[0];

    const access = await getFolderAccess(c, c.get('db'), fileToDownload.folder_id, user.id);
    if (!access.allowed) {
        return c.text('操作被拒绝：目标文件位于已加密目录且未解锁，禁止下载。', 403);
    }

    try {
        // 断点续传 / 拖动进度产生的 Range 请求不重复计数，只统计完整下载
        // （bytes=0- 覆盖整个文件，等同于完整下载；bytes=0-4 这类分段请求不计数）
        const range = c.req.header('range');
        if (!range || /^bytes=0-\s*$/.test(range)) {
            recordUsage(c, user.id, 'download', Number(fileToDownload.size) || 0);
        }
        const response = await sendFileWithMountedWebDAVFallback(c, fileToDownload, { userId: user.id });
        // 下载同样算“打开过”：双击文件、在线编辑器加载走的就是这个路由。
        // 用户每次点击都应把它排到“最近”最前面，所以这里不做时间去重
        // （同一请求内重复调用由 markOpened 自己保证只写一次）。
        // 放在 sendFile 之后：存储出错（500）时不该把失败算成一次访问。
        markOpened(c, fileToDownload);
        return response;
    } catch (e) {
        console.error('Download failed:', e);
        return c.text('下载失败', 500);
    }
});

// 在线预览：inline 响应 + Range 支持（PDF / 音视频 / 文本 / 代码 / Markdown）
app.get('/api/file/preview/:messageId', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const files = await data.getFilesByIds(db, [c.req.param('messageId')], user.id, userFolderOptions(c));
    if (!files.length) return c.text('File Not Found', 404);
    const file = files[0];

    const access = await getFolderAccess(c, db, file.folder_id, user.id);
    if (!access.allowed) {
        return c.text('操作被拒绝：目标文件位于已加密目录且未解锁，禁止预览。', 403);
    }

    try {
        const response = await sendFileWithMountedWebDAVFallback(c, file, {
            inline: true, userId: user.id, cacheControl: 'private, max-age=300'
        });
        markOpened(c, file);
        return response;
    } catch (e) {
        console.error('Preview failed:', e);
        return c.text('预览失败', 500);
    }
});

app.get('/api/thumbnail/:messageId', async (c) => {
    const user = c.get('user');
    if (!user) return c.text('Unauthorized', 401);
    const files = await data.getFilesByIds(c.get('db'), [c.req.param('messageId')], user.id, userFolderOptions(c));
    if (!files.length) return c.text('File Not Found', 404);
    const file = files[0];

    // 缩略图同样受加密目录保护
    const access = await getFolderAccess(c, c.get('db'), file.folder_id, user.id);
    if (!access.allowed) return c.text('Forbidden', 403);

    // 优先使用独立缩略图对象（Telegram 自带或客户端生成）；没有时回退到原图
    const thumbFileId = file.thumb_file_id || null;
    const targetFileId = thumbFileId || file.file_id;
    // 空文件没有存储对象，也就没有缩略图
    if (!targetFileId) return c.text('缩略图不可用', 404);

    const storage = storageForRow(c, file);
    if (!storage) return c.text('Storage Error', 500);

    let result;
    let usedThumb = !!thumbFileId;
    try {
        result = await storage.download(targetFileId, user.id);
    } catch (e) {
        // 缩略图对象丢失（例如被误删）时回退到原图，避免列表里只剩占位图标
        if (!thumbFileId || !file.file_id || file.file_id === thumbFileId) {
            console.error('Thumbnail failed:', e);
            return c.text('缩略图不可用', 404);
        }
        try {
            result = await storage.download(file.file_id, user.id);
            usedThumb = false;
        } catch (fallbackError) {
            console.error('Thumbnail fallback failed:', fallbackError);
            return c.text('缩略图不可用', 404);
        }
    }

    const { stream, contentType, headers } = result;
    const h = new Headers(headers || {});
    // 加密目录内容不允许被共享缓存长期保存
    h.set('Cache-Control', 'private, max-age=3600');
    h.set('Content-Type', usedThumb
        ? (contentType && contentType.startsWith('image/') ? contentType : 'image/jpeg')
        : (file.mimetype || contentType || 'application/octet-stream'));
    return new Response(stream, { headers: h });
});

app.post('/api/move', async (c) => {
    const denied = requireUserPermission(c, 'move');
    if (denied) return denied;
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { files, folders, targetFolderId, conflictMode } = body || {};
    if (conflictMode === 'overwrite') {
        const deleteDenied = requireUserPermission(c, 'delete');
        if (deleteDenied) return deleteDenied;
    }
    const tid = parseInt(decrypt(targetFolderId));
    if (!Number.isInteger(tid) || tid <= 0) return c.json({ success: false, message: '无效的目标目录' }, 400);
    const parsedFolderIds = (folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
    const parsedFileIds = (files || []).map(String);

    try {
        const storage = c.get('storage');
        const db = c.get('db');
        const userId = c.get('user').id;

        // 目标目录必须存在且属于当前用户
        const target = await data.getFolder(db, tid, userId, userFolderOptions(c));
        if (!target) return c.json({ success: false, message: '目标目录不存在' }, 404);
        const access = await getFolderAccess(c, db, tid, userId);
        if (!access.allowed) {
            return c.json({ success: false, message: '目标目录已加密，禁止移动到此处' }, 403);
        }

        if (parsedFileIds.length > 0) {
            const fileRows = await data.getFilesByIds(db, parsedFileIds, userId, userFolderOptions(c));
            for (const file of fileRows) {
                if (await isFolderLockedForRequest(c, db, file.folder_id, userId)) {
                    return c.json({ success: false, message: `文件 "${file.fileName}" 位于已加密目录，禁止移动` }, 403);
                }
            }
        }

        for (const folderId of parsedFolderIds) {
            const folder = await data.getFolder(db, folderId, userId, userFolderOptions(c));
            if (!folder) return c.json({ success: false, message: '源文件夹不存在' }, 404);
            const mountContext = await data.getMountContext(db, folderId, userId);
            if (mountContext && String(mountContext.aliasFolderId) === String(folderId)) {
                return c.json({ success: false, message: '不能移动全局挂载入口' }, 403);
            }
            if (await isFolderLockedForRequest(c, db, folderId, userId)) {
                return c.json({ success: false, message: '源文件夹已加密，禁止移动' }, 403);
            }
            if (!userHasPermission(c, 'passwordBypass')
                && await isFolderTreeLockedForRequest(c, db, folderId, userId)) {
                return c.json({ success: false, message: '源文件夹中包含受密码保护的内容，禁止移动' }, 403);
            }
        }

        const moveMode = ['overwrite', 'skip'].includes(conflictMode) ? conflictMode : 'rename';
        if (moveMode === 'overwrite') {
            for (const folderId of parsedFolderIds) {
                const sourceFolder = await db.get(
                    'SELECT name FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL',
                    [folderId, userId]
                );
                if (!sourceFolder) continue;
                const targetFolder = await db.get(
                    'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND deleted_at IS NULL LIMIT 1',
                    [tid, userId, sourceFolder.name]
                );
                if (targetFolder && await isFolderMergeTargetLockedForRequest(
                    c, db, folderId, targetFolder.id, userId
                )) {
                    return c.json({ success: false, message: '覆盖目标中包含未解锁的加密目录，禁止移动' }, 403);
                }
            }
        }
        const mountedResult = await moveWebDAVItems(c, parsedFileIds, parsedFolderIds, tid, userId, moveMode);
        if (!mountedResult) {
            await data.moveItems(db, storage, parsedFileIds, parsedFolderIds, tid, userId, moveMode, {
                config: c.get('config') || {},
                allowLocked: true, // 所有源项目与目标目录已按请求的解锁凭证逐项校验
                allowHiddenMounts: userHasPermission(c, 'viewHidden')
            });
        }
        return c.json({ success: true });
    } catch (e) {
        console.error('Move failed:', e);
        return c.json({ success: false, message: e.message || '移动失败' }, 400);
    }
});

app.get('/api/user/quota', async (c) => c.json(await data.getUserQuota(c.get('db'), c.get('user').id)));

// 管理器状态栏显示所有已配置存储源的合计，不按当前登录用户拆分。
app.get('/api/storage/usage', async (c) => {
    const config = c.get('config') || {};
    const sources = listStorages(config);
    const fallbackStorageId = defaultStorageId(config) || sources[0]?.id || null;
    try {
        return c.json(await data.getStorageUsageSummary(c.get('db'), sources, fallbackStorageId));
    } catch (error) {
        console.warn('存储源总用量统计失败:', error.message);
        return c.json({ success: false, message: '存储用量统计暂不可用' }, 500);
    }
});

app.get('/api/user/me', async (c) => {
    const user = c.get('user');
    return c.json({
        id: user.id,
        username: user.username,
        isAdmin: user.isAdmin,
        permissions: normalizeUserPermissions(user.permissions)
    });
});

app.post('/api/user/change-password', async (c) => {
    const user = c.get('user');
    const db = c.get('db');

    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const oldPassword = typeof body?.oldPassword === 'string' ? body.oldPassword : null;
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : null;
    if (oldPassword === null || newPassword === null) return c.json({ success: false, message: '参数不完整' }, 400);

    const userInfo = await data.findUserByName(db, user.username);
    if (!userInfo || !await verifyAccountPassword(oldPassword, userInfo.password)) {
        return c.json({ success: false, message: '旧密码错误' }, 403);
    }
    if (userInfo.is_admin && !isValidAdminPassword(newPassword)) {
        return c.json({ success: false, message: '管理员密码至少需要 6 个字符' }, 400);
    }

    await data.changeUserPassword(db, user.id, await hashAccountPassword(newPassword, 10));

    // 修改密码后注销其他会话
    const currentToken = getCookie(c, 'remember_me');
    await data.deleteAuthTokensForUser(db, user.id, currentToken || null);

    return c.json({ success: true });
});

app.post('/api/folder/create', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const user = c.get('user');
    const db = c.get('db');
    const name = data.sanitizeName(body?.name);
    if (!name) return c.json({ success: false, message: '文件夹名称不能为空' }, 400);

    const parentId = body?.parentId ? parseInt(decrypt(body.parentId)) : null;
    if (parentId !== null && !Number.isInteger(parentId)) {
        return c.json({ success: false, message: '无效的父目录' }, 400);
    }

    if (parentId !== null) {
        const parent = await data.getFolder(db, parentId, user.id, userFolderOptions(c));
        if (!parent) return c.json({ success: false, message: '父目录不存在' }, 404);
        const access = await getFolderAccess(c, db, parentId, user.id);
        if (!access.allowed) return c.json({ success: false, message: '父目录已加密，请先解锁' }, 403);
    }

    try {
        // 多存储源：新目录默认继承父目录的源（含挂载点），也可显式指定 sourceId
        let storageId = null;
        let remoteFolderPath = null;
        const config = c.get('config') || {};
        if (body?.sourceId && findStorage(config, body.sourceId)) {
            storageId = body.sourceId;
        } else if (parentId !== null) {
            const parent = await data.getFolder(db, parentId, user.id, userFolderOptions(c));
            storageId = parent ? (parent.mount_source_id || parent.storage_id || null) : null;
        }

        const mountContext = parentId !== null
            ? await getWebDAVMountContext(c, db, parentId, user.id, config)
            : null;
        let mountStorage = null;
        if (mountContext) {
            if (storageId && storageId !== mountContext.sourceId) {
                return c.json({ success: false, message: 'WebDAV 挂载目录内不能新建到其他存储源的目录' }, 400);
            }
            storageId = mountContext.sourceId;
            remoteFolderPath = joinMountedPath(mountContext.path, name);
            if (isReservedWebDAVPath(remoteFolderPath)) {
                return c.json({ success: false, message: '该名称是系统保留名称，不能用于 WebDAV 内容' }, 400);
            }
            mountStorage = getStorageById(mountContext.sourceId, config, c.env);
            if (typeof mountStorage.createDirectory !== 'function') {
                return c.json({ success: false, message: '当前 WebDAV 存储源不支持新建目录' }, 400);
            }
            await mountStorage.createDirectory(toSafeStorageKey(remoteFolderPath));
        }

        const folder = await data.createFolder(db, name, parentId, user.id, storageId);
        if (remoteFolderPath && folder?.id) {
            await db.run('UPDATE folders SET mount_path = ? WHERE id = ? AND user_id = ?', [remoteFolderPath, folder.id, user.id]);
        }
        return c.json({ success: true, folder });
    } catch (e) {
        if (e.message && e.message.includes('已存在')) {
            return c.json({ success: false, message: '同名文件夹已存在' }, 409);
        }
        return c.json({ success: false, message: e.message || '创建失败' }, 400);
    }
});

app.post('/api/delete', async (c) => {
    const denied = requireUserPermission(c, 'delete');
    if (denied) return denied;
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }
    const permanent = body?.permanent === true;
    const fIds = (body?.files || []).map(String);
    const dIds = (body?.folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
    try {
        const db = c.get('db');
        const userId = c.get('user').id;

        const requestedFileIds = [...new Set(fIds)];
        const accessibleFileRows = await data.getFilesByIds(db, requestedFileIds, userId, {
            includeDeleted: !!permanent,
            ...userFolderOptions(c)
        });
        if (accessibleFileRows.length !== requestedFileIds.length) {
            return c.json({ success: false, message: '文件不存在或无权删除' }, 404);
        }
        const validFileIds = accessibleFileRows.map(file => String(file.message_id));
        const validFolderIds = [];
        const requestedFolderIds = [...new Set(dIds)];
        for (const folderId of requestedFolderIds) {
            const folder = permanent
                ? await db.get('SELECT id, parent_id, is_deleted, deleted_at, mount_source_id FROM folders WHERE id = ? AND user_id = ?', [folderId, userId])
                : await data.getFolder(db, folderId, userId, userFolderOptions(c));
            if (!folder) return c.json({ success: false, message: '目录不存在或无权删除' }, 404);
            if (permanent && !folder.is_deleted && !folder.deleted_at) {
                return c.json({ success: false, message: '只能永久删除回收站中的目录' }, 400);
            }
            const mountContext = await data.getMountContext(db, folderId, userId);
            if (mountContext?.isHidden && !userHasPermission(c, 'viewHidden')) {
                return c.json({ success: false, message: '目录不存在或无权删除' }, 404);
            }
            if (folder.parent_id == null) {
                return c.json({ success: false, message: '不能删除用户根目录' }, 403);
            }
            const subtree = await data.getFolderDeletionData(db, folderId, userId);
            if (!userHasPermission(c, 'passwordBypass')) {
                for (const nestedFolder of subtree.folders) {
                    const access = await getFolderAccess(c, db, nestedFolder.id, userId);
                    if (!access.allowed) {
                        const isRequestedFolder = Number(nestedFolder.id) === Number(folderId);
                        return c.json({
                            success: false,
                            message: isRequestedFolder
                                ? '目录位于已加密路径，禁止删除'
                                : '目录中包含受密码保护的内容，禁止删除'
                        }, 403);
                    }
                }
            }
            if (folder.mount_source_id || subtree.folders.some(item => item.mount_source_id)) {
                return c.json({ success: false, message: '目录中仍有挂载点，请先解除挂载后再删除' }, 409);
            }
            validFolderIds.push(folderId);
        }

        // 文件所在路径已输入密码解锁时允许删除；不能只看路径是否加锁，
        // 否则有效的 folder_auth 凭证也会被下面的数据层锁检查误拒绝。
        for (const file of accessibleFileRows) {
            const access = await getFolderAccess(c, db, file.folder_id, userId);
            if (!access.allowed) {
                return c.json({ success: false, message: `文件 "${file.fileName}" 位于已加密目录，禁止删除` }, 403);
            }
        }

        const config = c.get('config') || {};
        const storage = c.get('storage');
        const resolveStorage = (row) => resolveStorageForFile(row, config, c.env, storage);
        const mountedFileIds = new Set();
        const mountedFolderIds = new Set();
        const mountedFileContexts = new Map();
        const mountedFolderContexts = new Map();
        for (const file of accessibleFileRows) {
            const context = await getWebDAVMountContext(c, db, file.folder_id, userId, config, { includeDeleted: permanent });
            if (context) {
                const id = String(file.message_id);
                mountedFileIds.add(id);
                mountedFileContexts.set(id, context);
            }
        }
        for (const folderId of validFolderIds) {
            const context = await getWebDAVMountContext(c, db, folderId, userId, config, { includeDeleted: permanent });
            if (context) {
                if (context.isMountRoot) {
                    return c.json({ success: false, message: '不能删除全局挂载入口，请使用管理员的解除挂载功能' }, 409);
                }
                if (normalizeMountPath(context.path || '/') === '/') {
                    return c.json({ success: false, message: '不能通过删除操作清空 WebDAV 源根目录' }, 400);
                }
                mountedFolderIds.add(Number(folderId));
                mountedFolderContexts.set(Number(folderId), context);
            }
        }

        if (permanent) {
            const mountedFiles = [...mountedFileIds];
            const mountedFolders = [...mountedFolderIds];
            const localFiles = validFileIds.filter(id => !mountedFileIds.has(id));
            const localFolders = validFolderIds.filter(id => !mountedFolderIds.has(Number(id)));
            const remoteTargets = await collectWebDAVDeleteTargets(c, db, userId, mountedFiles, mountedFolders, config);
            await deleteWebDAVTargets(c, remoteTargets);
            // One global DELETE purges every alias. Do this before any per-user mirror can be
            // removed by unifiedDelete so a later alias failure remains retryable by the caller.
            for (const [sourceId, targets] of remoteTargets) {
                await purgeWebDAVMirrorRecords(c, sourceId, [...targets.fileKeys], [...targets.folderPaths]);
            }
            if (localFiles.length || localFolders.length) {
                await data.unifiedDelete(db, storage, null, null, userId, localFiles, localFolders, resolveStorage, {
                    allowLocked: true, // 当前请求已逐项校验密码解锁凭证
                    allowHiddenMounts: userHasPermission(c, 'viewHidden')
                });
            }
            audit(c, 'delete_permanent', { userId, detail: `files=${validFileIds.length} folders=${validFolderIds.length}` });
        } else {
            // 全局 WebDAV 挂载中的项目是共享内容：普通删除只同步到所有别名的
            // 回收站，不改动远端对象；只有“永久删除”才会触发 WebDAV DELETE。
            const sharedTrashGroups = new Map();
            const getSharedTrashGroup = (context) => {
                const mountFolderId = context.aliasContext?.mountFolderId;
                if (!mountFolderId) throw new Error('无法确定全局 WebDAV 挂载归属');
                const key = `${context.sourceId}:${mountFolderId}`;
                if (!sharedTrashGroups.has(key)) {
                    sharedTrashGroups.set(key, { sourceId: context.sourceId, mountFolderId, files: [], folders: [] });
                }
                return sharedTrashGroups.get(key);
            };
            const legacyMountedFiles = [];
            const metadataOnlyMountedFileIds = new Set();
            for (const file of accessibleFileRows) {
                const context = mountedFileContexts.get(String(file.message_id));
                if (!context) continue;
                if (!file.file_id) {
                    metadataOnlyMountedFileIds.add(String(file.message_id));
                    continue;
                }
                const key = toSafeStorageKey(file.file_id || joinMountedPath(context.path, file.fileName));
                if (!key || isReservedWebDAVPath(key)) {
                    legacyMountedFiles.push(String(file.message_id));
                    continue;
                }
                getSharedTrashGroup(context).files.push({
                    key,
                    parentPath: context.path,
                    fileName: file.fileName,
                    mimetype: file.mimetype,
                    size: file.size,
                    date: file.date
                });
            }
            for (const folderId of mountedFolderIds) {
                const context = mountedFolderContexts.get(Number(folderId));
                if (context) getSharedTrashGroup(context).folders.push({ path: context.path });
            }
            for (const group of sharedTrashGroups.values()) {
                await applyMountedWebDAVTrashState(c, group, true);
            }

            // 保留旧版覆盖备份（.webdisk-trash）的私有恢复语义；它不是共享挂载中的实时对象。
            if (legacyMountedFiles.length) {
                const legacyTargets = await collectWebDAVDeleteTargets(c, db, userId, legacyMountedFiles, [], config);
                await deleteWebDAVTargets(c, legacyTargets);
                for (const [sourceId, targets] of legacyTargets) {
                    await purgeWebDAVMirrorRecords(c, sourceId, [...targets.fileKeys], [...targets.folderPaths]);
                }
            }
            const localFiles = validFileIds.filter(id => !mountedFileIds.has(id) || metadataOnlyMountedFileIds.has(id));
            const localFolders = validFolderIds.filter(id => !mountedFolderIds.has(Number(id)));
            if (localFiles.length || localFolders.length) {
                await data.softDeleteItems(db, localFiles, localFolders, userId, {
                    allowLocked: true, // 当前请求已逐项校验密码解锁凭证
                    allowHiddenMounts: userHasPermission(c, 'viewHidden')
                });
            }
            audit(c, 'delete', { userId, detail: `files=${validFileIds.length} folders=${validFolderIds.length}` });
        }
        return c.json({success:true});
    } catch(e) { return c.json({success: false, message: e.message}, 400); }
});

app.get('/api/trash', async (c) => {
    const db = c.get('db');
    const userId = c.get('user').id;
    const contents = await data.getTrashContents(db, userId, {
        ...userFolderOptions(c),
        allowLocked: true
    });
    const folders = [];
    for (const folder of contents.folders) {
        if ((await getFolderAccess(c, db, folder.id, userId)).allowed) folders.push(folder);
    }
    const files = [];
    for (const file of contents.files) {
        if (!(await getFolderAccess(c, db, file.folder_id, userId)).allowed) continue;
        const { folder_id: _folderId, ...visibleFile } = file;
        files.push(visibleFile);
    }
    return c.json({ folders, files });
});

app.post('/api/trash/check', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get('db');
    const userId = c.get('user').id;
    const requestedFiles = (body.files || []).map(String);
    const fileRows = await data.getFilesByIds(db, requestedFiles, userId, { includeDeleted: true, ...userFolderOptions(c) });
    const fileIds = [];
    for (const file of fileRows) {
        if (!file.is_deleted && !file.deleted_at) continue;
        if (await isFolderLockedForRequest(c, db, file.folder_id, userId)) continue;
        fileIds.push(String(file.message_id));
    }
    const folderIds = [];
    for (const id of (body.folders || []).map(value => parseInt(value, 10)).filter(Number.isInteger)) {
        const folder = await db.get('SELECT id, is_deleted, deleted_at FROM folders WHERE id = ? AND user_id = ?', [id, userId]);
        if (!folder || (!folder.is_deleted && !folder.deleted_at)) continue;
        const mountContext = await data.getMountContext(db, id, userId);
        if (mountContext?.isHidden && !userHasPermission(c, 'viewHidden')) continue;
        if (await isFolderTreeLockedForRequest(c, db, id, userId)) continue;
        folderIds.push(id);
    }
    const conflicts = await data.checkRestoreConflicts(db, fileIds, folderIds, userId);
    return c.json({ conflicts });
});

app.post('/api/trash/restore', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    try {
        const body = await c.req.json().catch(() => ({}));
        const db = c.get('db');
        const userId = c.get('user').id;
        const requestedFileIds = (body.files || []).map(String);
        const requestedFolderIds = (body.folders || []).map(id => parseInt(id, 10)).filter(Number.isInteger);
        const mode = body.conflictMode === 'overwrite' ? 'overwrite' : 'rename';
        if (mode === 'overwrite') {
            const deleteDenied = requireUserPermission(c, 'delete');
            if (deleteDenied) return deleteDenied;
        }
        const candidateMap = new Map();
        const validFileIds = [];
        for (const file of await data.getFilesByIds(db, requestedFileIds, userId, { includeDeleted: true, ...userFolderOptions(c) })) {
            if (!file.is_deleted && !file.deleted_at) continue;
            validFileIds.push(String(file.message_id));
            candidateMap.set(file.message_id, file);
        }
        const validFolderIds = [];
        for (const folderId of requestedFolderIds) {
            const folder = await db.get(
                'SELECT id, is_deleted, deleted_at FROM folders WHERE id = ? AND user_id = ?',
                [folderId, userId]
            );
            if (!folder || (!folder.is_deleted && !folder.deleted_at)) continue;
            const mountContext = await data.getMountContext(db, folderId, userId);
            if (mountContext?.isHidden && !userHasPermission(c, 'viewHidden')) {
                return c.json({ success: false, message: '目录不存在或无权恢复' }, 404);
            }
            validFolderIds.push(folderId);
            const deletionData = await data.getFolderDeletionData(db, folderId, userId);
            for (const file of deletionData.files) candidateMap.set(file.message_id, file);
        }
        if (!userHasPermission(c, 'passwordBypass')) {
            for (const file of candidateMap.values()) {
                if (await isFolderLockedForRequest(c, db, file.folder_id, userId)) {
                    return c.json({ success: false, message: '已加密路径中的项目不能在未解锁时恢复' }, 403);
                }
            }
            for (const folderId of validFolderIds) {
                if (await isFolderTreeLockedForRequest(c, db, folderId, userId)) {
                    return c.json({ success: false, message: '受密码保护的目录不能在未授权时恢复' }, 403);
                }
            }
        }
        const candidates = [...candidateMap.values()];
        const config = c.get('config') || {};
        for (const file of candidates) {
            let destinationFolderId = file.folder_id;
            let includedByFolder = false;
            if (!String(file.file_id || '').startsWith('.webdisk-trash/')) continue;
            const sourceId = file.storage_id || await lookupFolderStorageId(db, file.folder_id, config);
            for (const folderId of validFolderIds) {
                if (await data.isDescendant(db, folderId, file.folder_id, userId)) { includedByFolder = true; break; }
            }
            if (!includedByFolder) {
                const parent = await db.get('SELECT is_deleted, deleted_at FROM folders WHERE id = ? AND user_id = ?', [file.folder_id, userId]);
                if (!parent || parent.is_deleted || parent.deleted_at) {
                    const root = await data.getRootFolder(db, userId);
                    destinationFolderId = root?.id;
                }
            }
            if (!destinationFolderId || await lookupFolderStorageId(db, destinationFolderId, config) !== sourceId) {
                return c.json({ success: false, message: '不能跨存储源恢复 WebDAV 文件' }, 400);
            }
        }

        const mountedRestoreGroups = new Map();
        const mountedFolderSelections = new Set();
        const ordinaryFileIds = [];
        const ordinaryFolderIds = [];
        for (const fileId of validFileIds) {
            const file = candidateMap.get(fileId);
            const mounted = file
                ? await getMountedWebDAVTrashFileTarget(c, db, file, userId, config)
                : null;
            if (mounted) getMountedWebDAVTrashGroup(mountedRestoreGroups, mounted.context).files.push(mounted.target);
            else ordinaryFileIds.push(fileId);
        }
        for (const folderId of validFolderIds) {
            const mounted = await getMountedWebDAVTrashFolderTarget(c, db, folderId, userId, config);
            if (mounted) {
                mountedFolderSelections.add(Number(folderId));
                getMountedWebDAVTrashGroup(mountedRestoreGroups, mounted.context).folders.push(mounted.target);
            } else ordinaryFolderIds.push(folderId);
        }

        // Mounted folder subtrees can also contain this user's private overwrite backups.
        // Restore those only after the shared folder path is active, preserving their existing MOVE behavior.
        const mountedFolderStashFileIds = new Set();
        for (const folderId of mountedFolderSelections) {
            for (const file of candidates) {
                if (!String(file.file_id || '').replace(/^\/+/, '').startsWith('.webdisk-trash/')) continue;
                if (await data.isDescendant(db, folderId, file.folder_id, userId)) {
                    mountedFolderStashFileIds.add(String(file.message_id));
                }
            }
        }
        const ordinaryFileIdsBeforeMountedRestore = ordinaryFileIds.filter(id => !mountedFolderStashFileIds.has(String(id)));
        await data.restoreItems(db, c.get('storage'), ordinaryFileIdsBeforeMountedRestore, ordinaryFolderIds, userId, mode);
        await data.ensureGlobalMountAliasesForAllUsers(db);
        for (const group of mountedRestoreGroups.values()) {
            await applyMountedWebDAVTrashState(c, group, false);
        }
        if (mountedFolderStashFileIds.size) {
            await data.restoreItems(db, c.get('storage'), [...mountedFolderStashFileIds], [], userId, mode);
        }
        await restoreWebDAVTrashObjects(c, candidates, userId);
        return c.json({ success: true });
    } catch (e) {
        return c.json({ success: false, message: e.message || '还原失败' }, 400);
    }
});

app.post('/api/trash/empty', async (c) => {
    const denied = requireUserPermission(c, 'delete');
    if (denied) return denied;
    try {
        const config = c.get('config');
        const storage = c.get('storage');
        const userId = c.get('user').id;
        const resolveStorage = (row) => resolveStorageForFile(row, config, c.env, storage);
        await purgeMountedWebDAVTrashForUser(c, userId);
        const result = await data.emptyTrash(c.get('db'), storage, userId, resolveStorage, {
            allowLocked: userHasPermission(c, 'passwordBypass'),
            allowHiddenMounts: userHasPermission(c, 'viewHidden')
        });
        audit(c, 'trash_empty', { userId: c.get('user').id });
        return c.json(result);
    } catch (e) {
        return c.json({ success: false, message: e.message || '清空回收站失败' }, 400);
    }
});

app.post('/api/rename', async (c) => {
    const denied = requireUserPermission(c, 'rename');
    if (denied) return denied;
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { type, id } = body || {};
    try {
        const name = await renameOwnedItem(c, type, id, body?.name, c.get('user').id);
        return c.json({ success: true, name });
    } catch (e) {
        return c.json({ success: false, message: e.message || '重命名失败' }, e.status || 400);
    }
});

app.get('/api/search', async (c) => {
    const q = (c.req.query('q') || '').trim();
    if (!q) return c.json({ files: [], folders: [] });
    if (q.length > 100) return c.json({ success: false, message: '搜索关键词过长' }, 400);
    return c.json(await data.searchItems(c.get('db'), q, c.get('user').id, userFolderOptions(c)));
});
// ---- 分享链接管理（每个文件仅一条；文件夹可多条链接） ----
app.get('/api/shares', async (c) => c.json(await shares.listShares(c.get('db'), c.get('user').id)));

app.post('/api/share/create', async (c) => {
    const denied = requireUserPermission(c, 'share');
    if (denied) return denied;
    let body;
    try {
        body = await c.req.json();
    } catch (e) {
        return c.json({ success: false, message: '请求格式错误' }, 400);
    }

    const { itemId, itemType, expiresIn, customExpiresAt, maxDownloads } = body || {};
    if (!['file', 'folder'].includes(itemType)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }

    const sharePassword = typeof body?.password === 'string' && body.password.length > 0 ? body.password : null;
    if (sharePassword && sharePassword.length > 128) {
        return c.json({ success: false, message: '分享密码过长' }, 400);
    }

    const actor = c.get('user');
    const db = c.get('db');
    if (itemType === 'file') {
        const [file] = await data.getFilesByIds(db, [String(itemId)], actor.id, userFolderOptions(c));
        if (!file || file.is_deleted || file.deleted_at) {
            return c.json({ success: false, message: '文件不存在或无权访问' }, 404);
        }
    } else {
        const folderId = parseInt(itemId, 10);
        const folder = await data.getFolder(db, folderId, actor.id, userFolderOptions(c));
        if (!folder) return c.json({ success: false, message: '文件夹不存在或无权访问' }, 404);
    }

    // 禁止为已加密目录或其内容创建公开分享
    if (await data.isItemLocked(c.get('db'), itemType === 'folder' ? parseInt(itemId) : String(itemId), itemType, c.get('user').id)) {
        return c.json({ success: false, message: '无法为已加密目录或其内容创建分享链接' }, 403);
    }

    try {
        const res = await shares.createShare(c.get('db'), {
            itemType,
            itemId,
            userId: c.get('user').id,
            password: sharePassword,
            expiresIn: expiresIn ?? '24h',
            customExpiresAt,
            maxDownloads
        });
        if (!res.success) return c.json(res, res.code === 'FILE_SHARE_EXISTS' ? 409 : 400);
        audit(c, 'share_create', { userId: c.get('user').id, target: `${itemType}:${itemId}`, detail: `token=${res.token}` });
        return c.json({ success: true, token: res.token, link: `/share/view/${itemType}/${res.token}`, expiresAt: res.expiresAt, maxDownloads: res.maxDownloads });
    } catch (e) {
        return c.json({ success: false, message: e.message || '创建分享失败' }, 400);
    }
});

// 撤销：传 token 撤销单条链接；传 itemType + itemId 撤销该项目的全部链接
app.post('/api/share/cancel', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get('db');
    const userId = c.get('user').id;

    if (typeof body.token === 'string' && body.token) {
        const removed = await shares.revokeShare(db, body.token, userId);
        if (removed) audit(c, 'share_revoke', { userId, target: body.token });
        return c.json({ success: removed, removed: removed ? 1 : 0 });
    }

    if (!['file', 'folder'].includes(body.itemType)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }
    const removed = await shares.revokeSharesForItem(db, body.itemType, body.itemType === 'folder' ? parseInt(body.itemId) : String(body.itemId), userId);
    if (removed) audit(c, 'share_revoke', { userId, target: `${body.itemType}:${body.itemId}`, detail: `count=${removed}` });
    return c.json({ success: true, removed });
});

// =================================================================================
// 8b. 收藏 / 标签 / 最近访问 / 批量重命名 / 版本历史 / 直链 / 会话 / 两步验证
// =================================================================================

// 取当前用户的文件并校验加密目录访问权
async function getOwnedFile(c, messageId) {
    const user = c.get('user');
    const db = c.get('db');
    if (!messageId) return { error: c.json({ success: false, message: '缺少文件 ID' }, 400) };
    const files = await data.getFilesByIds(db, [String(messageId)], user.id, userFolderOptions(c));
    if (!files.length || files[0].is_deleted || files[0].deleted_at) {
        return { error: c.json({ success: false, message: '文件不存在或无权访问' }, 404) };
    }
    const file = files[0];
    const access = await getFolderAccess(c, db, file.folder_id, user.id);
    if (!access.allowed) {
        return { error: c.json({ success: false, error: 'LOCKED', message: '文件所在目录已加密，请先解锁' }, 403) };
    }
    return { db, user, file };
}

// ---- 收藏 / 标签 ----
app.post('/api/item/meta', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    if (!body || !['file', 'folder'].includes(body.itemType)) {
        return c.json({ success: false, message: '类型错误' }, 400);
    }
    const user = c.get('user');
    const db = c.get('db');
    const itemId = body.itemType === 'folder' ? parseInt(body.itemId, 10) : String(body.itemId);
    if (body.itemType === 'folder' && !Number.isInteger(itemId)) {
        return c.json({ success: false, message: '无效的文件夹 ID' }, 400);
    }
    if (body.itemType === 'folder') {
        if (!await data.getFolder(db, itemId, user.id, userFolderOptions(c))) {
            return c.json({ success: false, message: '文件夹不存在或无权访问' }, 404);
        }
    } else {
        const [file] = await data.getFilesByIds(db, [itemId], user.id, userFolderOptions(c));
        if (!file || file.is_deleted || file.deleted_at) {
            return c.json({ success: false, message: '文件不存在或无权访问' }, 404);
        }
    }

    // 加密目录内的项目必须先解锁，否则会通过“收藏/标签”泄露目录内容
    if (await isItemLockedForRequest(c, db, itemId, body.itemType, user.id)) {
        return c.json({ success: false, message: '项目位于已加密目录，请先解锁' }, 403);
    }

    const updates = {};
    if (body.starred !== undefined) updates.starred = !!body.starred;
    if (body.tags !== undefined && body.itemType === 'file') updates.tags = body.tags;
    if (Object.keys(updates).length === 0) return c.json({ success: false, message: '没有需要更新的字段' }, 400);

    try {
        const result = await data.setItemMeta(db, body.itemType, itemId, updates, user.id);
        if (!result.success) return c.json({ success: false, message: '项目不存在' }, 404);
        return c.json({
            success: true,
            starred: updates.starred,
            tags: updates.tags !== undefined ? data.normalizeTags(updates.tags) : undefined
        });
    } catch (e) {
        return c.json({ success: false, message: e.message || '更新失败' }, 400);
    }
});

app.get('/api/items/starred', async (c) => c.json(await data.getStarredItems(c.get('db'), c.get('user').id, userFolderOptions(c))));

app.get('/api/items/recent', async (c) => {
    const limit = Math.max(1, Math.min(parseInt(c.req.query('limit'), 10) || 50, 200));
    return c.json(await data.getRecentItems(c.get('db'), c.get('user').id, limit, userFolderOptions(c)));
});

app.get('/api/items/tag', async (c) => {
    const tag = (c.req.query('tag') || '').trim();
    if (!tag) return c.json({ folders: [], files: [] });
    return c.json(await data.getItemsByTag(c.get('db'), c.get('user').id, tag, userFolderOptions(c)));
});

app.get('/api/tags', async (c) => c.json({ tags: await data.listTags(c.get('db'), c.get('user').id, userFolderOptions(c)) }));

// ---- 批量重命名 ----
app.post('/api/rename/batch', async (c) => {
    const denied = requireUserPermission(c, 'rename');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > 500) {
        return c.json({ success: false, message: '请选择 1-500 个需要重命名的项目' }, 400);
    }
    const normalized = items.map(item => ({
        id: item?.type === 'folder' ? item.id : String(item?.id ?? ''),
        type: item?.type,
        name: typeof item?.name === 'string' ? item.name : ''
    }));
    const userId = c.get('user').id;
    const results = [];
    for (const item of normalized) {
        try {
            const name = await renameOwnedItem(c, item.type, item.id, item.name, userId, { batchValidation: true });
            results.push({ id: item.id, type: item.type, success: true, name });
        } catch (e) {
            results.push({ id: item.id, type: item.type, success: false, message: e.message || '重命名失败' });
        }
    }
    const failed = results.filter(r => !r.success);
    if (results.length > 0) {
        audit(c, 'batch_rename', { userId: c.get('user').id, detail: `total=${results.length} failed=${failed.length}` });
    }
    return c.json({ success: failed.length === 0, results });
});

// ---- 版本历史 ----
app.get('/api/file/versions', async (c) => {
    const loaded = await getOwnedFile(c, c.req.query('messageId'));
    if (loaded.error) return loaded.error;
    const { db, user, file } = loaded;
    const list = await versions.listVersions(db, file.message_id, user.id);
    return c.json({
        success: true,
        current: { size: file.size, date: file.date, storageType: file.storage_type },
        maxVersions: versions.MAX_VERSIONS_PER_FILE,
        versions: list.map(v => ({ id: v.id, size: v.size, createdAt: v.created_at, storageType: v.storage_type }))
    });
});

app.get('/api/file/version/download', async (c) => {
    const loaded = await getOwnedFile(c, c.req.query('messageId'));
    if (loaded.error) return loaded.error;
    const { db, user, file } = loaded;
    const versionId = parseInt(c.req.query('versionId'), 10);
    if (!Number.isInteger(versionId)) return c.json({ success: false, message: '版本 ID 无效' }, 400);

    const version = await versions.getVersion(db, versionId, file.message_id, user.id);
    if (!version) return c.json({ success: false, message: '版本不存在' }, 404);

    // 历史版本与当前文件共用同一套响应逻辑（Range / ETag / 按后端读取）
    const pseudoFile = {
        message_id: `${file.message_id}@${version.id}`,
        file_id: version.file_id,
        storage_type: version.storage_type,
        storage_id: version.storage_id,
        size: version.size,
        date: version.created_at,
        mimetype: file.mimetype,
        fileName: file.fileName
    };
    try {
        return await sendFile(c, pseudoFile, { userId: user.id });
    } catch (e) {
        console.error('Version download failed:', e);
        return c.text('下载失败', 500);
    }
});

app.post('/api/file/version/restore', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    const loaded = await getOwnedFile(c, body?.messageId);
    if (loaded.error) return loaded.error;
    const { db, user, file } = loaded;

    const versionId = parseInt(body?.versionId, 10);
    if (!Number.isInteger(versionId)) return c.json({ success: false, message: '版本 ID 无效' }, 400);
    const version = await versions.getVersion(db, versionId, file.message_id, user.id);
    if (!version) return c.json({ success: false, message: '版本不存在' }, 404);

    const config = c.get('config') || {};
    const mountContext = await getWebDAVMountContext(c, db, file.folder_id, user.id, config);
    const delta = (Number(version.size) || 0) - (Number(file.size) || 0);
    if (delta > 0 && !(await data.checkQuota(db, user.id, delta))) {
        return c.json({ success: false, message: '存储空间不足' }, 413);
    }
    if (delta > 0) {
        const fileSourceId = file.storage_id
            || await lookupFolderStorageId(db, file.folder_id, c.get('config') || {});
        const sourceQuotaMsg = await sourceQuotaError(c, fileSourceId, delta);
        if (sourceQuotaMsg) return c.json({ success: false, message: sourceQuotaMsg }, 413);
    }

    const oldFile = {
        message_id: file.message_id,
        file_id: file.file_id,
        tg_message_id: file.tg_message_id,
        thumb_file_id: file.thumb_file_id,
        storage_type: file.storage_type,
        storage_id: file.storage_id,
        size: file.size
    };
    const versionSource = version.storage_id || (version.storage_type === 'webdav' ? file.storage_id : null);
    const mountedVersion = version.storage_type === 'webdav'
        && String(version.file_id || '').startsWith('.webdisk-versions/');

    if (mountContext || mountedVersion) {
        const sourceId = mountContext?.sourceId || versionSource || file.storage_id;
        const source = findStorage(config, sourceId);
        if (!source || source.type !== 'webdav' || (version.storage_type && version.storage_type !== 'webdav')
            || (versionSource && versionSource !== sourceId)) {
            return c.json({ success: false, message: '该版本不属于当前 WebDAV 存储源，无法原位恢复' }, 400);
        }
        const storage = getStorageById(sourceId, config, c.env);
        const targetKey = toSafeStorageKey(file.file_id || (mountContext
            ? joinMountedPath(mountContext.path, file.fileName)
            : buildObjectKey(user.id, file.folder_id, file.fileName)));
        if (!targetKey) return c.json({ success: false, message: '无法确定 WebDAV 文件路径' }, 400);
        const versionKey = toSafeStorageKey(version.file_id || '');
        if (!versionKey) return c.json({ success: false, message: 'WebDAV 版本对象路径无效' }, 400);

        // 挂载文件必须保持原远端路径；先复制当前内容做版本，再把选中版本复制回原路径。
        if (oldFile.file_id && oldFile.file_id !== version.file_id) {
            await archiveMountedFile(c, db, oldFile, user.id, storage, sourceId);
        }
        await storage.copy(versionKey, targetKey);
        await data.updateFile(db, file.message_id, {
            file_id: targetKey,
            size: version.size,
            date: Date.now(),
            thumb_file_id: null,
            tg_message_id: null,
            storage_type: 'webdav',
            storage_id: sourceId
        }, user.id);
        // COPY 后版本对象仍在隐藏区；先确认副本回收成功，再删除版本记录。
        await removeObjectsNow(c, [version], user.id);
        await versions.deleteVersion(db, version.id, user.id);
    } else {
        // 其他后端沿用引用转移：当前对象归档为新版本，文件直接指向历史对象。
        await data.updateFile(db, file.message_id, {
            file_id: version.file_id,
            size: version.size,
            date: Date.now(),
            thumb_file_id: version.thumb_file_id || null,
            tg_message_id: version.tg_message_id ?? null,
            storage_type: version.storage_type ?? file.storage_type ?? null,
            storage_id: version.storage_id ?? file.storage_id ?? null
        }, user.id);
        await versions.deleteVersion(db, version.id, user.id);

        if (oldFile.file_id && oldFile.file_id !== version.file_id) {
            await versions.addVersion(db, {
                messageId: oldFile.message_id,
                userId: user.id,
                fileId: oldFile.file_id,
                tgMessageId: oldFile.tg_message_id ?? null,
                thumbFileId: oldFile.thumb_file_id ?? null,
                storageType: oldFile.storage_type ?? null,
                storageId: oldFile.storage_id ?? null,
                size: Number(oldFile.size) || 0
            });
            const evicted = await versions.pruneVersions(db, oldFile.message_id, user.id);
            if (evicted.length > 0) recycleObjects(c, evicted, user.id);
        }
    }

    audit(c, 'version_restore', { userId: user.id, target: file.fileName, detail: `version=${version.id}` });
    return c.json({ success: true, size: version.size });
});

app.post('/api/file/version/delete', async (c) => {
    const denied = requireUserPermission(c, 'delete');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    const loaded = await getOwnedFile(c, body?.messageId);
    if (loaded.error) return loaded.error;
    const { db, user, file } = loaded;

    const versionId = parseInt(body?.versionId, 10);
    if (!Number.isInteger(versionId)) return c.json({ success: false, message: '版本 ID 无效' }, 400);
    const version = await versions.getVersion(db, versionId, file.message_id, user.id);
    if (!version) return c.json({ success: false, message: '版本不存在' }, 404);

    await removeObjectsNow(c, [version], user.id);
    await versions.deleteVersion(db, version.id, user.id);
    return c.json({ success: true });
});

app.post('/api/file/versions/clear', async (c) => {
    const denied = requireUserPermission(c, 'delete');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    const loaded = await getOwnedFile(c, body?.messageId);
    if (loaded.error) return loaded.error;
    const { db, user, file } = loaded;

    const list = await versions.getVersionsForFile(db, file.message_id, user.id);
    await removeObjectsNow(c, list, user.id);
    await versions.deleteVersionsForFiles(db, [file.message_id], user.id);
    return c.json({ success: true, removed: list.length });
});

// ---- 预签名直链：浏览器直接连 S3，不经过 Worker ----
app.get('/api/file/presign/:messageId', async (c) => {
    const loaded = await getOwnedFile(c, c.req.param('messageId'));
    if (loaded.error) return loaded.error;
    const { user, file } = loaded;

    if (!hasStorageObject(file)) {
        return c.json({ success: false, supported: false, message: '空文件没有可直链下载的对象' }, 400);
    }
    const storage = storageForRow(c, file);
    if (!storage || typeof storage.presignDownload !== 'function') {
        return c.json({ success: false, supported: false, message: '当前存储后端不支持直链下载（仅 S3 兼容后端支持）' }, 400);
    }
    try {
        const url = await storage.presignDownload(file.file_id, {
            expires: 3600,
            filename: file.fileName,
            contentType: file.mimetype
        });
        // 直链下载不经过 Worker，只能在生成链接时计数；
        // 同一文件 60 秒内只计一次用量，避免重试 / 重复点击把用量刷高。
        // 但“最近访问”必须每次点击都记（用户点了下载就该出现在“最近”里），
        // 所以两者用不同的去重口径。
        const kv = c.env.CONFIG_KV;
        const dedupeKey = `presign_counted:${user.id}:${file.message_id}`;
        let alreadyCounted = false;
        if (kv) {
            // 本地 miniflare / 无 KV 的部署也要能正常计数
            let cached = null;
            try {
                cached = await kv.get(dedupeKey);
            } catch (e) {
                cached = null;
            }
            alreadyCounted = !!cached;
            if (!alreadyCounted) {
                try {
                    await kv.put(dedupeKey, '1', { expirationTtl: 60 });
                } catch (e) {
                    // KV 写入失败时仍然计数
                }
            }
        }
        if (!alreadyCounted) recordUsage(c, user.id, 'download', Number(file.size) || 0);
        markOpened(c, file);
        return c.json({ success: true, supported: true, url, expiresIn: 3600 });
    } catch (e) {
        return c.json({ success: false, message: '生成直链失败: ' + e.message }, 500);
    }
});

async function getWebDAVMountContext(c, db, folderId, userId, config = {}, { includeDeleted = false } = {}) {
    const location = await resolveMountedFolderPath(db, folderId, userId, { includeDeleted });
    if (!location) return null;
    const aliasContext = await data.getMountContext(db, folderId, userId);
    const requestUser = c?.get('user');
    const canViewHidden = !!requestUser && (requestUser.isAdmin
        || (Number(requestUser.id) === Number(userId) && hasUserPermission(requestUser, 'viewHidden')));
    // 每个用户都通过自己的 aliasFolderId 进入同一个全局挂载根；mountFolderId 则是拥有者的根 ID。
    // 校验两者时必须比较本地解析出的根与 aliasFolderId，不能将不同用户的目录 ID 混用。
    if (!aliasContext || (aliasContext.isHidden && !canViewHidden)
        || String(aliasContext.aliasFolderId) !== String(location.mountRootId)
        || String(aliasContext.sourceId) !== String(location.sourceId)) return null;
    const source = findStorage(config, location.sourceId);
    if (!source || source.type !== 'webdav') return null;
    return { ...location, source, aliasContext, ownerUserId: aliasContext.ownerUserId };
}

// 全局挂载内容被永久删除后，清理所有用户指向同一远端对象的本地镜像。
async function purgeWebDAVMirrorRecords(c, sourceId, fileKeys = [], folderPaths = []) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const storage = c.get('storage');
    const resolveStorage = (row) => resolveStorageForFile(row, config, c.env, storage);
    return data.purgeWebDAVMirrorRecords(db, sourceId, fileKeys, folderPaths, { storage, resolveStorage, config });
}

async function detachGlobalMountForRequest(c, db, mountFolderId, {
    clearAutoCreated = true,
    preserveRegistry = false
} = {}) {
    const config = c.get('config') || {};
    const storage = c.get('storage');
    const mount = await db.get('SELECT mount_source_id FROM folders WHERE id = ?', [mountFolderId]);
    const resolveStorage = (row) => resolveStorageForCleanup(row, config, c.env || {}, storage, mount?.mount_source_id);
    return data.detachStorageMount(db, mountFolderId, { storage, resolveStorage, clearAutoCreated, preserveRegistry });
}

async function collectWebDAVDeleteTargets(c, db, userId, fileIds, folderIds, config) {
    const bySource = new Map();
    const getTarget = (sourceId) => {
        if (!bySource.has(sourceId)) bySource.set(sourceId, { fileKeys: new Set(), folderPaths: new Set() });
        return bySource.get(sourceId);
    };

    for (const file of await data.getFilesByIds(db, fileIds, userId, { includeDeleted: true, ...userFolderOptions(c) })) {
        const context = await getWebDAVMountContext(c, db, file.folder_id, userId, config, { includeDeleted: true });
        if (!context) continue;
        const key = toSafeStorageKey(file.file_id || joinMountedPath(context.path, file.fileName));
        if (!key) throw new Error('WebDAV 对象路径无效，未执行删除');
        getTarget(context.sourceId).fileKeys.add(key);
    }
    for (const folderId of folderIds) {
        const folder = await db.get('SELECT id FROM folders WHERE id = ? AND user_id = ?', [folderId, userId]);
        if (!folder) continue;
        const context = await getWebDAVMountContext(c, db, folderId, userId, config, { includeDeleted: true });
        if (context) getTarget(context.sourceId).folderPaths.add(context.path);
    }
    return bySource;
}

// Do not discard mounted-item metadata until the upstream delete has been confirmed.
// A failed or partially completed delete can safely be retried because 404 is idempotent.
async function deleteWebDAVTargets(c, targetsBySource) {
    const config = c.get('config') || {};
    for (const [sourceId, targets] of targetsBySource) {
        const source = findStorage(config, sourceId);
        if (!source || source.type !== 'webdav') throw new Error('挂载对应的 WebDAV 存储源不可用');
        const storage = getStorageById(sourceId, config, c.env);

        const allPaths = [...new Set([...targets.folderPaths].map(path => normalizeMountPath(path)))];
        if (allPaths.some(path => path === null || path === '/')) {
            throw new Error('不能通过删除操作清空 WebDAV 源根目录');
        }
        const folderPaths = allPaths
            .map(path => toSafeStorageKey(path))
            .filter(Boolean)
            .filter(path => !allPaths.some(parent => {
                const parentKey = toSafeStorageKey(parent);
                return parentKey && parentKey !== path && path.startsWith(`${parentKey}/`);
            }))
            .sort((a, b) => a.localeCompare(b));
        for (const path of folderPaths) await storage.deleteDirectory(path);

        const fileKeys = [...new Set([...targets.fileKeys].map(key => toSafeStorageKey(key)))];
        if (fileKeys.some(key => !key)) throw new Error('WebDAV 对象路径无效，未删除本地镜像');
        const standaloneKeys = fileKeys.filter(key => !folderPaths.some(prefix => key === prefix || key.startsWith(`${prefix}/`)));
        for (let i = 0; i < standaloneKeys.length; i += 5) {
            const chunk = standaloneKeys.slice(i, i + 5);
            const results = await Promise.allSettled(chunk.map(key => storage.deleteObject(key)));
            const failures = results.flatMap((result, index) => result.status === 'rejected'
                ? [`${chunk[index]}: ${result.reason?.message || '未知错误'}`]
                : []);
            if (failures.length) throw new Error(`WebDAV 删除对象失败：${failures.join('；')}`);
        }
    }
}

function mountedKeyIsWithin(parentKey, key) {
    return parentKey === key || key.startsWith(`${parentKey}/`);
}

async function getWebDAVMountAliasRoots(db, mountFolderId, sourceId) {
    const ownerRoot = await db.get(
        'SELECT id, user_id, mount_source_id, mount_path FROM folders WHERE id = ?',
        [mountFolderId]
    );
    if (!ownerRoot || String(ownerRoot.mount_source_id || '') !== String(sourceId)) {
        throw new Error('全局 WebDAV 挂载已变化，无法同步回收站状态');
    }

    const mappings = await db.all(
        'SELECT user_id, alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? ORDER BY user_id, alias_folder_id',
        [mountFolderId]
    );
    if (!mappings.some(row => String(row.user_id) === String(ownerRoot.user_id)
        && String(row.alias_folder_id) === String(mountFolderId))) {
        mappings.unshift({ user_id: ownerRoot.user_id, alias_folder_id: mountFolderId });
    }

    const aliases = [];
    const seen = new Set();
    for (const mapping of mappings) {
        const key = `${mapping.user_id}:${mapping.alias_folder_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const folder = await db.get(
            `SELECT id, user_id, mount_source_id, mount_path
             FROM folders WHERE id = ? AND user_id = ?`,
            [mapping.alias_folder_id, mapping.user_id]
        );
        if (!folder) continue;
        const context = await data.getMountContext(db, folder.id, folder.user_id);
        const isOwnerRoot = String(folder.user_id) === String(ownerRoot.user_id)
            && String(folder.id) === String(mountFolderId)
            && String(folder.mount_source_id || '') === String(sourceId);
        if (context) {
            if (String(context.mountFolderId) !== String(mountFolderId)
                || String(context.sourceId || '') !== String(sourceId)
                || String(context.aliasFolderId) !== String(folder.id)) continue;
        } else if (!isOwnerRoot) {
            continue;
        }
        const mountPath = normalizeMountPath(context?.mountPath || folder.mount_path || ownerRoot.mount_path || '/');
        if (mountPath === null) throw new Error('WebDAV 挂载路径无效，无法同步回收站状态');
        aliases.push({ userId: folder.user_id, aliasFolderId: folder.id, mountPath });
    }
    return aliases;
}

async function ensureMountedFolderPathForAlias(db, alias, sourceId, remoteFolderPath) {
    const targetPath = normalizeMountPath(remoteFolderPath || '/');
    const rootPath = normalizeMountPath(alias.mountPath || '/');
    const rootKey = toSafeStorageKey(rootPath);
    const targetKey = toSafeStorageKey(targetPath);
    if (targetPath === null || rootPath === null || rootKey === null || targetKey === null
        || (rootKey && targetKey !== rootKey && !targetKey.startsWith(`${rootKey}/`))) {
        throw new Error('回收站路径不在全局 WebDAV 挂载范围内');
    }
    if (targetPath === rootPath) return { folderId: alias.aliasFolderId, pathFolderIds: [] };

    const relative = rootKey ? targetKey.slice(rootKey.length + 1) : targetKey;
    let parentId = alias.aliasFolderId;
    let currentPath = rootPath;
    const pathFolderIds = [];
    for (const rawSegment of relative.split('/').filter(Boolean)) {
        currentPath = joinMountedPath(currentPath, rawSegment);
        const name = data.sanitizeName(rawSegment);
        if (!name) throw new Error('WebDAV 挂载目录名称无效');

        let child = await db.get(
            `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path
             FROM folders
             WHERE parent_id = ? AND user_id = ? AND storage_id = ?
               AND mount_source_id IS NULL AND mount_path = ?
             ORDER BY id LIMIT 1`,
            [parentId, alias.userId, sourceId, currentPath]
        );
        if (!child) {
            child = await db.get(
                `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path
                 FROM folders WHERE parent_id = ? AND user_id = ? AND name = ?
                 ORDER BY id LIMIT 1`,
                [parentId, alias.userId, name]
            );
            if (child) {
                const existingPath = child.mount_path ? normalizeMountPath(child.mount_path) : null;
                if (child.mount_source_id || (child.storage_id && String(child.storage_id) !== String(sourceId))
                    || (existingPath && existingPath !== currentPath)) {
                    throw new Error(`用户目录与共享 WebDAV 路径冲突：${name}`);
                }
                await db.run(
                    'UPDATE folders SET storage_id = ?, mount_path = ? WHERE id = ? AND user_id = ?',
                    [sourceId, currentPath, child.id, alias.userId]
                );
            } else {
                const created = await data.createFolder(db, name, parentId, alias.userId, sourceId, { mountPath: currentPath });
                child = await db.get(
                    `SELECT id, name, parent_id, storage_id, mount_source_id, mount_path
                     FROM folders WHERE id = ? AND user_id = ?`,
                    [created.id, alias.userId]
                );
                if (!child) throw new Error(`无法创建共享挂载目录镜像：${name}`);
            }
        }
        parentId = child.id;
        pathFolderIds.push(Number(child.id));
    }
    return { folderId: parentId, pathFolderIds };
}

async function ensureMountedFileMirrorIds(db, alias, sourceId, target, parentFolderId) {
    const key = toSafeStorageKey(target.key || '');
    const fileName = data.sanitizeName(target.fileName);
    if (!key || isReservedWebDAVPath(key) || !fileName) throw new Error('共享 WebDAV 文件路径无效');
    const variants = [...new Set([key, `/${key}`])];
    const candidates = await db.all(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id, folder_id, storage_id, storage_type
         FROM files WHERE user_id = ? AND file_id IN (?, ?)
           AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))`,
        [alias.userId, variants[0], variants[1], sourceId]
    );
    const rows = [];
    for (const candidate of candidates) {
        const location = await resolveMountedFolderPath(db, candidate.folder_id, alias.userId, { includeDeleted: true });
        if (location && String(location.sourceId) === String(sourceId)
            && String(location.mountRootId) === String(alias.aliasFolderId)
            && toSafeStorageKey(candidate.file_id || '') === key) rows.push(candidate);
    }
    if (!rows.length) {
        const emptyKeyRows = await db.all(
            `SELECT CAST(message_id AS TEXT) AS message_id, file_id, folder_id, storage_id, storage_type
             FROM files WHERE user_id = ? AND folder_id = ? AND fileName = ? AND file_id = ''
               AND (storage_id = ? OR storage_id IS NULL) ORDER BY id`,
            [alias.userId, parentFolderId, fileName, sourceId]
        );
        rows.push(...emptyKeyRows);
    }

    if (!rows.length) {
        const result = await data.addFile(db, {
            message_id: crypto.randomUUID(),
            fileName,
            mimetype: target.mimetype || 'application/octet-stream',
            file_id: key,
            date: Number(target.date) || Date.now(),
            size: Number(target.size) || 0
        }, parentFolderId, alias.userId, 'webdav', sourceId);
        return [String(result.fileId)];
    }

    for (const row of rows) {
        await db.run(
            `UPDATE files SET fileName = ?, mimetype = COALESCE(?, mimetype),
                              size = COALESCE(?, size), date = COALESCE(?, date),
                              folder_id = ?, file_id = ?, storage_type = 'webdav', storage_id = ?
             WHERE message_id = ? AND user_id = ?`,
            [fileName, target.mimetype || null, Number.isFinite(Number(target.size)) ? Number(target.size) : null,
                Number.isFinite(Number(target.date)) ? Number(target.date) : null,
                parentFolderId, key, sourceId, row.message_id, alias.userId]
        );
    }
    return [...new Set(rows.map(row => String(row.message_id)))];
}

async function collectMountedSubtreeMirrorIds(db, alias, sourceId, folderId, remoteFolderPath) {
    const baseKey = toSafeStorageKey(remoteFolderPath || '');
    if (!baseKey) throw new Error('不能把 WebDAV 源根目录放入回收站');
    const subtree = await data.getFolderDeletionData(db, folderId, alias.userId);
    const folderIds = new Set();
    const fileIds = new Set();
    for (const folder of subtree.folders) {
        const location = await resolveMountedFolderPath(db, folder.id, alias.userId, { includeDeleted: true });
        if (!location || String(location.sourceId) !== String(sourceId)
            || String(location.mountRootId) !== String(alias.aliasFolderId)) continue;
        const key = toSafeStorageKey(location.path || '');
        if (key && mountedKeyIsWithin(baseKey, key)) folderIds.add(Number(folder.id));
    }
    for (const file of subtree.files) {
        const location = await resolveMountedFolderPath(db, file.folder_id, alias.userId, { includeDeleted: true });
        if (!location || String(location.sourceId) !== String(sourceId)
            || String(location.mountRootId) !== String(alias.aliasFolderId)) continue;
        let key = toSafeStorageKey(file.file_id || '');
        if (!key) key = toSafeStorageKey(joinMountedPath(location.path, file.fileName));
        if (!key || isReservedWebDAVPath(key) || !mountedKeyIsWithin(baseKey, key)) continue;
        fileIds.add(String(file.message_id));
    }
    return { fileIds: [...fileIds], folderIds: [...folderIds] };
}

async function updateMountedTrashState(db, alias, fileIds, folderIds, deleted, deletedAt = Date.now()) {
    const fileList = [...new Set((fileIds || []).map(String))];
    const folderList = [...new Set((folderIds || []).map(Number).filter(Number.isInteger))];
    for (let i = 0; i < fileList.length; i += data.SQL_CHUNK_SIZE) {
        const chunk = fileList.slice(i, i + data.SQL_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        if (deleted) {
            await db.run(
                `UPDATE files SET is_deleted = 1, deleted_at = ?, share_token = NULL,
                                  share_expires_at = NULL, share_password = NULL
                 WHERE user_id = ? AND message_id IN (${placeholders})`,
                [deletedAt, alias.userId, ...chunk]
            );
        } else {
            await db.run(
                `UPDATE files SET is_deleted = 0, deleted_at = NULL
                 WHERE user_id = ? AND message_id IN (${placeholders})`,
                [alias.userId, ...chunk]
            );
        }
        if (deleted) await shares.deleteSharesForItems(db, 'file', chunk, alias.userId);
    }
    for (let i = 0; i < folderList.length; i += data.SQL_CHUNK_SIZE) {
        const chunk = folderList.slice(i, i + data.SQL_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(',');
        if (deleted) {
            await db.run(
                `UPDATE folders SET is_deleted = 1, deleted_at = ?, share_token = NULL,
                                    share_expires_at = NULL, share_password = NULL
                 WHERE user_id = ? AND id IN (${placeholders})`,
                [deletedAt, alias.userId, ...chunk]
            );
        } else {
            await db.run(
                `UPDATE folders SET is_deleted = 0, deleted_at = NULL
                 WHERE user_id = ? AND id IN (${placeholders})`,
                [alias.userId, ...chunk]
            );
        }
        if (deleted) await shares.deleteSharesForItems(db, 'folder', chunk, alias.userId);
    }
}

async function applyMountedWebDAVTrashState(c, group, deleted) {
    const db = c.get('db');
    const aliases = await getWebDAVMountAliasRoots(db, group.mountFolderId, group.sourceId);
    const deletedAt = Date.now();
    for (const alias of aliases) {
        const fileIds = new Set();
        const folderIds = new Set();
        for (const target of group.files || []) {
            const parent = await ensureMountedFolderPathForAlias(db, alias, group.sourceId, target.parentPath);
            const ids = await ensureMountedFileMirrorIds(db, alias, group.sourceId, target, parent.folderId);
            for (const id of ids) fileIds.add(id);
            if (!deleted) for (const id of parent.pathFolderIds) folderIds.add(id);
        }
        for (const target of group.folders || []) {
            const targetFolder = await ensureMountedFolderPathForAlias(db, alias, group.sourceId, target.path);
            const subtreeIds = await collectMountedSubtreeMirrorIds(
                db, alias, group.sourceId, targetFolder.folderId, target.path
            );
            for (const id of subtreeIds.fileIds) fileIds.add(id);
            for (const id of subtreeIds.folderIds) folderIds.add(id);
            if (!deleted) for (const id of targetFolder.pathFolderIds) folderIds.add(id);
        }
        await updateMountedTrashState(db, alias, [...fileIds], [...folderIds], deleted, deletedAt);
    }
}

function getMountedWebDAVTrashGroup(groups, context) {
    const mountFolderId = context.aliasContext?.mountFolderId;
    if (!mountFolderId) throw new Error('无法确定全局 WebDAV 挂载归属');
    const key = `${context.sourceId}:${mountFolderId}`;
    if (!groups.has(key)) {
        groups.set(key, { sourceId: context.sourceId, mountFolderId, files: [], folders: [] });
    }
    return groups.get(key);
}

async function getMountedWebDAVTrashFileTarget(c, db, file, userId, config) {
    const context = await getWebDAVMountContext(c, db, file.folder_id, userId, config, { includeDeleted: true });
    if (!context || !file.file_id) return null;
    const key = toSafeStorageKey(file.file_id || joinMountedPath(context.path, file.fileName));
    if (!key || isReservedWebDAVPath(key)) return null;
    return {
        context,
        target: {
            key,
            parentPath: context.path,
            fileName: file.fileName,
            mimetype: file.mimetype,
            size: file.size,
            date: file.date
        }
    };
}

async function getMountedWebDAVTrashFolderTarget(c, db, folderId, userId, config) {
    const context = await getWebDAVMountContext(c, db, folderId, userId, config, { includeDeleted: true });
    if (!context || context.isMountRoot) return null;
    return { context, target: { path: context.path } };
}

async function permanentlyDeleteMountedWebDAVTrashGroups(c, groups) {
    const targetsBySource = new Map();
    for (const group of groups.values()) {
        if (!targetsBySource.has(group.sourceId)) {
            targetsBySource.set(group.sourceId, { fileKeys: new Set(), folderPaths: new Set() });
        }
        const targets = targetsBySource.get(group.sourceId);
        for (const file of group.files || []) targets.fileKeys.add(file.key);
        for (const folder of group.folders || []) targets.folderPaths.add(folder.path);
    }
    await deleteWebDAVTargets(c, targetsBySource);
    for (const [sourceId, targets] of targetsBySource) {
        await purgeWebDAVMirrorRecords(c, sourceId, [...targets.fileKeys], [...targets.folderPaths]);
    }
}

async function purgeMountedWebDAVTrashForUser(c, userId) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const contents = await data.getTrashContents(db, userId, {
        allowHiddenMounts: userHasPermission(c, 'viewHidden'),
        allowLocked: true
    });
    const fileRows = await data.getFilesByIds(db, contents.files.map(file => String(file.message_id)), userId, {
        includeDeleted: true,
        ...userFolderOptions(c)
    });
    if (!userHasPermission(c, 'passwordBypass')) {
        for (const file of fileRows) {
            if (await data.isFolderPathLocked(db, file.folder_id, userId)) {
                throw new Error('回收站中包含已加密路径内的文件，无法清空');
            }
        }
        for (const folder of contents.folders) {
            if (await data.isFolderPathLocked(db, folder.id, userId)
                || await data.findLockedDescendantName(db, [folder.id], userId)) {
                throw new Error('回收站中包含受密码保护的目录，无法清空');
            }
        }
    }

    const groups = new Map();
    for (const file of fileRows) {
        if (!file.is_deleted && !file.deleted_at) continue;
        const mounted = await getMountedWebDAVTrashFileTarget(c, db, file, userId, config);
        if (mounted) getMountedWebDAVTrashGroup(groups, mounted.context).files.push(mounted.target);
    }
    for (const folder of contents.folders) {
        const mounted = await getMountedWebDAVTrashFolderTarget(c, db, folder.id, userId, config);
        if (mounted) getMountedWebDAVTrashGroup(groups, mounted.context).folders.push(mounted.target);
    }
    if (groups.size) await permanentlyDeleteMountedWebDAVTrashGroups(c, groups);
}

async function purgeExpiredMountedWebDAVTrash(c, cutoff) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const groups = new Map();
    const files = await db.all(
        `SELECT CAST(fi.message_id AS TEXT) AS message_id, fi.fileName, fi.file_id, fi.folder_id,
                fi.user_id, fi.storage_id, fi.storage_type, fi.mimetype, fi.size, fi.date
         FROM files fi LEFT JOIN folders parent ON parent.id = fi.folder_id AND parent.user_id = fi.user_id
         WHERE fi.is_deleted = 1 AND fi.deleted_at < ?
           AND (parent.is_deleted = 0 OR parent.is_deleted IS NULL)`,
        [cutoff]
    );
    for (const file of files) {
        if (!file.file_id || await data.isFolderPathLocked(db, file.folder_id, file.user_id)) continue;
        const location = await resolveMountedFolderPath(db, file.folder_id, file.user_id, { includeDeleted: true });
        if (!location) continue;
        const aliasContext = await data.getMountContext(db, location.mountRootId, file.user_id);
        const source = findStorage(config, location.sourceId);
        if (!aliasContext || aliasContext.isHidden || !source || source.type !== 'webdav') continue;
        const key = toSafeStorageKey(file.file_id || joinMountedPath(location.path, file.fileName));
        if (!key || isReservedWebDAVPath(key)) continue;
        const context = { sourceId: location.sourceId, aliasContext };
        getMountedWebDAVTrashGroup(groups, context).files.push({
            key,
            parentPath: location.path,
            fileName: file.fileName,
            mimetype: file.mimetype,
            size: file.size,
            date: file.date
        });
    }

    const folders = await db.all(
        `SELECT f.id, f.user_id, f.mount_source_id
         FROM folders f LEFT JOIN folders parent ON parent.id = f.parent_id AND parent.user_id = f.user_id
         WHERE f.is_deleted = 1 AND f.deleted_at < ?
           AND (f.parent_id IS NULL OR parent.is_deleted = 0 OR parent.is_deleted IS NULL)`,
        [cutoff]
    );
    for (const folder of folders) {
        if (folder.mount_source_id || await data.isFolderPathLocked(db, folder.id, folder.user_id)
            || await data.findLockedDescendantName(db, [folder.id], folder.user_id)) continue;
        const location = await resolveMountedFolderPath(db, folder.id, folder.user_id, { includeDeleted: true });
        if (!location || location.isMountRoot || location.path === '/') continue;
        const aliasContext = await data.getMountContext(db, location.mountRootId, folder.user_id);
        const source = findStorage(config, location.sourceId);
        if (!aliasContext || aliasContext.isHidden || !source || source.type !== 'webdav') continue;
        getMountedWebDAVTrashGroup(groups, { sourceId: location.sourceId, aliasContext })
            .folders.push({ path: location.path });
    }
    if (groups.size) await permanentlyDeleteMountedWebDAVTrashGroups(c, groups);
}

function isLegacyWebDAVObjectKey(key) {
    return /^\d+\/\d+\/[0-9a-f-]{20,}(?:\.[A-Za-z0-9]{1,10})?$/i.test(String(key || ''));
}

function filterMountedWebDAVContents(contents, remoteListing, { preserveUnversioned = false } = {}) {
    const baseKey = toSafeStorageKey(remoteListing.path);
    contents.files = contents.files.filter(file => {
        const key = toSafeStorageKey(file.file_id || '');
        if (!key) return true;
        const underMount = !baseKey || key === baseKey || key.startsWith(`${baseKey}/`);
        if (!underMount) return true;
        const belongsToMountedSource = file.storage_id === remoteListing.sourceId
            || (!file.storage_id && file.storage_type === 'webdav');
        if (!belongsToMountedSource) return true;
        const relative = baseKey ? key.slice(baseKey.length).replace(/^\/+/, '') : key;
        if (isLegacyWebDAVObjectKey(relative) || (preserveUnversioned && file.remote_sync_token == null)) return true;
        return remoteListing.files.has(key);
    });
    contents.folders = contents.folders.filter(child => {
        if (!child.storage_id || child.storage_id !== remoteListing.sourceId || !child.mount_path || child.mount_source_id) return true;
        if (!mountPathHasChild(remoteListing.path, child.mount_path)) return true;
        if (preserveUnversioned && child.remote_sync_token == null) return true;
        return remoteListing.folders.has(normalizeMountPath(child.mount_path));
    });
    return contents;
}

function stripRemoteSyncTokens(contents) {
    for (const file of contents.files || []) delete file.remote_sync_token;
    for (const folder of contents.folders || []) delete folder.remote_sync_token;
    return contents;
}

async function buildMountedWebDAVSyncSnapshot(c, folder, userId, remoteListing) {
    const contents = await data.getFolderContents(c.get('db'), folder.id, userId, {
        ...userFolderOptions(c),
        includeRemoteSyncToken: true
    });
    return stripRemoteSyncTokens(filterMountedWebDAVContents(contents, remoteListing, { preserveUnversioned: true }));
}

async function getMountedWebDAVSyncSnapshot(db, userId, folderId, syncToken) {
    if (!syncToken) return null;
    const row = await db.get(
        `SELECT folders_json, files_json FROM mounted_folder_sync_snapshots
         WHERE user_id = ? AND folder_id = ? AND sync_token = ?`,
        [userId, folderId, syncToken]
    );
    if (!row) return null;
    try {
        const folders = JSON.parse(row.folders_json);
        const files = JSON.parse(row.files_json);
        if (!Array.isArray(folders) || !Array.isArray(files)) return null;
        return { folders, files };
    } catch (error) {
        console.error('读取挂载目录已发布快照失败:', error);
        return null;
    }
}

async function ensureMountedWebDAVSyncSnapshot(c, folder, userId) {
    const db = c.get('db');
    const state = await db.get(
        `SELECT completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?`,
        [userId, folder.id]
    );
    const token = state?.completed_token || `baseline-${userId}-${folder.id}`;
    if (await getMountedWebDAVSyncSnapshot(db, userId, folder.id, token)) return token;

    // Adopt the existing local mirror as the first complete snapshot before a background
    // reconciliation is allowed to mark any rows as in-progress.
    const contents = await data.getFolderContents(db, folder.id, userId, {
        ...userFolderOptions(c),
        includeRemoteSyncToken: true
    });
    stripRemoteSyncTokens(contents);
    const now = Date.now();
    await db.runBatch([
        {
            sql: `INSERT OR IGNORE INTO mounted_folder_sync_snapshots
                      (user_id, folder_id, sync_token, folders_json, files_json, created_at)
                  VALUES (?, ?, ?, ?, ?, ?)`,
            params: [userId, folder.id, token, JSON.stringify(contents.folders), JSON.stringify(contents.files), now]
        },
        {
            sql: `INSERT INTO mounted_folder_sync_state
                      (user_id, folder_id, status, completed_token, completed_at)
                  VALUES (?, ?, 'idle', ?, ?)
                  ON CONFLICT(user_id, folder_id) DO UPDATE SET
                      completed_token = COALESCE(mounted_folder_sync_state.completed_token, excluded.completed_token),
                      completed_at = CASE WHEN mounted_folder_sync_state.completed_token IS NULL
                                          THEN excluded.completed_at ELSE mounted_folder_sync_state.completed_at END`,
            params: [userId, folder.id, token, now]
        }
    ]);
    const publishedState = await db.get(
        `SELECT completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?`,
        [userId, folder.id]
    );
    return publishedState?.completed_token || token;
}

function filterUnpublishedMountedWebDAVContents(contents, context) {
    const baseKey = toSafeStorageKey(context.path);
    contents.files = contents.files.filter(file => {
        const key = toSafeStorageKey(file.file_id || '');
        if (!key) return true;
        const underMount = !baseKey || key === baseKey || key.startsWith(`${baseKey}/`);
        if (!underMount) return true;
        const belongsToMountedSource = file.storage_id === context.sourceId
            || (!file.storage_id && file.storage_type === 'webdav');
        if (!belongsToMountedSource) return true;
        const relative = baseKey ? key.slice(baseKey.length).replace(/^\/+/, '') : key;
        if (isLegacyWebDAVObjectKey(relative)) return true;
        return file.remote_sync_token == null;
    });
    contents.folders = contents.folders.filter(child => {
        if (!child.storage_id || child.storage_id !== context.sourceId || !child.mount_path || child.mount_source_id) return true;
        if (!mountPathHasChild(context.path, child.mount_path)) return true;
        return child.remote_sync_token == null;
    });
    return contents;
}

function mergeMountedWebDAVSnapshot(snapshot, current, revision) {
    const foldersById = new Map((current.folders || []).map(folder => [String(folder.id), folder]));
    const filesById = new Map((current.files || []).map(file => [String(file.message_id || file.id), file]));
    const includedFolders = new Set();
    const includedFiles = new Set();

    const folders = [];
    for (const published of snapshot.folders || []) {
        const id = String(published.id);
        const live = foldersById.get(id);
        if (!live) continue;
        includedFolders.add(id);
        folders.push(live.remote_sync_token == null || live.remote_sync_token === revision
            ? live
            : { ...published, encrypted_id: live.encrypted_id, is_locked: live.is_locked });
    }
    for (const live of current.folders || []) {
        const id = String(live.id);
        if (!includedFolders.has(id) && live.remote_sync_token == null) folders.push(live);
    }

    const files = [];
    for (const published of snapshot.files || []) {
        const id = String(published.message_id || published.id);
        const live = filesById.get(id);
        if (!live) continue;
        includedFiles.add(id);
        files.push(live.remote_sync_token == null || live.remote_sync_token === revision ? live : published);
    }
    for (const live of current.files || []) {
        const id = String(live.message_id || live.id);
        if (!includedFiles.has(id) && live.remote_sync_token == null) files.push(live);
    }

    folders.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    files.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    return { folders, files };
}

async function publishMountedWebDAVSyncSnapshot(db, userId, folderId, syncToken, contents) {
    const now = Date.now();
    const results = await db.runBatch([
        {
            sql: `INSERT INTO mounted_folder_sync_snapshots
                      (user_id, folder_id, sync_token, folders_json, files_json, created_at)
                  VALUES (?, ?, ?, ?, ?, ?)
                  ON CONFLICT(user_id, folder_id, sync_token) DO UPDATE SET
                      folders_json = excluded.folders_json,
                      files_json = excluded.files_json,
                      created_at = excluded.created_at`,
            params: [userId, folderId, syncToken, JSON.stringify(contents.folders), JSON.stringify(contents.files), now]
        },
        {
            sql: `UPDATE mounted_folder_sync_state
                  SET status = 'complete', active_token = NULL, completed_token = ?, completed_at = ?
                  WHERE user_id = ? AND folder_id = ? AND active_token = ?`,
            params: [syncToken, now, userId, folderId, syncToken]
        },
        {
            sql: `DELETE FROM mounted_folder_sync_snapshots
                  WHERE user_id = ? AND folder_id = ? AND sync_token != ?
                    AND EXISTS (
                        SELECT 1 FROM mounted_folder_sync_state
                        WHERE user_id = ? AND folder_id = ? AND completed_token = ?
                    )`,
            params: [userId, folderId, syncToken, userId, folderId, syncToken]
        }
    ]);
    return Number(results?.[1]?.meta?.changes) > 0;
}

async function markMountedWebDAVSyncFailed(db, userId, folderId, syncToken) {
    await db.run(
        `UPDATE mounted_folder_sync_state
         SET status = 'failed', active_token = NULL
         WHERE user_id = ? AND folder_id = ? AND active_token = ?`,
        [userId, folderId, syncToken]
    );
}

async function invalidateMountedWebDAVSyncSnapshot(db, userId, folderId) {
    await db.run(
        `UPDATE mounted_folder_sync_state
         SET status = 'idle', active_token = NULL, completed_token = NULL, completed_at = NULL
         WHERE user_id = ? AND folder_id = ? AND status != 'running'`,
        [userId, folderId]
    );
}

async function markRemoteSyncRows(db, table, keyColumn, userId, ids, token) {
    if (!ids.length) return;
    const chunkSize = Math.max(1, data.SQL_CHUNK_SIZE - 2);
    for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize);
        await db.run(
            `UPDATE ${table} SET remote_sync_token = ? WHERE user_id = ? AND ${keyColumn} IN (${chunk.map(() => '?').join(',')})`,
            [token, userId, ...chunk]
        );
    }
}

async function syncMountedWebDAVFolder(c, folder, userId = c.get('user').id, syncToken = null) {
    const db = c.get('db');
    const config = c.get('config') || {};
    const context = await getWebDAVMountContext(c, db, folder.id, userId, config);
    if (!context) return null;

    const storage = getStorageById(context.sourceId, config, c.env);
    if (typeof storage.listDirectory !== 'function') return null;
    const listing = await storage.listDirectory(context.path);
    if (syncToken) {
        const state = await db.get(
            'SELECT active_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
            [userId, folder.id]
        );
        if (state?.active_token !== syncToken) return null;
    }
    const folderPaths = new Set();
    const folderIds = new Set();
    const remoteFileKeys = new Set();
    for (const remote of listing.files || []) {
        const key = toSafeStorageKey(remote.fileId || '');
        if (key && data.sanitizeName(remote.name)) remoteFileKeys.add(key);
    }
    const remoteFolderPaths = new Set();
    for (const remote of listing.folders || []) {
        const name = data.sanitizeName(remote.name);
        const path = name ? normalizeMountPath(remote.path || joinMountedPath(context.path, remote.name)) : null;
        if (path) remoteFolderPaths.add(path);
    }
    const now = Date.now();
    const mountedFolderCache = new Map();
    const getCachedMountedContext = (folderId) => {
        const key = String(folderId);
        if (!mountedFolderCache.has(key)) {
            mountedFolderCache.set(key, getWebDAVMountContext(c, db, folderId, userId, config));
        }
        return mountedFolderCache.get(key);
    };

    if (syncToken) {
        const pendingToken = `pending:${syncToken}`;
        const baseKey = toSafeStorageKey(context.path);
        const existingFiles = await db.all(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, file_id FROM files
             WHERE folder_id = ? AND user_id = ?
               AND (storage_id = ? OR (storage_id IS NULL AND storage_type = 'webdav'))`,
            [folder.id, userId, context.sourceId]
        );
        const staleFileIds = [];
        const currentFileIds = [];
        for (const file of existingFiles) {
            const key = toSafeStorageKey(file.file_id || '');
            const underMount = !!key && (!baseKey || key === baseKey || key.startsWith(`${baseKey}/`));
            if (!underMount) continue;
            (remoteFileKeys.has(key) ? currentFileIds : staleFileIds).push(file.message_id);
        }
        await markRemoteSyncRows(db, 'files', 'message_id', userId, staleFileIds, pendingToken);
        await markRemoteSyncRows(db, 'files', 'message_id', userId, currentFileIds, syncToken);

        const existingFolders = await db.all(
            `SELECT id, mount_path FROM folders
             WHERE parent_id = ? AND user_id = ? AND storage_id = ? AND mount_source_id IS NULL
               AND mount_path IS NOT NULL AND is_deleted = 0 AND deleted_at IS NULL`,
            [folder.id, userId, context.sourceId]
        );
        const staleFolderIds = [];
        const currentFolderIds = [];
        for (const child of existingFolders) {
            const path = normalizeMountPath(child.mount_path);
            if (!path || !mountPathHasChild(context.path, path)) continue;
            (remoteFolderPaths.has(path) ? currentFolderIds : staleFolderIds).push(child.id);
        }
        await markRemoteSyncRows(db, 'folders', 'id', userId, staleFolderIds, pendingToken);
        await markRemoteSyncRows(db, 'folders', 'id', userId, currentFolderIds, syncToken);
    }

    for (const remote of listing.folders || []) {
        const path = normalizeMountPath(remote.path || joinMountedPath(context.path, remote.name));
        const name = data.sanitizeName(remote.name);
        if (!path || !name) continue;

        let local = await db.get(
            'SELECT id, name, parent_id, storage_id, mount_source_id, mount_path, is_deleted, deleted_at FROM folders WHERE user_id = ? AND mount_path = ? AND storage_id = ? ORDER BY id LIMIT 1',
            [userId, path, context.sourceId]
        );
        if (local && (local.is_deleted || local.deleted_at)) continue;
        if (local && local.mount_source_id) continue;
        if (local) {
            const existingContext = await getCachedMountedContext(local.id);
            if (String(existingContext?.mountRootId || '') !== String(context.mountRootId)) local = null;
        }

        if (!local) {
            local = await db.get(
                'SELECT id, name, parent_id, storage_id, mount_source_id, mount_path, is_deleted, deleted_at FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND is_deleted = 0 AND deleted_at IS NULL ORDER BY id LIMIT 1',
                [folder.id, userId, name]
            );
            if (local && (local.mount_source_id || (local.storage_id && local.storage_id !== context.sourceId))) continue;
            if (local) {
                await db.run('UPDATE folders SET storage_id = ?, mount_path = ? WHERE id = ? AND user_id = ?',
                    [context.sourceId, path, local.id, userId]);
            } else {
                const created = await data.createFolder(db, name, folder.id, userId, context.sourceId, {
                    mountPath: path,
                    remoteSyncToken: syncToken
                });
                if (!created?.id) continue;
                local = {
                    id: created.id,
                    name,
                    parent_id: folder.id,
                    storage_id: context.sourceId,
                    mount_path: path,
                    remote_sync_token: syncToken
                };
            }
        } else if (local.name !== name) {
            const conflict = await db.get(
                'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
                [folder.id, userId, name, local.id]
            );
            if (!conflict) await db.run('UPDATE folders SET name = ?, parent_id = ? WHERE id = ? AND user_id = ?', [name, folder.id, local.id, userId]);
        } else if (String(local.parent_id) !== String(folder.id)) {
            const conflict = await db.get(
                'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
                [folder.id, userId, name, local.id]
            );
            if (!conflict) await db.run('UPDATE folders SET parent_id = ? WHERE id = ? AND user_id = ?', [folder.id, local.id, userId]);
        }
        folderIds.add(local.id);
        folderPaths.add(path);
    }

    if (syncToken) {
        await markRemoteSyncRows(db, 'folders', 'id', userId, [...folderIds], syncToken);
    }

    const fileKeys = await syncMountedWebDAVFiles(db, {
        folder,
        userId,
        targetMount: context,
        files: listing.files,
        now,
        syncToken,
        resolveMountContext: getCachedMountedContext
    });

    if (!syncToken) await invalidateMountedWebDAVSyncSnapshot(db, userId, folder.id);
    return { sourceId: context.sourceId, path: context.path, folders: folderPaths, files: fileKeys };
}

const MOUNTED_WEBDAV_SYNC_LOCK_MS = 2 * 60 * 1000;

async function getMountedWebDAVSyncState(db, userId, folderId) {
    const row = await db.get(
        `SELECT status, active_token, completed_token, started_at, completed_at
         FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?`,
        [userId, folderId]
    );
    return {
        status: row?.status || 'idle',
        pending: row?.status === 'running',
        failed: row?.status === 'failed',
        revision: row?.completed_token || '',
        startedAt: Number(row?.started_at) || 0,
        completedAt: Number(row?.completed_at) || 0
    };
}

async function scheduleMountedWebDAVFolderSync(c, folder, userId, context = null) {
    const db = c.get('db');
    const config = c.get('config') || {};
    if (!context) context = await getWebDAVMountContext(c, db, folder.id, userId, config);
    if (!context) return null;

    await ensureMountedWebDAVSyncSnapshot(c, folder, userId);
    const syncToken = crypto.randomUUID();
    const now = Date.now();
    const claim = await db.run(
        `INSERT INTO mounted_folder_sync_state
             (user_id, folder_id, status, active_token, started_at)
         VALUES (?, ?, 'running', ?, ?)
         ON CONFLICT(user_id, folder_id) DO UPDATE SET
             status = 'running', active_token = excluded.active_token, started_at = excluded.started_at
         WHERE mounted_folder_sync_state.status != 'running'
            OR mounted_folder_sync_state.started_at < ?`,
        [userId, folder.id, syncToken, now, now - MOUNTED_WEBDAV_SYNC_LOCK_MS]
    );

    if (Number(claim?.meta?.changes) > 0) {
        const task = (async () => {
            try {
                const remoteListing = await syncMountedWebDAVFolder(c, folder, userId, syncToken);
                if (!remoteListing) {
                    await markMountedWebDAVSyncFailed(db, userId, folder.id, syncToken);
                    return;
                }
                const snapshot = await buildMountedWebDAVSyncSnapshot(c, folder, userId, remoteListing);
                await publishMountedWebDAVSyncSnapshot(db, userId, folder.id, syncToken, snapshot);
            } catch (error) {
                console.error('Background mounted WebDAV sync failed:', error);
                try {
                    await markMountedWebDAVSyncFailed(db, userId, folder.id, syncToken);
                } catch (stateError) {
                    console.error('Saving mounted WebDAV sync failure state failed:', stateError);
                }
            }
        })();
        c.executionCtx.waitUntil(task);
    }

    return await getMountedWebDAVSyncState(db, userId, folder.id);
}

async function moveWebDAVItems(c, fileIds, folderIds, targetId, userId, conflictMode = 'rename') {
    const db = c.get('db');
    const config = c.get('config');
    const targetFolder = await data.getFolder(db, targetId, userId, userFolderOptions(c));
    if (!targetFolder) throw new Error('目标文件夹不存在');
    const targetContext = await getWebDAVMountContext(c, db, targetId, userId, config);
    if (targetContext) await syncMountedWebDAVFolder(c, targetFolder);

    const files = await data.getFilesByIds(db, fileIds, userId, userFolderOptions(c));
    if (files.length !== new Set(fileIds.map(String)).size) throw new Error('文件不存在或无权访问');
    const folders = [];
    for (const id of folderIds) {
        const folder = await data.getFolder(db, id, userId, userFolderOptions(c));
        if (!folder) throw new Error('文件夹不存在或无权访问');
        folders.push(folder);
    }

    const folderContexts = new Map();
    let hasMountedItem = !!targetContext;
    for (const file of files) {
        const context = await getWebDAVMountContext(c, db, file.folder_id, userId, config);
        if (context) hasMountedItem = true;
    }
    for (const folder of folders) {
        const context = await getWebDAVMountContext(c, db, folder.id, userId, config);
        folderContexts.set(String(folder.id), context);
        if (context && !context.isMountRoot) hasMountedItem = true;
    }
    if (!hasMountedItem) return null;

    const targetSourceId = targetContext?.sourceId || await lookupFolderStorageId(db, targetId, config);
    const targetSource = findStorage(config, targetSourceId);
    if (!targetSource || targetSource.type !== 'webdav') {
        throw new Error('WebDAV 挂载内容只能移动到同一 WebDAV 存储源');
    }
    const storage = getStorageById(targetSourceId, config, c.env);
    if (typeof storage.moveObject !== 'function' || typeof storage.moveDirectory !== 'function') {
        throw new Error('当前 WebDAV 存储源不支持移动操作');
    }

    const mode = ['overwrite', 'skip'].includes(conflictMode) ? conflictMode : 'rename';
    const filePlans = [];
    const folderPlans = [];
    const stashPlans = [];
    const claimedNames = new Set();
    const filePlanNames = new Set();
    const appliedMoves = [];

    const chooseName = async (type, originalName) => {
        const table = type === 'file' ? 'files' : 'folders';
        const column = type === 'file' ? 'fileName' : 'name';
        const parentColumn = type === 'file' ? 'folder_id' : 'parent_id';
        const taken = async (candidate) => {
            if (claimedNames.has(candidate)) return true;
            return !!(await db.get(
                `SELECT 1 FROM ${table} WHERE ${parentColumn} = ? AND user_id = ? AND ${column} = ? AND deleted_at IS NULL LIMIT 1`,
                [targetId, userId, candidate]
            ));
        };
        if (!(await taken(originalName))) {
            claimedNames.add(originalName);
            return originalName;
        }

        // chooseName 仅由 rename 模式调用；skip / overwrite 在调用方各自处理。
        const dot = type === 'file' ? originalName.lastIndexOf('.') : -1;
        const base = dot > 0 ? originalName.slice(0, dot) : originalName;
        const ext = dot > 0 ? originalName.slice(dot) : '';
        for (let counter = 1; counter < 10000; counter++) {
            const candidate = `${base} (${counter})${ext}`;
            if (await taken(candidate)) continue;
            claimedNames.add(candidate);
            return candidate;
        }
        throw new Error('无法生成不冲突的名称');
    };

    for (const file of files) {
        if (String(file.folder_id) === String(targetId)) continue;
        const fileMount = await getWebDAVMountContext(c, db, file.folder_id, userId, config);
        const folderSourceId = await lookupFolderStorageId(db, file.folder_id, config);
        const sourceId = file.storage_id || folderSourceId;
        const source = findStorage(config, sourceId);
        if (!source || source.type !== 'webdav' || sourceId !== targetSourceId || folderSourceId !== targetSourceId) {
            throw new Error(`不能跨存储源移动：文件「${file.fileName}」与目标目录不属于同一个 WebDAV 存储源`);
        }
        if (fileMount && (fileMount.sourceId !== targetSourceId || !targetContext
            || String(fileMount.aliasContext.aliasFolderId) !== String(targetContext.aliasContext.aliasFolderId))) {
            throw new Error(`全局挂载内容只能在同一挂载别名内移动：文件「${file.fileName}」`);
        }

        const existing = await db.get(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID}, fileName, file_id, storage_id, storage_type
             FROM files WHERE folder_id = ? AND user_id = ? AND fileName = ? AND deleted_at IS NULL LIMIT 1`,
            [targetId, userId, file.fileName]
        );
        const folderCollision = targetContext ? await db.get(
            'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND deleted_at IS NULL LIMIT 1',
            [targetId, userId, file.fileName]
        ) : null;
        if (folderCollision) throw new Error(`WebDAV 目标目录中已有同名文件夹「${file.fileName}」`);
        if (existing && mode === 'skip') continue;
        if (existing?.storage_id && existing.storage_id !== targetSourceId) {
            throw new Error(`不能跨存储源覆盖文件「${file.fileName}」`);
        }
        if (mode === 'skip' && claimedNames.has(file.fileName)) continue;

        let finalName = file.fileName;
        if (mode === 'rename') finalName = await chooseName('file', file.fileName);
        else if (mode === 'overwrite') {
            if (claimedNames.has(file.fileName)) throw new Error('批量移动中存在重复名称，请分批移动');
            claimedNames.add(file.fileName);
        } else {
            claimedNames.add(file.fileName);
        }

        let targetKey;
        if (targetContext) {
            const targetPath = joinMountedPath(targetContext.path, finalName);
            if (isReservedWebDAVPath(targetPath)) throw new Error('该名称是系统保留名称，不能用于 WebDAV 内容');
            targetKey = toSafeStorageKey(targetPath);
            if (!targetKey) throw new Error('WebDAV 目标路径无效');
        } else {
            targetKey = buildObjectKey(userId, targetId, finalName);
        }

        // 空 file_id 表示该记录没有远端对象（例如新建的 0 字节文件）；不要
        // 按挂载路径假定对象已存在，否则 MOVE 会因 404 失败，应在目标端创建空对象。
        const sourceKey = file.file_id ? toSafeStorageKey(file.file_id) : '';
        if (file.file_id && sourceKey === null) throw new Error(`文件「${file.fileName}」的 WebDAV 对象路径无效`);
        if (existing && mode === 'overwrite' && targetContext && existing.file_id) {
            const existingKey = toSafeStorageKey(existing.file_id);
            if (!existingKey) throw new Error(`目标文件「${existing.fileName}」的 WebDAV 对象路径无效`);
            const stashKey = `.webdisk-trash/${userId}/${existing.message_id}/${crypto.randomUUID()}`;
            stashPlans.push({ messageId: existing.message_id, fileId: existingKey, stashKey });
        }
        filePlanNames.add(finalName);
        filePlans.push({ file, finalName, targetKey, existing, sourceKey });
    }

    for (const folder of folders) {
        const context = folderContexts.get(String(folder.id));
        if (folder.mount_source_id) {
            const sourceId = folder.mount_source_id;
            if (sourceId && sourceId !== targetSourceId) {
                throw new Error(`不能跨存储源移动：挂载目录「${folder.name}」与目标目录不属于同一个存储源`);
            }
            continue; // 挂载点是本站的目录别名，不移动远端资源本身
        }
        if (!context && !targetContext) continue; // 普通目录沿用原来的元数据移动
        if (!context || !targetContext || context.sourceId !== targetSourceId
            || String(context.aliasContext.aliasFolderId) !== String(targetContext.aliasContext.aliasFolderId)) {
            throw new Error(`WebDAV 文件夹「${folder.name}」只能在同一全局挂载别名内移动`);
        }
        if (String(folder.parent_id) === String(targetId)) continue;
        if (await data.isDescendant(db, folder.id, targetId, userId)) {
            throw new Error(`不能将文件夹「${folder.name}」移动到其自身或子目录中`);
        }

        const existingFolder = await db.get(
            'SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND deleted_at IS NULL LIMIT 1',
            [targetId, userId, folder.name]
        );
        const fileCollision = await db.get(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID} FROM files
             WHERE folder_id = ? AND user_id = ? AND fileName = ? AND deleted_at IS NULL LIMIT 1`,
            [targetId, userId, folder.name]
        );
        if (fileCollision || filePlanNames.has(folder.name)) {
            throw new Error(`WebDAV 目标目录中已有同名文件「${folder.name}」`);
        }
        if (existingFolder && mode === 'skip') continue;
        if (existingFolder && mode === 'overwrite') {
            throw new Error('WebDAV 暂不支持以覆盖方式合并目录，请选择重命名或先处理目标目录');
        }
        if (mode === 'skip' && claimedNames.has(folder.name)) continue;
        if (mode === 'overwrite' && claimedNames.has(folder.name)) {
            throw new Error('批量移动中存在重复名称，请分批移动后再选择覆盖');
        }

        let finalName = folder.name;
        if (mode === 'rename') finalName = await chooseName('folder', folder.name);
        else claimedNames.add(folder.name);
        const targetPath = joinMountedPath(targetContext.path, finalName);
        if (isReservedWebDAVPath(targetPath)) throw new Error('该名称是系统保留名称，不能用于 WebDAV 内容');
        folderPlans.push({ folder, oldPath: context.path, newPath: targetPath });
    }

    const rollbackRemoteMoves = async () => {
        for (const move of appliedMoves.reverse()) {
            try {
                if (move.kind === 'created') await storage.remove([{ file_id: move.to }], [], userId);
                else if (move.kind === 'directory') await storage.moveDirectory(move.to, move.from);
                else await storage.moveObject(move.to, move.from);
            } catch (e) {
                console.error('WebDAV 移动回滚失败:', e.message);
            }
        }
    };

    try {
        for (const stash of stashPlans) {
            await storage.moveObject(stash.fileId, stash.stashKey);
            appliedMoves.push({ kind: 'file', from: stash.fileId, to: stash.stashKey });
        }
        for (const plan of filePlans) {
            if (plan.sourceKey && plan.sourceKey !== plan.targetKey) {
                await storage.moveObject(plan.sourceKey, plan.targetKey);
                appliedMoves.push({ kind: 'file', from: plan.sourceKey, to: plan.targetKey });
            } else if (!plan.sourceKey) {
                await storage.putObject(plan.targetKey, new Blob([]), plan.file.mimetype || 'application/octet-stream');
                appliedMoves.push({ kind: 'created', to: plan.targetKey });
            }
        }
        for (const plan of folderPlans) {
            await storage.moveDirectory(toSafeStorageKey(plan.oldPath), toSafeStorageKey(plan.newPath));
            appliedMoves.push({ kind: 'directory', from: toSafeStorageKey(plan.oldPath), to: toSafeStorageKey(plan.newPath) });
        }

        await data.moveItems(db, c.get('storage'), fileIds, folderIds, targetId, userId, mode, {
            config,
            allowLocked: true, // /api/move 已完成逐项解锁授权
            allowHiddenMounts: userHasPermission(c, 'viewHidden')
        });
    } catch (e) {
        await rollbackRemoteMoves();
        throw e;
    }

    for (const stash of stashPlans) {
        await db.run(
            `UPDATE files SET file_id = ?, storage_type = 'webdav', storage_id = ? WHERE message_id = ? AND user_id = ?`,
            [stash.stashKey, targetSourceId, stash.messageId, userId]
        );
        await purgeWebDAVMirrorRecords(c, targetSourceId, [stash.fileId], []);
    }
    for (const plan of filePlans) {
        await db.run(
            `UPDATE files SET file_id = ?, storage_type = 'webdav', storage_id = ? WHERE message_id = ? AND user_id = ?`,
            [plan.targetKey, targetSourceId, plan.file.message_id, userId]
        );
        await rewriteMountedFileKey(db, targetSourceId, plan.sourceKey, plan.targetKey, config);
    }
    for (const plan of folderPlans) {
        await rewriteMountedPrefix(db, targetSourceId, plan.oldPath, plan.newPath, config);
    }
    return { success: true };
}

async function restoreWebDAVTrashObjects(c, candidateRows, userId) {
    const db = c.get('db');
    const config = c.get('config') || {};
    for (const candidate of candidateRows || []) {
        if (!String(candidate.file_id || '').startsWith('.webdisk-trash/')) continue;

        let storage = null;
        let trashKey = toSafeStorageKey(candidate.file_id);
        let targetKey = null;
        let moveAttempted = false;
        let messageId = candidate.message_id;
        try {
            if (!trashKey) throw new Error('回收站对象路径无效');
            // Read the post-restore row directly: this operation follows the route's prior
            // ownership check, and a trashed/skip-conflict row is intentionally left untouched.
            const restored = await db.get(
                `SELECT CAST(message_id AS TEXT) AS message_id, fileName, file_id, storage_id,
                        folder_id, is_deleted, deleted_at
                 FROM files WHERE message_id = ? AND user_id = ?`,
                [candidate.message_id, userId]
            );
            if (!restored || restored.is_deleted || restored.deleted_at) continue;
            messageId = restored.message_id;

            const sourceId = restored.storage_id || candidate.storage_id
                || await lookupFolderStorageId(db, restored.folder_id, config);
            if (findStorage(config, sourceId)?.type !== 'webdav') {
                throw new Error('回收站中的 WebDAV 文件无法恢复：原存储源不可用');
            }
            const folder = await data.getFolder(db, restored.folder_id, userId, userFolderOptions(c));
            if (!folder) throw new Error('恢复的目标目录不存在');
            const targetContext = await getWebDAVMountContext(c, db, folder.id, userId, config);
            if (targetContext && targetContext.sourceId !== sourceId) {
                throw new Error('不能跨存储源恢复 WebDAV 文件');
            }
            const folderSource = targetContext?.sourceId || await lookupFolderStorageId(db, folder.id, config);
            if (folderSource !== sourceId) throw new Error('不能跨存储源恢复 WebDAV 文件');

            targetKey = targetContext
                ? toSafeStorageKey(joinMountedPath(targetContext.path, restored.fileName))
                : buildObjectKey(userId, restored.folder_id, restored.fileName);
            if (!targetKey) throw new Error('恢复目标路径无效');
            if (targetContext && isReservedWebDAVPath(targetKey)) throw new Error('该名称是系统保留名称，无法恢复');
            storage = getStorageById(sourceId, config, c.env);
            moveAttempted = true;
            await storage.moveObject(trashKey, targetKey);
            await data.updateFile(db, restored.message_id, {
                file_id: targetKey,
                storage_type: 'webdav',
                storage_id: sourceId
            }, userId);
        } catch (e) {
            if (moveAttempted && storage && targetKey && trashKey) {
                try {
                    await storage.moveObject(targetKey, trashKey);
                } catch (rollbackError) {
                    console.error('WebDAV 回收站恢复回滚失败:', rollbackError.message);
                }
            }
            try {
                // restoreItems runs before the remote MOVE. Any subsequent failure must
                // put the index back in the trash so the file remains discoverable/retryable.
                await db.run(
                    `UPDATE files SET is_deleted = 1, deleted_at = ?
                     WHERE message_id = ? AND user_id = ?`,
                    [Date.now(), messageId, userId]
                );
            } catch (stateError) {
                console.error('WebDAV 回收站恢复状态回滚失败:', stateError.message);
            }
            throw new Error(`恢复 WebDAV 文件失败：${e.message}`);
        }
    }
}

async function renameOwnedItem(c, type, id, rawName, userId, { batchValidation = false } = {}) {
    const db = c.get('db');
    if (!['file', 'folder'].includes(type)) throw new Error('类型错误');
    const name = data.sanitizeName(rawName);
    if (!name) throw new Error('名称不能为空');
    const itemId = type === 'folder' ? parseInt(id, 10) : String(id);
    if (type === 'folder' && !Number.isInteger(itemId)) throw new Error('无效的文件夹 ID');

    // 批量重命名原先额外拒绝回收站项目和同类型重名；保留该 API 合约，
    // 同时让挂载 WebDAV 的项目也走下面统一的远端 MOVE 逻辑。
    let batchParentId = null;
    if (batchValidation) {
        const exists = type === 'folder'
            ? await db.get(
                'SELECT parent_id FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL',
                [itemId, userId]
            )
            : await db.get(
                'SELECT folder_id AS parent_id FROM files WHERE message_id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL',
                [itemId, userId]
            );
        if (!exists) throw new Error('项目不存在或已在回收站');
        batchParentId = exists.parent_id;
    }

    if (await isItemLockedForRequest(c, db, itemId, type, userId)) {
        const error = new Error(batchValidation ? '位于已加密目录，无法重命名' : '无法重命名：目标位于已加密目录或受保护');
        error.status = 403;
        throw error;
    }
    if (batchValidation) {
        const conflict = type === 'folder'
            ? await db.get(
                'SELECT 1 AS ok FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
                [batchParentId, name, userId, itemId]
            )
            : await db.get(
                'SELECT 1 AS ok FROM files WHERE folder_id = ? AND fileName = ? AND user_id = ? AND message_id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
                [batchParentId, name, userId, itemId]
            );
        if (conflict) throw new Error('同名项目已存在');
    }

    const config = c.get('config') || {};
    if (type === 'file') {
        const messageId = String(id);
        const rows = await data.getFilesByIds(db, [messageId], userId, userFolderOptions(c));
        if (!rows.length) throw new Error('文件不存在或无权操作');
        const file = rows[0];
        const mountContext = await getWebDAVMountContext(c, db, file.folder_id, userId, config);
        if (!mountContext) {
            await data.renameFile(db, c.get('storage'), messageId, name, userId);
            return name;
        }

        const parent = await data.getFolder(db, file.folder_id, userId, userFolderOptions(c));
        if (parent) await syncMountedWebDAVFolder(c, parent);
        const fileConflict = await db.get(
            `SELECT ${data.SAFE_SELECT_MESSAGE_ID} FROM files
             WHERE folder_id = ? AND user_id = ? AND fileName = ? AND is_deleted = 0 AND deleted_at IS NULL AND message_id != ? LIMIT 1`,
            [file.folder_id, userId, name, messageId]
        );
        const folderConflict = await db.get(
            'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
            [file.folder_id, userId, name]
        );
        if (fileConflict || folderConflict) throw new Error('同名文件或文件夹已存在');

        const targetPath = joinMountedPath(mountContext.path, name);
        if (isReservedWebDAVPath(targetPath)) throw new Error('该名称是系统保留名称，不能用于 WebDAV 内容');
        const storage = getStorageById(mountContext.sourceId, config, c.env);
        if (typeof storage.moveObject !== 'function') throw new Error('当前 WebDAV 存储源不支持重命名');
        const oldKey = toSafeStorageKey(file.file_id || joinMountedPath(mountContext.path, file.fileName));
        const targetKey = toSafeStorageKey(targetPath);
        if (oldKey !== targetKey) {
            if (file.file_id) await storage.moveObject(oldKey, targetKey);
            else await storage.putObject(targetKey, new Blob([]), file.mimetype || 'application/octet-stream');
        }
        await data.updateFile(db, messageId, {
            fileName: name,
            file_id: targetKey,
            storage_type: 'webdav',
            storage_id: mountContext.sourceId
        }, userId);
        await rewriteMountedFileKey(db, mountContext.sourceId, oldKey, targetKey, config);
        return name;
    }

    const folderId = parseInt(id, 10);
    if (!Number.isInteger(folderId)) throw new Error('无效的文件夹 ID');
    const folder = await data.getFolder(db, folderId, userId, userFolderOptions(c));
    if (!folder) throw new Error('文件夹不存在或无权操作');
    const aliasContext = await data.getMountContext(db, folderId, userId);
    if (aliasContext && String(aliasContext.aliasFolderId) === String(folderId)) {
        const error = new Error('不能重命名全局挂载入口');
        error.status = 403;
        throw error;
    }
    const mountContext = await getWebDAVMountContext(c, db, folderId, userId, config);
    if (!mountContext) {
        await data.renameFolder(db, c.get('storage'), folderId, name, userId);
        return name;
    }

    const parent = folder.parent_id == null ? null : await data.getFolder(db, folder.parent_id, userId, userFolderOptions(c));
    const parentContext = parent ? await getWebDAVMountContext(c, db, parent.id, userId, config) : null;
    if (parent) await syncMountedWebDAVFolder(c, parent);
    const fileConflict = parent ? await db.get(
        `SELECT ${data.SAFE_SELECT_MESSAGE_ID} FROM files
         WHERE folder_id = ? AND user_id = ? AND fileName = ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1`,
        [parent.id, userId, name]
    ) : null;
    const folderConflict = parent ? await db.get(
        'SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1',
        [parent.id, userId, name, folderId]
    ) : null;
    if (fileConflict || folderConflict) throw new Error('同名文件或文件夹已存在');

    const targetParentPath = parentContext?.path || parentMountedPath(mountContext.path);
    if (!targetParentPath) throw new Error('无法确定 WebDAV 目录的父路径');
    const targetPath = joinMountedPath(targetParentPath, name);
    if (isReservedWebDAVPath(targetPath)) throw new Error('该名称是系统保留名称，不能用于 WebDAV 内容');
    const oldPath = mountContext.path;
    const storage = getStorageById(mountContext.sourceId, config, c.env);
    if (typeof storage.moveDirectory !== 'function') throw new Error('当前 WebDAV 存储源不支持重命名目录');
    if (oldPath !== targetPath) await storage.moveDirectory(toSafeStorageKey(oldPath), toSafeStorageKey(targetPath));
    try {
        await data.renameFolder(db, c.get('storage'), folderId, name, userId);
    } catch (renameError) {
        if (oldPath !== targetPath) {
            try { await storage.moveDirectory(toSafeStorageKey(targetPath), toSafeStorageKey(oldPath)); }
            catch (rollbackError) { console.error('WebDAV 目录重命名回滚失败:', rollbackError); }
        }
        throw renameError;
    }
    await rewriteMountedPrefix(db, mountContext.sourceId, oldPath, targetPath, config);
    return name;
}

// 解析目录实际所属的源 id：挂载点 > 目录自身 > 沿父链继承 > 默认源
async function folderSourceId(c, db, folder) {
    if (!folder) return c.get('storageId') || null;
    if (folder.mount_source_id) return folder.mount_source_id;
    try {
        return await lookupFolderStorageId(db, folder.id, c.get('config') || {});
    } catch (e) {
        return folder.storage_id || c.get('storageId') || null;
    }
}

// 目录所属的源对应的存储实例（找不到就返回 null，让调用方回退到默认源）
function storageForSourceId(c, sourceId) {
    if (!sourceId) return null;
    try {
        return getStorageById(sourceId, c.get('config') || {}, c.env);
    } catch (e) {
        console.warn(`存储源 ${sourceId} 不可用:`, e.message);
        return null;
    }
}

const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024;
const uploadTicketScope = (userId, folderId, key, size, name, conflictMode) =>
    `upload:${JSON.stringify([String(userId), String(folderId), key, size, name, conflictMode])}`;

app.post('/api/upload/presign', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ success: false, message: '请求格式错误' }, 400);

    const user = c.get('user');
    const db = c.get('db');

    const folderId = parseInt(decrypt(body.folderId));
    if (isNaN(folderId)) return c.json({ success: false, message: '无效的目录 ID' }, 400);
    const folder = await data.getFolder(db, folderId, user.id, userFolderOptions(c));
    if (!folder) return c.json({ success: false, message: '目标目录不存在' }, 404);
    const access = await getFolderAccess(c, db, folderId, user.id);
    if (!access.allowed) return c.json({ success: false, message: '目标目录已加密且未解锁，禁止上传' }, 403);

    // 直传必须follow目录所属的源，不能一律用默认源：
    // 否则对象会被写进默认源，而记录要么指向别的源（读不到），要么 storage_id 为空（换默认源后读不到）。
    const targetSourceId = await folderSourceId(c, db, folder);
    const storage = storageForSourceId(c, targetSourceId);
    if (!storage || typeof storage.presignUpload !== 'function') {
        // 目标目录所在的源不支持直传：让前端回退到「经 Worker 代理上传」
        return c.json({
            success: false,
            supported: false,
            message: '目标目录所在的存储源不支持直传（仅 S3 兼容后端支持），请改用代理上传'
        }, 400);
    }

    const size = body.size;
    if (!Number.isSafeInteger(size) || size < 0) return c.json({ success: false, message: '文件大小无效' }, 400);
    if (size > MAX_DIRECT_UPLOAD_BYTES) return c.json({ success: false, message: '单个文件不能超过 5 GB' }, 400);
    if (!(await data.checkQuota(db, user.id, size))) return c.json({ success: false, message: '空间不足' }, 413);
    {
        // 源级配额（①）：直传目标目录所属的源
        const sourceQuotaMsg = await sourceQuotaError(c, targetSourceId, size);
        if (sourceQuotaMsg) return c.json({ success: false, message: sourceQuotaMsg }, 413);
    }

    const conflictMode = body.conflictMode === 'overwrite' ? 'overwrite' : 'rename';
    let finalName = data.sanitizeName(body.fileName);
    if (!finalName) return c.json({ success: false, message: '文件名无效' }, 400);
    if (conflictMode !== 'overwrite') {
        finalName = await data.getUniqueName(db, folderId, finalName, user.id, 'file');
    }

    try {
        const key = buildObjectKey(user.id, folderId, finalName);
        const url = await storage.presignUpload(key, { expires: 900, contentLength: size });
        // Bind completion to the exact destination, filename, conflict mode, and declared size.
        // S3-compatible providers do not reliably sign browser-set Content-Length headers.
        const ticket = createSignedToken(
            uploadTicketScope(user.id, folderId, key, size, finalName, conflictMode),
            30 * 60 * 1000
        );
        return c.json({ success: true, supported: true, url, key, ticket, name: finalName, size, expiresIn: 900 });
    } catch (e) {
        return c.json({ success: false, message: '生成上传直链失败: ' + e.message }, 500);
    }
});

app.post('/api/upload/complete', async (c) => {
    const denied = requireUserPermission(c, 'write');
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ success: false, message: '请求格式错误' }, 400);

    const user = c.get('user');
    const db = c.get('db');

    const key = typeof body.key === 'string' ? body.key : '';
    const folderId = parseInt(decrypt(body.folderId));
    if (isNaN(folderId)) return c.json({ success: false, message: '无效的目录 ID' }, 400);
    const declaredSize = body.size;
    const finalName = data.sanitizeName(body.name);
    if (!finalName) return c.json({ success: false, message: '文件名无效' }, 400);
    const conflictMode = body.conflictMode === 'overwrite' ? 'overwrite' : 'rename';
    if (!key || !Number.isSafeInteger(declaredSize) || declaredSize < 0
        || declaredSize > MAX_DIRECT_UPLOAD_BYTES
        || !verifySignedToken(
            uploadTicketScope(user.id, folderId, key, declaredSize, finalName, conflictMode), body.ticket
        )) {
        return c.json({ success: false, message: '上传票据无效或已过期' }, 403);
    }

    const folder = await data.getFolder(db, folderId, user.id, userFolderOptions(c));
    if (!folder) return c.json({ success: false, message: '目标目录不存在' }, 404);
    const access = await getFolderAccess(c, db, folderId, user.id);
    if (!access.allowed) return c.json({ success: false, message: '目标目录已加密且未解锁' }, 403);

    // 与 presign 用同一个源：head() 和入库的 storage_id/storage_type 都要指向对象真正所在的源
    const targetSourceId = await folderSourceId(c, db, folder);
    const storage = storageForSourceId(c, targetSourceId);
    if (!storage) return c.json({ success: false, message: '目标目录所在的存储源不可用' }, 500);
    const multiSource = Array.isArray(c.get('config')?.storages) && c.get('config').storages.length > 0;
    const targetStorageType = multiSource
        ? (findStorage(c.get('config') || {}, targetSourceId)?.type || findStorage(c.get('config') || {}, defaultStorageId(c.get('config')))?.type || null)
        : (c.get('config')?.storageMode || null);

    // key 必须落在该用户、该目录的命名空间内
    if (!key.startsWith(`${user.id}/${folderId}/`)) {
        return c.json({ success: false, message: '对象路径与目标目录不匹配' }, 403);
    }

    let head;
    try {
        head = await storage.head(key);
    } catch (e) {
        return c.json({ success: false, message: '无法确认上传结果: ' + e.message }, 500);
    }
    if (!head) return c.json({ success: false, message: '存储后端未找到已上传的对象' }, 400);

    const size = Number(head.size);
    if (!Number.isSafeInteger(size) || size < 0) {
        return c.json({ success: false, message: '存储后端返回的文件大小无效' }, 502);
    }
    if (size > MAX_DIRECT_UPLOAD_BYTES) {
        return c.json({ success: false, message: '单个文件不能超过 5 GB' }, 413);
    }
    if (size !== declaredSize) {
        return c.json({ success: false, message: '上传对象大小与预签名请求不一致' }, 400);
    }
    const contentType = typeof body.contentType === 'string' && body.contentType ? body.contentType : (head.contentType || 'application/octet-stream');

    // Signed completion tickets are stateless, so clients may retry after losing a successful
    // response. Treat an already-indexed upload as idempotent rather than inserting a second row
    // for the same object; a replay must not resurrect a trashed file or a private version.
    const indexedUpload = await db.get(
        `SELECT message_id, folder_id, fileName, size, is_deleted, deleted_at FROM files
         WHERE file_id = ? AND user_id = ? AND storage_id IS ? ORDER BY id DESC LIMIT 1`,
        [key, user.id, multiSource ? targetSourceId : null]
    );
    if (indexedUpload) {
        const isSameCurrentFile = Number(indexedUpload.folder_id) === folderId
            && indexedUpload.fileName === finalName
            && Number(indexedUpload.size) === size
            && !indexedUpload.is_deleted
            && indexedUpload.deleted_at == null;
        if (isSameCurrentFile) return c.json({ success: true, name: finalName, size, alreadyCompleted: true });
        return c.json({ success: false, message: '上传票据已使用' }, 409);
    }
    const archivedUpload = await db.get(
        `SELECT 1 AS exists_flag FROM file_versions
         WHERE file_id = ? AND user_id = ? AND storage_id IS ? LIMIT 1`,
        [key, user.id, multiSource ? targetSourceId : null]
    );
    if (archivedUpload) return c.json({ success: false, message: '上传票据已使用' }, 409);

    let existing = null;
    if (conflictMode === 'overwrite') {
        existing = await db.get(
            "SELECT * FROM files WHERE fileName = ? AND folder_id = ? AND user_id = ? AND deleted_at IS NULL",
            [finalName, folderId, user.id]
        );
    }
    const delta = size - (existing ? (Number(existing.size) || 0) : 0);
    if (delta > 0 && !(await data.checkQuota(db, user.id, delta))) {
        return c.json({ success: false, message: '空间不足' }, 413);
    }
    if (delta > 0) {
        const sourceQuotaMsg = await sourceQuotaError(c, targetSourceId, delta);
        if (sourceQuotaMsg) return c.json({ success: false, message: sourceQuotaMsg }, 413);
    }

    try {
        if (existing) {
            const oldFile = {
                message_id: existing.message_id,
                file_id: existing.file_id,
                tg_message_id: existing.tg_message_id,
                thumb_file_id: existing.thumb_file_id,
                storage_type: existing.storage_type,
                storage_id: existing.storage_id,
                size: existing.size
            };
            await data.updateFile(db, existing.message_id, {
                file_id: key,
                size,
                date: Date.now(),
                mimetype: contentType,
                thumb_file_id: null,
                tg_message_id: null,
                storage_type: targetStorageType || existing.storage_type || null,
                storage_id: multiSource ? (targetSourceId || null) : null
            }, user.id);
            if (oldFile.file_id && oldFile.file_id !== key) await archiveOrRecycle(c, db, oldFile, user.id);
        } else {
            await data.addFile(db, {
                message_id: crypto.randomUUID(),
                fileName: finalName,
                mimetype: contentType,
                size,
                file_id: key,
                thumb_file_id: null,
                tg_message_id: null,
                date: Date.now()
            }, folderId, user.id, targetStorageType, multiSource ? (targetSourceId || null) : null);
        }
        recordUsage(c, user.id, 'upload', size);
        return c.json({ success: true, name: finalName, size });
    } catch (e) {
        console.error('Complete presigned upload failed:', e);
        return c.json({ success: false, message: '保存文件记录失败' }, 500);
    }
});

// ---- 会话管理 ----
app.get('/api/sessions', async (c) => {
    const user = c.get('user');
    const rows = await data.listAuthTokens(c.get('db'), user.id);
    return c.json({
        sessions: rows.map(row => ({
            id: row.id,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            userAgent: row.user_agent,
            ip: row.ip,
            current: row.id === user.sessionId
        }))
    });
});

app.delete('/api/sessions/:id', async (c) => {
    const user = c.get('user');
    const id = parseInt(c.req.param('id'), 10);
    if (!Number.isInteger(id)) return c.json({ success: false, message: '会话 ID 无效' }, 400);

    const removed = await data.deleteAuthTokenById(c.get('db'), id, user.id);
    if (!removed) return c.json({ success: false, message: '会话不存在' }, 404);
    if (id === user.sessionId) deleteCookie(c, 'remember_me');
    audit(c, 'session_revoke', { userId: user.id, target: String(id) });
    return c.json({ success: true });
});

app.post('/api/sessions/revoke-others', async (c) => {
    const user = c.get('user');
    await data.deleteAuthTokensForUser(c.get('db'), user.id, user.sessionToken);
    audit(c, 'session_revoke_others', { userId: user.id });
    return c.json({ success: true });
});

// ---- 两步验证 (TOTP) ----
const verifyUserPassword = async (db, userId, password) => {
    const row = await data.findUserById(db, userId);
    if (!row || typeof password !== 'string') return null;
    return await verifyAccountPassword(password, row.password) ? row : null;
};

app.get('/api/2fa/status', async (c) => {
    const row = await data.findUserById(c.get('db'), c.get('user').id);
    return c.json({
        enabled: !!(row && row.totp_enabled),
        backupCodesLeft: data.parseBackupCodes(row && row.totp_backup_codes).length
    });
});

app.post('/api/2fa/setup', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const body = await c.req.json().catch(() => ({}));

    const row = await verifyUserPassword(db, user.id, body?.password);
    if (!row) return c.json({ success: false, message: '密码错误' }, 403);
    if (row.totp_enabled) return c.json({ success: false, message: '两步验证已开启' }, 400);

    const secret = generateSecret();
    await data.setTotpSecret(db, user.id, secret);
    return c.json({ success: true, secret, otpauthUri: buildOtpAuthUri(secret, user.username) });
});

app.post('/api/2fa/enable', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const body = await c.req.json().catch(() => ({}));

    const row = await data.findUserById(db, user.id);
    if (!row || row.totp_enabled) return c.json({ success: false, message: '状态异常，请重新开始设置' }, 400);
    if (!row.totp_secret) return c.json({ success: false, message: '请先生成密钥' }, 400);

    const step = await verifyTotp(row.totp_secret, body?.code);
    if (step === null) return c.json({ success: false, message: '验证码错误，请确认手机时间准确' }, 400);

    const { plain, hashed } = await generateBackupCodes(8);
    // 不把启用时用掉的验证码记为“已使用”：否则用户紧接着登录时会被防重放逻辑拦下
    await data.enableTotp(db, user.id, { backupCodes: hashed, lastStep: null });
    audit(c, '2fa_enable', { userId: user.id });
    // 明文恢复码只展示这一次
    return c.json({ success: true, backupCodes: plain });
});

app.post('/api/2fa/disable', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const body = await c.req.json().catch(() => ({}));

    const row = await verifyUserPassword(db, user.id, body?.password);
    if (!row) return c.json({ success: false, message: '密码错误' }, 403);
    if (!row.totp_enabled) return c.json({ success: false, message: '两步验证未开启' }, 400);

    // 关闭安全功能需要再次提供验证码或恢复码，防止会话被劫持后直接关闭
    const code = typeof body?.code === 'string' ? body.code.trim() : '';
    const step = await verifyTotp(row.totp_secret, code);
    const backupOk = step === null && !!(await matchBackupCode(code, data.parseBackupCodes(row.totp_backup_codes)));
    if (step === null && !backupOk) {
        return c.json({ success: false, message: '验证码或恢复码错误' }, 403);
    }

    await data.disableTotp(db, user.id);
    audit(c, '2fa_disable', { userId: user.id });
    return c.json({ success: true });
});

app.post('/api/2fa/backup-codes', async (c) => {
    const user = c.get('user');
    const db = c.get('db');
    const body = await c.req.json().catch(() => ({}));

    const row = await verifyUserPassword(db, user.id, body?.password);
    if (!row) return c.json({ success: false, message: '密码错误' }, 403);
    if (!row.totp_enabled) return c.json({ success: false, message: '两步验证未开启' }, 400);

    const { plain, hashed } = await generateBackupCodes(8);
    await data.updateTotpBackupCodes(db, user.id, hashed);
    audit(c, '2fa_backup_codes', { userId: user.id });
    return c.json({ success: true, backupCodes: plain });
});

// ---- 个人用量 / 操作记录 ----
app.get('/api/user/metrics', async (c) => {
    const days = parseInt(c.req.query('days'), 10) || 30;
    if (!metricsEnabled(c)) {
        return c.json({ series: [], disabled: true, message: '用量统计已在管理面板关闭' });
    }
    return c.json({ series: await getMetrics(c.get('db'), { userId: c.get('user').id, days }) });
});

app.get('/api/user/audit', async (c) => {
    const limit = parseInt(c.req.query('limit'), 10) || 50;
    const config = c.get('config') || {};
    if (config.operationLogEnabled !== true) {
        return c.json({ logs: [], disabled: true, message: '操作记录已在管理面板关闭' });
    }
    return c.json({ logs: await listAuditLogs(c.get('db'), { userId: c.get('user').id, limit }) });
});

// =================================================================================
// 9. 管理员 API
// =================================================================================

app.get('/api/admin/users', adminMiddleware, async (c) => {
    try { const users = await data.listAllUsers(c.get('db')); return c.json(users); }
    catch (e) { return c.json({ success: false, message: e.message }, 500); }
});

app.get('/api/admin/users-with-quota', adminMiddleware, async (c) => {
    try {
        const currentUser = c.get('user');
        const users = await data.listAllUsersWithQuota(c.get('db'));
        const visibleUsers = isDefaultAdminUser(currentUser)
            ? users
            : users.filter(user => !isDefaultAdminUser(user));
        return c.json({ users: visibleUsers, currentUserId: currentUser.id });
    } catch (e) {
        return c.json({ success: false, message: e.message }, 500);
    }
});

app.post('/api/admin/user-permissions', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => null);
    const userId = parseInt(body?.userId, 10);
    if (!Number.isInteger(userId) || userId <= 0) {
        return c.json({ success: false, message: '用户 ID 无效' }, 400);
    }
    const target = await data.findUserById(c.get('db'), userId);
    if (!target) return c.json({ success: false, message: '用户不存在' }, 404);
    if (target.is_admin) return c.json({ success: false, message: '管理员账号不适用普通用户权限设置' }, 400);
    if (!body.permissions || typeof body.permissions !== 'object' || Array.isArray(body.permissions)) {
        return c.json({ success: false, message: '权限设置格式无效' }, 400);
    }
    const permissionKeys = new Set(USER_PERMISSION_DEFINITIONS.map(item => item.key));
    for (const [key, value] of Object.entries(body.permissions)) {
        if (!permissionKeys.has(key)) return c.json({ success: false, message: `不支持的权限项：${key}` }, 400);
        if (typeof value !== 'boolean') return c.json({ success: false, message: '权限值必须是布尔值' }, 400);
    }
    if (typeof body.isDisabled !== 'boolean') {
        return c.json({ success: false, message: '停用状态无效' }, 400);
    }

    const permissions = {
        ...normalizeUserPermissions(target.permissions),
        ...body.permissions
    };
    const result = await data.setUserPermissions(c.get('db'), userId, permissions, body.isDisabled);
    if (!result.success) return c.json({ success: false, message: '用户不存在' }, 404);
    audit(c, 'user_permissions_update', {
        userId: c.get('user').id,
        target: String(userId),
        detail: `disabled=${body.isDisabled ? 1 : 0}`
    });
    return c.json({ success: true, userId, permissions: result.permissions, isDisabled: result.isDisabled });
});

app.post('/api/admin/promote-user', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId) || userId <= 0) {
        return c.json({ success: false, message: '用户 ID 无效' }, 400);
    }
    const target = await data.findUserById(c.get('db'), userId);
    if (!target) return c.json({ success: false, message: '用户不存在' }, 404);
    if (target.is_admin) return c.json({ success: true, alreadyAdmin: true });
    if (!passwordHashMeetsAdminMinimum(target.password)) {
        return c.json({
            success: false,
            message: '管理员密码至少需要 6 个字符，请先为该用户设置至少 6 位密码'
        }, 400);
    }

    await c.get('db').run('UPDATE users SET is_admin = 1 WHERE id = ?', [userId]);
    audit(c, 'user_promote_admin', { userId: c.get('user').id, target: String(userId) });
    return c.json({ success: true, userId, isAdmin: true });
});

// =============================================================================
// 多存储源：CRUD + 默认源 + 目录挂载点
// =============================================================================

const SECRET_STORAGE_FIELDS = ['password', 'secretAccessKey', 'botToken'];

function availableStorageModes(env = {}) {
    return STORAGE_MODES.filter(type => type !== 'local' || env.NODE_SELF_HOSTED === true);
}

// 源容量上限：接受数字（字节）或带单位的字符串（"10GB"）。空/0/负数 = 不限。
function normalizeQuotaBytes(value) {
    if (value === null || value === undefined || value === '') return 0;
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    const text = String(value).trim().toLowerCase();
    if (!text) return 0;
    const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/.exec(text);
    if (!match) return 0;
    const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
    return Math.floor(Number(match[1]) * (units[match[2] || 'b'] || 1));
}

function publicStorageSource(source) {
    const secretField = source.type === 's3' ? 'secretAccessKey' : 'password';
    const cfg = { ...(source.config || {}) };
    const hasSecret = !!(cfg[secretField] || (source.type === 'telegram' && cfg.botToken));
    delete cfg[secretField];
    if (source.type === 'telegram') delete cfg.botToken;
    return {
        id: source.id,
        type: source.type,
        name: source.name,
        enabled: source.enabled !== false,
        legacy: !!source.legacy,
        quotaBytes: Number(source.quotaBytes) || 0,   // 0 = 不限
        config: cfg,
        hasSecret
    };
}

app.get('/api/admin/storages', storageSourceManageMiddleware, async (c) => {
    const config = c.get('config') || {};
    const list = listStorages(config);
    const fallbackId = defaultStorageId(config);

    // ③ 按源统计：实时计算（记录占用，不含版本历史与回收站）
    let usage = new Map();
    try {
        usage = await data.getSourceUsage(c.get('db'), fallbackId);
    } catch (e) {
        console.warn('源用量统计失败:', e.message);
    }

    // 每个源的配置挂载根（不含自动生成的用户别名），重复根会原样展示给管理员处理。
    const mounts = new Map();
    const contents = new Map();
    try {
        const rows = await c.get('db').all(
            `SELECT f.id, f.user_id, f.name, f.mount_source_id, f.mount_path, f.mount_auto_created,
                    u.username AS owner_name
             FROM folders f LEFT JOIN users u ON u.id = f.user_id
             WHERE f.mount_source_id IS NOT NULL AND f.is_deleted = 0 AND f.deleted_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM mount_aliases ma
                   WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
               )
             ORDER BY f.id`
        );
        for (const row of rows) {
            if (!mounts.has(row.mount_source_id)) mounts.set(row.mount_source_id, []);
            mounts.get(row.mount_source_id).push({
                id: row.id,
                name: row.name,
                path: row.mount_path || '/',
                autoCreated: !!row.mount_auto_created,
                ownerName: row.owner_name || '',
                ownedByCurrentUser: String(row.user_id) === String(c.get('user').id)
            });
        }
    } catch (e) {
        console.warn('挂载目录查询失败:', e.message);
    }
    for (const source of list) {
        try {
            contents.set(source.id, await getStorageSourceContentCounts(c.get('db'), source, config));
        } catch (e) {
            console.warn(`存储源 ${source.id} 内容检查失败:`, e.message);
            contents.set(source.id, { files: 0, folders: 0, mounts: (mounts.get(source.id) || []).length, versions: 0 });
        }
    }

    return c.json({
        storages: list.map(source => {
            const used = usage.get(source.id) || { bytes: 0, files: 0 };
            const max = Number(source.quotaBytes) || 0;
            return {
                ...publicStorageSource(source),
                usage: {
                    bytes: used.bytes,
                    files: used.files,
                    percent: max > 0 ? Math.min(100, Math.round((used.bytes / max) * 1000) / 10) : null
                },
                contents: contents.get(source.id) || { files: 0, folders: 0, mounts: 0, versions: 0 },
                mounts: mounts.get(source.id) || []
            };
        }),
        // 有文件但不属于任何已知源（源被删过）——单独显示，避免数字对不上
        orphanUsage: usedOrphans(usage, list),
        defaultStorageId: fallbackId,
        types: availableStorageModes(c.env),
        typeNames: Object.fromEntries(availableStorageModes(c.env).map(type => [type, DEFAULT_STORAGE_NAMES[type]])),
        localStorageAvailable: c.env.NODE_SELF_HOSTED === true,
        r2Bound: !!c.env.R2
    });
});

// 找出用量里存在、但已不在源列表中的 id（源被删除后残留的记录）
function usedOrphans(usage, list) {
    const known = new Set(list.map(s => s.id));
    const orphans = [];
    for (const [id, used] of usage.entries()) {
        if (!known.has(id) && used.files > 0) orphans.push({ id, bytes: used.bytes, files: used.files });
    }
    return orphans;
}

// 只返回真正配置的挂载根；mount_aliases 中指向其他根的用户别名不是额外挂载点。
async function getConfiguredStorageMounts(db, sourceId, { includeDeleted = false } = {}) {
    const activeFilter = includeDeleted ? '' : 'AND f.is_deleted = 0 AND f.deleted_at IS NULL';
    return await db.all(
        `SELECT f.id, f.user_id, f.name, f.mount_source_id, f.mount_path, f.mount_auto_created,
                u.username AS owner_name
         FROM folders f LEFT JOIN users u ON u.id = f.user_id
         WHERE f.mount_source_id = ? ${activeFilter}
           AND NOT EXISTS (
               SELECT 1 FROM mount_aliases ma
               WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
           )
         ORDER BY f.id`,
        [sourceId]
    );
}

function shouldIncludeLegacyStorageRows(source, config = {}) {
    if (source?.legacy) return true;
    const sameType = listStorages(config).filter(item => item.type === source?.type);
    if (sameType.length === 0) return false;
    // Rows without storage_id are resolved by storage_type to the preferred same-type source.
    const preferred = sameType.find(item => item.id === defaultStorageId(config)) || sameType[0];
    return String(preferred?.id || '') === String(source?.id || '');
}

function shouldIncludeDefaultFallbackRows(source, config = {}) {
    return String(defaultStorageId(config) || '') === String(source?.id || '');
}

async function getStorageSourceContentCounts(db, source, config = {}) {
    // File/folder counts include each user's local alias index; only the mount count excludes aliases.
    const outside = await countStorageUsageOutsideMounts(db, source, config);
    const mounted = await db.get(
        `WITH RECURSIVE source_mount_folders(user_id, id) AS (
             SELECT f.user_id, f.id FROM folders f
             WHERE f.mount_source_id = ?
             UNION
             SELECT child.user_id, child.id
             FROM folders child
             JOIN source_mount_folders parent ON child.parent_id = parent.id AND child.user_id = parent.user_id
         )
         SELECT
             (SELECT COUNT(*) FROM files fi
              JOIN source_mount_folders mf ON mf.user_id = fi.user_id AND mf.id = fi.folder_id) AS files,
             (SELECT COUNT(*) FROM source_mount_folders) AS folders`,
        [source.id]
    );
    const includeLegacy = shouldIncludeLegacyStorageRows(source, config);
    const includeDefaultFallback = shouldIncludeDefaultFallbackRows(source, config);
    const privateVersions = await db.get(
        `SELECT COUNT(*) AS n FROM file_versions
         WHERE storage_id = ?
            OR (? = 1 AND storage_id IS NULL AND storage_type = ?)
            OR (? = 1 AND storage_id IS NULL
                AND (storage_type IS NULL OR storage_type = '' OR storage_type = 'imported'))`,
        [source.id, includeLegacy ? 1 : 0, source.type, includeDefaultFallback ? 1 : 0]
    );
    const mounts = await getConfiguredStorageMounts(db, source.id);
    return {
        files: Number(outside.files || 0) + Number(mounted?.files || 0),
        folders: Number(outside.folders || 0) + Number(mounted?.folders || 0),
        mounts: mounts.length,
        versions: Number(privateVersions?.n || 0)
    };
}

function temporaryMountLeaseFolderId() {
    const value = Number.parseInt(crypto.randomUUID().replaceAll('-', '').slice(0, 12), 16);
    return -Math.max(1, value);
}

async function reserveStorageMountRoot(db, sourceId, folderId, {
    allowMultiple = false,
    requireExistingRoot = false
} = {}) {
    const conflictFor = (roots) => {
        if (!allowMultiple && roots.length > 1) {
            return {
                ok: false,
                status: 409,
                message: `检测到该源已有 ${roots.length} 个配置挂载目录（不含用户别名）。这是旧数据重复挂载；请管理员逐个解除多余挂载后重试。`,
                mounts: roots.map(root => ({ id: Number(root.id), name: root.name, path: root.mount_path || '/', owner: root.owner_name || '' }))
            };
        }
        if (!allowMultiple && roots.length === 1 && String(roots[0].id) !== String(folderId)) {
            const root = roots[0];
            return {
                ok: false,
                status: 409,
                message: `该源已挂载到「${root.name}」（${root.mount_path || '/'}）。每个源只能配置一个挂载目录；请先解除现有挂载再更换。`,
                mounts: [{ id: Number(root.id), name: root.name, path: root.mount_path || '/', owner: root.owner_name || '' }]
            };
        }
        if (requireExistingRoot && !roots.some(root => String(root.id) === String(folderId))) {
            return { ok: false, status: 409, message: '挂载目录已变化或已被解除，请刷新后重试。' };
        }
        return null;
    };

    const roots = await getConfiguredStorageMounts(db, sourceId);
    const initialConflict = conflictFor(roots);
    if (initialConflict) return initialConflict;

    const now = Date.now();
    const token = crypto.randomUUID();
    try {
        await db.run(
            `INSERT INTO storage_mount_roots (source_id, mount_folder_id, created_at, lease_until, lease_token)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(source_id) DO UPDATE SET
                 mount_folder_id = excluded.mount_folder_id,
                 created_at = excluded.created_at,
                 lease_until = excluded.lease_until,
                 lease_token = excluded.lease_token
             WHERE storage_mount_roots.lease_until IS NULL OR storage_mount_roots.lease_until < ?`,
            [sourceId, folderId, now, now + 60_000, token, now]
        );
    } catch (error) {
        if (/unique constraint|constraint failed/i.test(String(error?.message || error))) {
            return { ok: false, status: 409, message: '该目录正在为其他存储源配置挂载，请稍后重试。' };
        }
        throw error;
    }
    const reserved = await db.get(
        'SELECT mount_folder_id, lease_until, lease_token FROM storage_mount_roots WHERE source_id = ?',
        [sourceId]
    );
    if (!reserved || String(reserved.mount_folder_id) !== String(folderId) || reserved.lease_token !== token) {
        return { ok: false, status: 409, message: '另一个挂载配置正在进行，请稍后重试。' };
    }

    // The first preflight read can become stale while another request finishes its own lease.
    // Re-check under the lock so a late request cannot reserve a second root after the first commits.
    const confirmedRoots = await getConfiguredStorageMounts(db, sourceId);
    const committedConflict = conflictFor(confirmedRoots);
    if (committedConflict) {
        await releaseStorageMountReservation(db, sourceId, folderId, token).catch(() => {});
        return committedConflict;
    }
    return { ok: true, token };
}

async function finishStorageMountReservation(db, sourceId, folderId, token) {
    if (!token) return;
    await db.run(
        `UPDATE storage_mount_roots SET lease_until = NULL, lease_token = NULL, created_at = ?
         WHERE source_id = ? AND mount_folder_id = ? AND lease_token = ?`,
        [Date.now(), sourceId, folderId, token]
    );
}

async function releaseStorageMountReservation(db, sourceId, folderId, token) {
    if (!token) return;
    await db.run(
        'DELETE FROM storage_mount_roots WHERE source_id = ? AND mount_folder_id = ? AND lease_token = ?',
        [sourceId, folderId, token]
    );
}

// 新增或修改一个源。id 不传即新建；传了就是修改（密文字段留空表示保持原值）。
app.post('/api/admin/storages', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const config = c.get('config') || {};
    const manager = c.get('configManager');
    const list = listStorages(config).map(s => ({ ...s, config: { ...(s.config || {}) } }));

    const type = body.type;
    if (!STORAGE_MODES.includes(type)) {
        return c.json({ success: false, message: `未知的存储类型：${type}` }, 400);
    }

    const name = data.sanitizeName(body.name) || DEFAULT_STORAGE_NAMES[type];
    const incoming = (body.config && typeof body.config === 'object') ? body.config : {};
    let mountRename = null;

    if (body.id) {
        const index = list.findIndex(s => s.id === body.id);
        if (index < 0) return c.json({ success: false, message: '存储源不存在' }, 404);
        const current = list[index];
        if (body.mountFolderId !== undefined || body.mountFolderName !== undefined) {
            const folderId = parseInt(body.mountFolderId, 10);
            const mountName = data.sanitizeName(body.mountFolderName);
            if (!Number.isInteger(folderId) || folderId <= 0 || !mountName) {
                return c.json({ success: false, message: '挂载目录或新名称无效' }, 400);
            }
            const db = c.get('db');
            const user = c.get('user');
            const folder = await db.get(
                `SELECT id, parent_id FROM folders
                 WHERE id = ? AND user_id = ? AND mount_source_id = ? AND is_deleted = 0 AND deleted_at IS NULL`,
                [folderId, user.id, body.id]
            );
            if (!folder) return c.json({ success: false, message: '挂载目录不存在或不属于当前存储源' }, 404);
            const mountContext = await data.getMountContext(db, folderId, user.id);
            if (!mountContext || !mountContext.isOwner
                || String(mountContext.mountFolderId) !== String(folderId)
                || String(mountContext.aliasFolderId) !== String(folderId)) {
                return c.json({ success: false, message: '只能修改自己拥有的全局挂载入口名称' }, 403);
            }
            const conflict = await db.get(
                `SELECT id FROM folders WHERE user_id = ? AND parent_id IS ? AND name = ?
                 AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1`,
                [user.id, folder.parent_id, mountName, folderId]
            );
            if (conflict) return c.json({ success: false, message: '该目录下已经有同名文件夹，请换一个名称' }, 409);
            mountRename = { folderId, name: mountName };
        }
        const merged = { ...current.config };
        for (const [key, value] of Object.entries(incoming)) {
            if (value === undefined) continue;
            // 密钥留空 = 保持原值
            if (SECRET_STORAGE_FIELDS.includes(key) && value === '') continue;
            merged[key] = value;
        }
        list[index] = {
            ...current, type, name, config: merged, legacy: false,
            ...(body.quotaBytes !== undefined ? { quotaBytes: normalizeQuotaBytes(body.quotaBytes) } : {})
        };
    } else {
        const id = `${type}-${crypto.randomUUID().slice(0, 8)}`;
        list.push({ id, type, name, config: incoming, enabled: true, quotaBytes: normalizeQuotaBytes(body.quotaBytes) });
    }

    // 至少要能建出实例，否则保存一个坏配置只会在上传时才报错
    const candidate = body.id ? list.find(s => s.id === body.id) : list[list.length - 1];
    try {
        getStorageById(candidate.id, { ...config, storages: list }, c.env);
    } catch (e) {
        return c.json({ success: false, message: `配置校验失败：${e.message}` }, 400);
    }

    // 添加时可以直接指定「挂载目录名称」：自动建一个空目录并把它挂到这个源上。
    // 这样就不必先去文件管理器建目录、再回来填目录 ID。
    // 编辑已有源时不再建目录（要换挂载点请用下面的目录挂载，或删掉源重加）。
    let mountFolder = null;
    const mountName = typeof body.mountFolder === 'string' ? body.mountFolder.trim() : '';
    if (!body.id && mountName) {
        const db = c.get('db');
        const user = c.get('user');
        const safeName = data.sanitizeName(mountName);
        if (!safeName) return c.json({ success: false, message: '挂载目录名称无效' }, 400);
        const existingMounts = await getConfiguredStorageMounts(c.get('db'), candidate.id);
        if (existingMounts.length) {
            return c.json({ success: false, message: '该源已经存在配置挂载目录，请先处理现有挂载后再添加新的挂载点。' }, 409);
        }

        // 挂到管理员自己的根目录下
        const root = await db.get(
            "SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL AND is_deleted = 0 ORDER BY id LIMIT 1",
            [user.id]
        );
        if (!root) return c.json({ success: false, message: '找不到你的根目录，无法创建挂载目录' }, 400);

        // 名字被占用时自动加后缀，避免整个添加动作失败
        let finalName = safeName;
        const existing = await db.get(
            "SELECT id FROM folders WHERE parent_id = ? AND user_id = ? AND name = ? AND is_deleted = 0",
            [root.id, user.id, finalName]
        );
        if (existing) finalName = `${safeName}-${crypto.randomUUID().slice(0, 4)}`;

        let created;
        try {
            created = await data.createFolder(db, finalName, root.id, user.id, null);
        } catch (e) {
            return c.json({ success: false, message: `创建挂载目录失败：${e.message}` }, 400);
        }
        const folderId = created?.id;
        if (!folderId) return c.json({ success: false, message: '创建挂载目录失败' }, 500);

        // 归一化并校验路径：含 `..` 的写法会让请求逃出这个源授权的目录（服务端会先归一化再解析）
        const rawMountPath = body.mountPath === undefined ? '/' : body.mountPath;
        const mountPath = normalizeMountPath(rawMountPath);
        if (mountPath === null) {
            // 先把刚建的目录删掉，避免留下“建了目录却没挂上”的半成品
            await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), folderId]);
            return c.json({ success: false, message: `挂载路径不合法：${rawMountPath}。请填写存储源内的绝对路径（以 / 开头，不能包含 ..）` }, 400);
        }
        if (candidate.type === 'webdav' && isReservedWebDAVPath(mountPath)) {
            await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), folderId]);
            return c.json({ success: false, message: 'WebDAV 系统保留目录不能作为挂载路径' }, 400);
        }
        if (candidate.type === 'webdav') {
            try {
                const mountStorage = getStorageById(candidate.id, { ...config, storages: list }, c.env);
                await mountStorage.listDirectory(mountPath);
            } catch (e) {
                await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), folderId]);
                return c.json({ success: false, message: `无法读取 WebDAV 目录 ${mountPath}：${e.message}` }, 400);
            }
        }

        await db.run(
            'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL, mount_auto_created = 1 WHERE id = ?',
            [candidate.id, mountPath, folderId]
        );
        mountFolder = { id: folderId, name: finalName, path: mountPath };
    }

    await manager.patch({
        storages: list,
        defaultStorageId: defaultStorageId(config) || candidate.id
    });
    if (mountFolder) await data.ensureGlobalMountAliasesForAllUsers(c.get('db'));
    let renamedMount = null;
    if (mountRename) {
        await data.renameGlobalMountAliases(c.get('db'), mountRename.folderId, mountRename.name);
        renamedMount = mountRename;
    }
    audit(c, 'storage_source_save', { userId: c.get('user').id, target: candidate.id, detail: `${type}` });
    return c.json({
        success: true,
        id: candidate.id,
        ...(mountFolder ? { mountFolder } : {}),
        ...(renamedMount ? { renamedMount } : {})
    });
});

async function countStorageUsageOutsideMounts(db, source, config) {
    const includeLegacy = shouldIncludeLegacyStorageRows(source, config);
    const includeDefaultFallback = shouldIncludeDefaultFallbackRows(source, config);
    const files = (await db.get(`
        WITH RECURSIVE source_mount_folders(user_id, id) AS (
            SELECT user_id, id FROM folders WHERE mount_source_id = ?
            UNION
            SELECT child.user_id, child.id FROM folders child
            JOIN source_mount_folders parent ON child.parent_id = parent.id AND child.user_id = parent.user_id
        )
        SELECT COUNT(*) AS n FROM files file
        WHERE (file.storage_id = ?
               OR (? = 1 AND file.storage_id IS NULL AND file.storage_type = ?)
               OR (? = 1 AND file.storage_id IS NULL
                   AND (file.storage_type IS NULL OR file.storage_type = '' OR file.storage_type = 'imported')))
          AND NOT EXISTS (
              SELECT 1 FROM source_mount_folders mounted
              WHERE mounted.user_id = file.user_id AND mounted.id = file.folder_id
          )
    `, [source.id, source.id, includeLegacy ? 1 : 0, source.type, includeDefaultFallback ? 1 : 0]))?.n || 0;
    const folders = (await db.get(`
        WITH RECURSIVE source_mount_folders(user_id, id) AS (
            SELECT user_id, id FROM folders WHERE mount_source_id = ?
            UNION
            SELECT child.user_id, child.id FROM folders child
            JOIN source_mount_folders parent ON child.parent_id = parent.id AND child.user_id = parent.user_id
        ), source_owned_folders(user_id, id) AS (
            SELECT user_id, id FROM folders WHERE storage_id = ? AND mount_source_id IS NULL
            UNION
            SELECT child.user_id, child.id FROM folders child
            JOIN source_owned_folders parent ON child.parent_id = parent.id AND child.user_id = parent.user_id
            WHERE child.mount_source_id IS NULL AND (child.storage_id IS NULL OR child.storage_id = ?)
        )
        SELECT COUNT(*) AS n FROM source_owned_folders owned
        WHERE NOT EXISTS (
            SELECT 1 FROM source_mount_folders mounted
            WHERE mounted.user_id = owned.user_id AND mounted.id = owned.id
        )
    `, [source.id, source.id, source.id]))?.n || 0;
    return { files: Number(files) || 0, folders: Number(folders) || 0 };
}

// 启用 / 停用 / 设为默认。停用前检查独立记录与全局挂载内容；force 仅跳过阻止，不改动数据。
app.post('/api/admin/storages/update', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const config = c.get('config') || {};
    const manager = c.get('configManager');
    const list = listStorages(config).map(s => ({ ...s }));

    if (body.setDefault) {
        const target = list.find(s => s.id === body.setDefault);
        if (!target) return c.json({ success: false, message: '存储源不存在' }, 404);
        if (target.enabled === false) {
            return c.json({ success: false, message: '停用的存储源不能设为默认，请先启用该源' }, 409);
        }
        await manager.patch({ defaultStorageId: body.setDefault });
        return c.json({ success: true, defaultStorageId: body.setDefault });
    }

    const index = list.findIndex(s => s.id === body.id);
    if (index < 0) return c.json({ success: false, message: '存储源不存在' }, 404);
    let reservation = null;
    const leaseFolderId = body.enabled === false ? temporaryMountLeaseFolderId() : null;
    if (body.enabled === false) {
        reservation = await reserveStorageMountRoot(
            c.get('db'), body.id, leaseFolderId, { allowMultiple: true }
        );
        if (!reservation.ok) {
            return c.json({ success: false, message: reservation.message }, reservation.status);
        }
    }

    try {
        if (typeof body.enabled === 'boolean') {
            if (!body.enabled) {
                const contents = await getStorageSourceContentCounts(c.get('db'), list[index], config);
                const hasContent = contents.files > 0 || contents.folders > 0 || contents.mounts > 0 || contents.versions > 0;
                if (hasContent && body.force !== true) {
                    return c.json({
                        success: false,
                        requiresForce: true,
                        operation: 'disable',
                        contents,
                        message: `该源仍关联 ${contents.files} 个文件、${contents.folders} 个目录、${contents.mounts} 个配置挂载点及 ${contents.versions} 个私有版本。强制停用会保留所有数据和挂载设置，但停用期间无法访问；重新启用后可恢复。`
                    }, 409);
                }
            }
            list[index] = { ...list[index], enabled: body.enabled };
        }
        if (typeof body.name === 'string' && body.name.trim()) {
            list[index] = { ...list[index], name: data.sanitizeName(body.name) };
        }
        if (body.quotaBytes !== undefined) {
            list[index] = { ...list[index], quotaBytes: normalizeQuotaBytes(body.quotaBytes) };
        }

        const patch = { storages: list };
        if (config.defaultStorageId === body.id && list[index].enabled === false) {
            patch.defaultStorageId = list.find(source => source.enabled !== false)?.id || '';
        }
        await manager.patch(patch);
        audit(c, 'storage_source_update', { userId: c.get('user').id, target: body.id });
        return c.json({ success: true, storages: list.map(publicStorageSource) });
    } finally {
        if (reservation) {
            await releaseStorageMountReservation(c.get('db'), body.id, leaseFolderId, reservation.token).catch(() => {});
        }
    }
});

app.delete('/api/admin/storages/:id', storageSourceManageMiddleware, async (c) => {
    const id = c.req.param('id');
    const config = c.get('config') || {};
    const manager = c.get('configManager');
    const db = c.get('db');
    const sources = listStorages(config);
    const source = sources.find(item => item.id === id);
    if (!source) return c.json({ success: false, message: '存储源不存在' }, 404);
    const body = await c.req.json().catch(() => ({}));
    const force = c.req.query('force') === 'true' || body.force === true;
    const leaseFolderId = temporaryMountLeaseFolderId();
    const reservation = await reserveStorageMountRoot(db, id, leaseFolderId, { allowMultiple: true });
    if (!reservation.ok) return c.json({ success: false, message: reservation.message }, reservation.status);

    try {
        const contents = await getStorageSourceContentCounts(db, source, config);
        const hasContent = contents.files > 0 || contents.folders > 0 || contents.mounts > 0 || contents.versions > 0;
        if (hasContent && !force) {
            return c.json({
                success: false,
                requiresForce: true,
                operation: 'delete',
                contents,
                message: `该源仍关联 ${contents.files} 个文件、${contents.folders} 个目录、${contents.mounts} 个配置挂载点及 ${contents.versions} 个私有版本。强制删除会清理本地索引、相关分享和私有版本对象，解除挂载，但保留远端实时文件；之后可重新添加源并扫描导入。`
            }, 409);
        }

        const storage = c.get('storage');
        const resolveStorage = (row) => resolveStorageForCleanup(row, config, c.env || {}, storage, id);
        let detached;
        let purged;
        try {
            // Check the complete mount graph before cleanup. Purging a source also covers
            // non-mounted files, whose version objects can fail independently of aliases.
            await data.detachStorageMounts(db, id, {
                storage, resolveStorage, preserveRegistry: true, preflightOnly: true
            });
            purged = await data.purgeStorageSourceRecords(db, source, {
                storage,
                resolveStorage,
                includeLegacy: shouldIncludeLegacyStorageRows(source, config),
                includeDefaultFallback: shouldIncludeDefaultFallbackRows(source, config)
            });
            detached = await data.detachStorageMounts(db, id, { storage, resolveStorage, preserveRegistry: true });
        } catch (e) {
            console.warn(`删除存储源 ${id} 时清理本地记录失败:`, e.message);
            return c.json({
                success: false,
                message: `清理挂载镜像或私有版本失败，存储源配置未删除，可重试：${e.message}`
            }, 502);
        }

        const list = sources.filter(s => s.id !== id);
        const nextDefault = config.defaultStorageId === id ? (list[0] ? list[0].id : '') : config.defaultStorageId;
        const patch = { storages: list, defaultStorageId: nextDefault };
        if (list.length === 0) {
            // 旧版单源字段会在 storages 变空时被 listStorages 再次自动识别；清掉旧字段，
            // 否则刚删除的 legacy 源会在下一次刷新时复活。
            patch.storageMode = '';
            patch.s3 = {};
            patch.webdav = {};
            patch.telegram = {};
        }
        await manager.patch(patch);
        audit(c, 'storage_source_delete', { userId: c.get('user').id, target: id });
        return c.json({
            success: true,
            removedMounts: detached.removedMounts,
            unmountedMounts: detached.unmountedMounts,
            purged
        });
    } finally {
        await releaseStorageMountReservation(db, id, leaseFolderId, reservation.token).catch(() => {});
    }
});

// 管理员可查看全站各用户的挂载根目录与其子目录/文件；仅列出，不提供跨用户修改入口。
app.get('/api/admin/mount-browser', adminMiddleware, async (c) => {
    const db = c.get('db');
    const config = c.get('config') || {};
    const rows = await db.all(
        `SELECT f.id, f.user_id, f.name, f.parent_id, f.mount_source_id, f.mount_path,
                u.username AS owner_name
         FROM folders f JOIN users u ON u.id = f.user_id
         WHERE f.mount_source_id IS NOT NULL AND f.is_deleted = 0 AND f.deleted_at IS NULL
           AND NOT EXISTS (
               SELECT 1 FROM mount_aliases ma
               WHERE ma.alias_folder_id = f.id AND ma.user_id = f.user_id AND ma.mount_folder_id != f.id
           )
         ORDER BY u.username COLLATE NOCASE, f.name COLLATE NOCASE, f.id`
    );
    return c.json({ mounts: rows.map(row => {
        const source = findStorage(config, row.mount_source_id);
        return {
            folderId: Number(row.id),
            userId: Number(row.user_id),
            ownerName: row.owner_name,
            name: row.name,
            sourceId: row.mount_source_id,
            sourceName: source?.name || row.mount_source_id,
            sourceType: source?.type || 'unknown',
            remotePath: normalizeMountPath(row.mount_path || '/') || '/'
        };
    }) });
});

app.get('/api/admin/mount-hides', adminMiddleware, async (c) => {
    const mountFolderId = parseInt(c.req.query('mountFolderId'), 10);
    if (!Number.isInteger(mountFolderId) || mountFolderId <= 0) {
        return c.json({ success: false, message: '挂载目录 ID 无效' }, 400);
    }
    const db = c.get('db');
    const mount = await db.get(
        `SELECT id, user_id, name FROM folders
         WHERE id = ? AND mount_source_id IS NOT NULL AND is_deleted = 0 AND deleted_at IS NULL`,
        [mountFolderId]
    );
    if (!mount) return c.json({ success: false, message: '挂载目录不存在' }, 404);
    const context = await data.getMountContext(db, mountFolderId, mount.user_id);
    if (!context || !context.isOwner || context.mountFolderId !== Number(mountFolderId)) {
        return c.json({ success: false, message: '只能管理挂载所属用户的隐藏例外' }, 403);
    }
    const users = await db.all(
        `SELECT u.id, u.username,
                EXISTS(
                    SELECT 1 FROM mount_folder_hides mh
                    WHERE mh.mount_folder_id = ? AND mh.user_id = u.id
                ) AS is_hidden
         FROM users u WHERE u.id != ? ORDER BY u.username COLLATE NOCASE`,
        [mountFolderId, mount.user_id]
    );
    return c.json({
        mount: { folderId: Number(mount.id), ownerUserId: Number(mount.user_id), name: mount.name },
        users: users.map(user => ({ id: Number(user.id), username: user.username, hidden: !!user.is_hidden }))
    });
});

app.post('/api/admin/mount-hides', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const mountFolderId = parseInt(body.mountFolderId, 10);
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(mountFolderId) || mountFolderId <= 0 || !Number.isInteger(userId) || userId <= 0
        || typeof body.hidden !== 'boolean') {
        return c.json({ success: false, message: '挂载目录、用户或可见状态无效' }, 400);
    }
    const db = c.get('db');
    const mount = await db.get(
        `SELECT id, user_id, name FROM folders
         WHERE id = ? AND mount_source_id IS NOT NULL AND is_deleted = 0 AND deleted_at IS NULL`,
        [mountFolderId]
    );
    if (!mount) return c.json({ success: false, message: '挂载目录不存在' }, 404);
    const context = await data.getMountContext(db, mountFolderId, mount.user_id);
    if (!context || !context.isOwner || context.mountFolderId !== Number(mountFolderId)) {
        return c.json({ success: false, message: '只能管理挂载所属用户的隐藏例外' }, 403);
    }
    if (Number(mount.user_id) === userId) {
        return c.json({ success: false, message: '不能隐藏挂载所属用户自己的目录' }, 400);
    }
    const target = await data.findUserById(db, userId);
    if (!target) return c.json({ success: false, message: '用户不存在' }, 404);

    if (body.hidden) {
        await db.run(
            `INSERT OR IGNORE INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at)
             VALUES (?, ?, ?, ?)`,
            [mountFolderId, userId, c.get('user').id, Date.now()]
        );
    } else {
        await db.run('DELETE FROM mount_folder_hides WHERE mount_folder_id = ? AND user_id = ?', [mountFolderId, userId]);
    }
    audit(c, body.hidden ? 'mount_folder_hide' : 'mount_folder_unhide', {
        userId: c.get('user').id,
        target: String(userId),
        detail: `mount=${mountFolderId}`
    });
    return c.json({ success: true, mountFolderId, userId, hidden: body.hidden });
});

app.get('/api/admin/mount-browser/:userId/:folderId', adminMiddleware, async (c) => {
    const userId = parseInt(c.req.param('userId'), 10);
    const folderId = parseInt(c.req.param('folderId'), 10);
    if (!Number.isInteger(userId) || userId <= 0 || !Number.isInteger(folderId) || folderId <= 0) {
        return c.json({ success: false, message: '用户或目录 ID 无效' }, 400);
    }
    const db = c.get('db');
    const owner = await data.findUserById(db, userId);
    if (!owner) return c.json({ success: false, message: '目录所属用户不存在' }, 404);
    const mountContext = await data.getMountContext(db, folderId, userId);
    if (!mountContext || !mountContext.isOwner) {
        return c.json({ success: false, message: '只能浏览挂载所属用户的目录' }, 403);
    }
    const folder = await data.getFolder(db, folderId, userId, { allowHiddenMounts: true });
    if (!folder) return c.json({ success: false, message: '目录不存在' }, 404);
    const location = await resolveMountedFolderPath(db, folderId, userId);
    if (!location) return c.json({ success: false, message: '只能浏览挂载目录及其子目录' }, 403);

    const config = c.get('config') || {};
    const source = findStorage(config, location.sourceId);
    if (!source) return c.json({ success: false, message: '挂载目录对应的存储源不存在或已删除' }, 404);
    let remoteListing = null;
    if (source.type === 'webdav') {
        try {
            remoteListing = await syncMountedWebDAVFolder(c, folder, userId);
        } catch (e) {
            console.error('Admin mount browser WebDAV sync failed:', e);
            return c.json({ success: false, message: `读取挂载目录失败：${e.message}` }, 502);
        }
    }

    const contents = await data.getFolderContents(db, folderId, userId, { allowHiddenMounts: true });
    if (remoteListing) {
        const baseKey = toSafeStorageKey(remoteListing.path);
        contents.files = contents.files.filter(file => {
            const key = toSafeStorageKey(file.file_id || '');
            if (!key) return true;
            const underMount = !baseKey || key === baseKey || key.startsWith(`${baseKey}/`);
            if (!underMount) return true;
            const relative = baseKey ? key.slice(baseKey.length).replace(/^\/+/, '') : key;
            if (isLegacyWebDAVObjectKey(relative)) return true;
            return remoteListing.files.has(key);
        });
        contents.folders = contents.folders.filter(child => {
            if (!child.storage_id || child.storage_id !== remoteListing.sourceId || !child.mount_path || child.mount_source_id) return true;
            if (!mountPathHasChild(remoteListing.path, child.mount_path)) return true;
            return remoteListing.folders.has(normalizeMountPath(child.mount_path));
        });
    }

    const path = await data.getFolderPath(db, folderId, userId);
    return c.json({
        owner: { id: owner.id, username: owner.username },
        mount: {
            rootFolderId: location.mountRootId,
            sourceId: location.sourceId,
            sourceName: source.name || source.id,
            sourceType: source.type,
            remotePath: location.path
        },
        path: path.map(item => ({ id: item.id, name: item.name })),
        contents: {
            folders: contents.folders.map(item => ({ id: Number(item.id), name: item.name, type: 'folder' })),
            files: contents.files.map(item => ({
                name: item.fileName,
                size: Math.max(0, Number(item.size) || 0),
                date: Number(item.date) || 0,
                mimetype: item.mimetype || 'application/octet-stream',
                type: 'file'
            }))
        }
    });
});

// 修改全局挂载入口在各用户目录树中的显示名称，不改变远端路径或对象。
app.post('/api/admin/mount/rename', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const folderId = parseInt(body.folderId, 10);
    const name = data.sanitizeName(body.name);
    if (!Number.isInteger(folderId) || folderId <= 0 || !name) {
        return c.json({ success: false, message: '挂载目录或新名称无效' }, 400);
    }

    const db = c.get('db');
    const user = c.get('user');
    const folder = await db.get(
        `SELECT id, parent_id FROM folders
         WHERE id = ? AND user_id = ? AND mount_source_id IS NOT NULL AND is_deleted = 0 AND deleted_at IS NULL`,
        [folderId, user.id]
    );
    if (!folder) return c.json({ success: false, message: '挂载目录不存在或不属于当前管理员' }, 404);
    const mountContext = await data.getMountContext(db, folderId, user.id);
    if (!mountContext || !mountContext.isOwner
        || String(mountContext.mountFolderId) !== String(folderId)
        || String(mountContext.aliasFolderId) !== String(folderId)) {
        return c.json({ success: false, message: '只能修改自己拥有的全局挂载入口名称' }, 403);
    }
    const conflict = await db.get(
        `SELECT id FROM folders WHERE user_id = ? AND parent_id IS ? AND name = ?
         AND id != ? AND is_deleted = 0 AND deleted_at IS NULL LIMIT 1`,
        [user.id, folder.parent_id, name, folderId]
    );
    if (conflict) return c.json({ success: false, message: '该目录下已经有同名文件夹，请换一个名称' }, 409);

    const result = await data.renameGlobalMountAliases(db, folderId, name);
    audit(c, 'mount_folder_rename', { userId: user.id, target: String(folderId), detail: name });
    return c.json({ success: true, folderId, name, aliasesRenamed: result.aliasesRenamed });
});

// 目录级挂载：把这个目录变成某个源上某个路径的映射
app.post('/api/admin/mount', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get('db');
    const config = c.get('config') || {};
    const user = c.get('user');

    const folderId = parseInt(body.folderId, 10);
    if (!Number.isInteger(folderId)) return c.json({ success: false, message: '缺少目录 ID' }, 400);

    const isUnmount = body.unmount === true;
    const folder = await db.get(
        isUnmount
            ? 'SELECT * FROM folders WHERE id = ? AND is_deleted = 0 AND deleted_at IS NULL'
            : 'SELECT * FROM folders WHERE id = ? AND user_id = ? AND is_deleted = 0 AND deleted_at IS NULL',
        isUnmount ? [folderId] : [folderId, user.id]
    );
    if (!folder) return c.json({ success: false, message: '目录不存在或不属于当前管理员' }, 404);
    const folderOwnerId = Number(folder.user_id);
    const mountContext = await data.getMountContext(db, folderId, folderOwnerId);
    if (isUnmount && folderOwnerId !== Number(user.id)) {
        const configuredRoots = folder.mount_source_id
            ? await getConfiguredStorageMounts(db, folder.mount_source_id)
            : [];
        if (!configuredRoots.some(root => String(root.id) === String(folderId))) {
            return c.json({ success: false, message: '只能解除其他用户的真实全局挂载根，不能操作用户别名' }, 403);
        }
    } else if (mountContext && !mountContext.isOwner) {
        return c.json({ success: false, message: '不能修改其他用户的全局挂载目录' }, 403);
    }
    if (!isUnmount && mountContext && String(mountContext.aliasFolderId) !== String(folderId)) {
        return c.json({ success: false, message: '不能在全局挂载目录内部再嵌套挂载其他存储源' }, 409);
    }

    // 解除挂载：清理所有用户的镜像、分享和私有版本对象，但保留拥有者的空目录与远端实时文件。
    if (isUnmount) {
        if (folder.mount_source_id) {
            const reservation = await reserveStorageMountRoot(db, folder.mount_source_id, folderId, {
                allowMultiple: true,
                requireExistingRoot: true
            });
            if (!reservation.ok) {
                return c.json({ success: false, message: reservation.message }, reservation.status);
            }
            try {
                await detachGlobalMountForRequest(c, db, folderId, { preserveRegistry: true });
            } catch (e) {
                await releaseStorageMountReservation(db, folder.mount_source_id, folderId, reservation.token).catch(() => {});
                return c.json({
                    success: false,
                    message: `解除挂载或清理私有版本失败，原挂载仍保留，可重试：${e.message}`
                }, 502);
            }
            await releaseStorageMountReservation(db, folder.mount_source_id, folderId, reservation.token).catch(() => {});
        } else {
            await db.run(
                'UPDATE folders SET mount_path = NULL, storage_id = NULL, mount_auto_created = 0 WHERE id = ? AND user_id = ?',
                [folderId, folderOwnerId]
            );
        }
        audit(c, 'storage_unmount', { userId: user.id, target: String(folderId) });
        return c.json({ success: true, unmounted: true });
    }

    const sourceId = body.sourceId;
    const mountSource = findStorage(config, sourceId);
    if (!mountSource) return c.json({ success: false, message: '存储源不存在' }, 400);
    if (folder.mount_source_id && String(folder.mount_source_id) !== String(sourceId)) {
        return c.json({ success: false, message: '该目录已挂载到另一个存储源，请先解除现有挂载后再更换。' }, 409);
    }
    const existingMounts = await getConfiguredStorageMounts(db, sourceId);
    if (existingMounts.length > 1) {
        return c.json({
            success: false,
            code: 'DUPLICATE_SOURCE_MOUNTS',
            message: `检测到该源已有 ${existingMounts.length} 个配置挂载目录（不含用户别名）。这是旧数据重复挂载；请管理员逐个解除多余挂载后重试。`,
            mounts: existingMounts.map(root => ({ id: Number(root.id), name: root.name, path: root.mount_path || '/', owner: root.owner_name || '' }))
        }, 409);
    }
    if (existingMounts.length === 1 && String(existingMounts[0].id) !== String(folderId)) {
        const root = existingMounts[0];
        return c.json({
            success: false,
            code: 'SOURCE_ALREADY_MOUNTED',
            message: `该源已挂载到「${root.name}」（${root.mount_path || '/'}）。每个源只能配置一个挂载目录；请先解除现有挂载再更换。`,
            mounts: [{ id: Number(root.id), name: root.name, path: root.mount_path || '/', owner: root.owner_name || '' }]
        }, 409);
    }

    const rawMountPath = body.path === undefined ? '/' : body.path;
    const mountPath = normalizeMountPath(rawMountPath);
    if (mountPath === null) {
        return c.json({ success: false, message: `挂载路径不合法：${rawMountPath}。请填写存储源内的绝对路径（以 / 开头，不能包含 ..）` }, 400);
    }
    if (mountSource.type === 'webdav' && isReservedWebDAVPath(mountPath)) {
        return c.json({ success: false, message: 'WebDAV 系统保留目录不能作为挂载路径' }, 400);
    }

    // 挂载点必须是空目录，否则原有内容会被“遮住”
    const children = (await db.get(
        'SELECT (SELECT COUNT(*) FROM files WHERE folder_id = ? AND is_deleted = 0) AS files, (SELECT COUNT(*) FROM folders WHERE parent_id = ? AND is_deleted = 0) AS folders',
        [folderId, folderId]
    ));
    if ((children?.files || 0) > 0 || (children?.folders || 0) > 0) {
        return c.json({ success: false, message: '只能挂载到空目录，否则已存在的文件会被遮住。请先新建一个空文件夹。' }, 409);
    }

    const reservation = await reserveStorageMountRoot(db, sourceId, folderId);
    if (!reservation.ok) {
        return c.json({ success: false, ...(reservation.mounts ? { mounts: reservation.mounts } : {}), message: reservation.message }, reservation.status);
    }

    // Hold the source lease across the remote path check and the metadata update so delete,
    // unmount, or another mount request cannot race a slow WebDAV/S3 listing.
    try {
        const storage = getStorageById(sourceId, config, c.env);
        if (typeof storage.listDirectory === 'function') {
            await storage.listDirectory(mountPath);
        } else {
            const listing = await storage.list(mountPath);
            if (!listing || listing.error) {
                throw new Error(`无法读取远端路径 ${mountPath}：${listing?.error || '未知错误'}`);
            }
        }
    } catch (e) {
        await releaseStorageMountReservation(db, sourceId, folderId, reservation.token).catch(() => {});
        return c.json({ success: false, message: `存储源不可用：${e.message}` }, 400);
    }
    const currentMountPath = normalizeMountPath(folder.mount_path || '/');
    const sameSource = String(folder.mount_source_id || '') === String(sourceId);
    try {
        if (folder.mount_source_id
            && (String(folder.mount_source_id) !== String(sourceId) || currentMountPath !== mountPath)) {
            await detachGlobalMountForRequest(c, db, folderId, {
                clearAutoCreated: false,
                preserveRegistry: sameSource
            });
        }
        await db.run(
            'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = NULL WHERE id = ? AND user_id = ?',
            [sourceId, mountPath, folderId, user.id]
        );
        await finishStorageMountReservation(db, sourceId, folderId, reservation.token);
        await data.ensureGlobalMountAliasesForAllUsers(db);
    } catch (e) {
        await releaseStorageMountReservation(db, sourceId, folderId, reservation.token).catch(() => {});
        return c.json({
            success: false,
            message: `保存挂载失败，原挂载映射保持或可重试：${e.message}`
        }, 502);
    }
    audit(c, 'storage_mount', { userId: user.id, target: String(folderId), detail: `${sourceId}:${mountPath}` });
    return c.json({ success: true, folderId, sourceId, path: mountPath });
});

// 存储概览：只读。管理面板不再有「存储模式」这个概念（见 OpenList：只维护源列表），
// 但旧部署的 storageMode / s3 / webdav / telegram 配置仍然会被识别成一个源，所以这里只报告状态。
app.get('/api/admin/storage-mode', storageSourceManageMiddleware, async (c) => {
    const config = c.get('config') || {};
    const activeId = defaultStorageId(config);
    const active = activeId ? findStorage(config, activeId) : null;
    return c.json({
        mode: config.storageMode || (active ? active.type : ''),
        activeStorageId: activeId,
        activeStorageName: active ? active.name : null,
        storages: listStorages(config).length,
        available: availableStorageModes(c.env),
        r2Bound: !!c.env.R2,
        // 只有 S3 类型支持直链预签名（多源时按目标目录所属的源判断）
        presignSupported: (active ? active.type : config.storageMode) === 's3'
    });
});

// 记录类开关（审计日志 / 操作记录 / 用量统计）：默认全部关闭。
// 关闭时会顺手清空该功能的历史数据（用户明确要求「关闭即清空」）。
// 注意：登录会话不在此列 —— 会话令牌是登录凭证，关掉会导致所有人都登录不了。
const RECORDING_TABLES = {
    auditLogEnabled: { table: 'audit_logs', label: '审计日志' },
    operationLogEnabled: { table: 'audit_logs', label: '操作记录' },
    metricsEnabled: { table: 'metrics_daily', label: '用量统计' }
};

function recordingState(config) {
    const state = {};
    for (const flag of RECORDING_FLAGS) state[flag] = config[flag] === true;
    return state;
}

app.get('/api/admin/recording', adminMiddleware, async (c) => {
    const db = c.get('db');
    const config = c.get('config') || {};
    const counts = {};
    try {
        counts.auditLogs = (await db.get('SELECT COUNT(*) AS n FROM audit_logs'))?.n || 0;
        counts.metricsRows = (await db.get('SELECT COUNT(*) AS n FROM metrics_daily'))?.n || 0;
        counts.sessions = (await db.get('SELECT COUNT(*) AS n FROM auth_tokens'))?.n || 0;
    } catch (e) {
        console.warn('读取记录类统计失败:', e.message);
    }
    return c.json({ ...recordingState(config), counts });
});

app.post('/api/admin/recording', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const flag = body.flag;
    if (!RECORDING_FLAGS.includes(flag)) {
        return c.json({ success: false, message: `未知的开关：${flag}` }, 400);
    }
    if (typeof body.enabled !== 'boolean') {
        return c.json({ success: false, message: 'enabled 必须是布尔值' }, 400);
    }

    const config = c.get('config') || {};
    const manager = c.get('configManager');
    await manager.patch({ [flag]: body.enabled });

    const db = c.get('db');
    let purgedRows = 0;
    let purgedTable = null;

    if (!body.enabled) {
        const target = RECORDING_TABLES[flag];
        // audit_logs 由两个开关共用：只有两个都关闭时才清空，否则会误删另一个视图的数据
        const stillNeeded = target.table === 'audit_logs'
            && (flag === 'auditLogEnabled' ? config.operationLogEnabled : config.auditLogEnabled) === true;
        if (!stillNeeded) {
            try {
                const result = await db.run(`DELETE FROM ${target.table}`);
                purgedRows = result?.meta?.changes || 0;
                purgedTable = target.table;
            } catch (e) {
                console.warn(`[${flag}] 清空历史失败:`, e.message);
            }
        }
    }

    // 这条操作日志只归属被切换的那个视图：
    //   - 打开开关：视图现在开着，记一条
    //   - 关闭开关：视图刚刚关掉，它自己看不到这条记录，而且紧接着要清空历史表，
    //     因此不写（否则界面显示「已清空」，表里却立刻又多一行）
    const after = { ...config, [flag]: body.enabled };
    if (body.enabled) {
        audit(c, 'recording_enable', {
            userId: c.get('user').id,
            target: flag,
            views: [flag]
        });
    }

    return c.json({ success: true, ...recordingState(after), purgedRows, purgedTable });
});

// 开放注册开关：默认关闭。改完立即生效（配置有 15s 进程内缓存，save 会主动失效）。
app.get('/api/admin/registration', adminMiddleware, async (c) => {
    const config = c.get('config') || {};
    const envDefault = String(c.env.ALLOW_REGISTRATION).toLowerCase() === 'true';
    const explicit = typeof config.allowRegistration === 'boolean';
    return c.json({
        // 面板上显示"实际生效"的值：面板设置优先，未设置过才回落到环境变量
        allowRegistration: explicit ? config.allowRegistration : envDefault,
        envDefault,
        explicit
    });
});

app.post('/api/admin/registration', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.allowRegistration !== 'boolean') {
        return c.json({ success: false, message: 'allowRegistration 必须是布尔值' }, 400);
    }
    await c.get('configManager').save({ allowRegistration: body.allowRegistration });
    audit(c, 'registration_toggle', {
        userId: c.get('user').id,
        target: body.allowRegistration ? 'open' : 'closed'
    });
    return c.json({ success: true, allowRegistration: body.allowRegistration });
});

app.post('/api/admin/storage-mode', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const allowed = ['', ...STORAGE_MODES];
    if (!allowed.includes(body.mode)) {
        return c.json({ success: false, message: '不支持的存储模式' }, 400);
    }
    if (body.mode === 'r2' && !c.env.R2) {
        return c.json({ success: false, message: '未绑定 R2 存储桶。请在 wrangler.toml 中添加 [[r2_buckets]] 绑定（变量名 R2）后重新部署。' }, 400);
    }
    if (body.mode === 'local' && !availableStorageModes(c.env).includes('local')) {
        return c.json({ success: false, message: '本地文件系统存储仅支持普通 Node.js 自托管部署，Cloudflare Workers/Pages 无法访问主机磁盘。' }, 400);
    }
    if (body.mode === 'local') {
        try { getStorage('local', c.get('config') || {}, c.env); }
        catch (error) { return c.json({ success: false, message: error.message }, 400); }
    }
    await c.get('configManager').save({ storageMode: body.mode });
    audit(c, 'storage_mode_change', { userId: c.get('user').id, target: body.mode || 'none' });
    return c.json({ success: true });
});

function probeConditionalConflict(error) {
    const message = String(error?.message || error || '');
    return /(?:\b409\b|\b412\b|precondition|conditionalrequestconflict|already exists|同名项目|operation-specific object key already exists)/i.test(message);
}

function storageProbeError(error, config) {
    return redactConfiguredSecrets(error?.message || String(error || '存储协议探测失败'), config).slice(0, 400);
}

async function inspectSaveProbeObject(storage, key, userId, candidates) {
    const metadata = await storage.head(key);
    if (!metadata) return { exists: false, matchedIndex: null };
    for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        if (Number(metadata.size) !== candidate.bytes.byteLength) continue;
        if (await webDAVObjectMatchesDigest(
            storage, key, userId, candidate.bytes.byteLength, candidate.sha256, metadata
        )) return { exists: true, matchedIndex: index };
    }
    return { exists: true, matchedIndex: null };
}

async function writeSaveProbeObject(storage, type, key, bytes, userId, operationId) {
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    if (type === 'webdav') {
        return storage.putObject(key, blob, 'application/octet-stream', { overwrite: false });
    }
    return storage.upload(blob, 'webdisk-save-probe.bin', 'application/octet-stream', userId, 'save-probe', {
        key, overwrite: false, operationId
    });
}

async function runStorageSaveProtocolProbe(storage, type, userId, config) {
    const operationId = crypto.randomUUID();
    const objectKey = `.webdisk-save-probes/${operationId}`;
    const candidates = [
        new TextEncoder().encode(`WebDisk save protocol probe A\n${operationId}\n`),
        new TextEncoder().encode(`WebDisk save protocol probe B\n${operationId}\n`)
    ];
    const candidateDigests = await Promise.all(candidates.map(bytes => sha256Hex(bytes)));
    const payloads = candidates.map((bytes, index) => ({ bytes, sha256: candidateDigests[index] }));
    const result = {
        operationId,
        objectKey: type === 'telegram' ? null : objectKey,
        passed: false,
        conditionalWrite: type === 'telegram'
            ? { status: 'unsupported', detail: 'Telegram Bot API 不提供对象键或条件写入语义。' }
            : { status: 'not_run', detail: '' },
        readBack: { status: 'not_run', detail: '' },
        delete: { status: 'not_run', detail: '' },
        cleanup: { status: 'not_needed', detail: '' },
        warning: type === 'telegram'
            ? 'Telegram 条件写入无法验证；若上传响应丢失，使用 caption 中的操作 ID 人工查找，系统不会自动删除未知消息。'
            : ''
    };

    if (type === 'telegram') {
        let uploadAttempted = false;
        let telegramMessage = null;
        try {
            uploadAttempted = true;
            const uploaded = await storage.upload(
                new Blob([payloads[0].bytes], { type: 'application/octet-stream' }),
                'webdisk-save-probe.bin', 'application/octet-stream', userId, 'save-probe', { operationId }
            );
            telegramMessage = {
                fileId: uploaded?.fileId || '',
                messageId: uploaded?.tgMessageId ?? null,
                thumbId: uploaded?.thumbId || null
            };
            if (!telegramMessage.fileId || telegramMessage.messageId == null) {
                throw new Error('Telegram 上传没有返回可用于安全删除的消息 ID');
            }
            const matches = await webDAVObjectMatchesDigest(
                storage, telegramMessage.fileId, userId,
                payloads[0].bytes.byteLength, payloads[0].sha256
            );
            result.readBack = matches
                ? { status: 'passed', detail: '下载内容长度与 SHA-256 均匹配。' }
                : { status: 'failed', detail: '读回内容与本次探测数据不一致。' };
        } catch (error) {
            result.readBack = { status: 'failed', detail: storageProbeError(error, config) };
            if (uploadAttempted && !telegramMessage?.messageId) {
                result.cleanup = {
                    status: 'manual_review',
                    detail: `无法安全删除响应中没有消息 ID 的 Telegram 测试消息；请在目标会话搜索操作 ID ${operationId}。`
                };
            }
        }

        if (telegramMessage?.messageId != null) {
            try {
                await storage.remove([{
                    file_id: telegramMessage.fileId,
                    tg_message_id: telegramMessage.messageId,
                    thumb_file_id: telegramMessage.thumbId
                }], [], userId);
                result.delete = { status: 'passed', detail: 'Telegram deleteMessages API 确认删除。' };
                result.cleanup = { status: 'passed', detail: '已按本次响应返回的消息 ID 删除临时消息。' };
            } catch (error) {
                result.delete = { status: 'failed', detail: storageProbeError(error, config) };
                result.cleanup = {
                    status: 'manual_review',
                    detail: `Telegram 未确认删除；请检查目标会话中的操作 ID ${operationId}。`
                };
            }
        }
        result.passed = ['passed', 'unsupported'].includes(result.conditionalWrite.status)
            && result.readBack.status === 'passed' && result.cleanup.status === 'passed';
        return result;
    }

    let probeKey = objectKey;
    let mayExist = false;
    try {
        mayExist = true;
        let firstWriteError = null;
        let firstWrite = null;
        try {
            firstWrite = await writeSaveProbeObject(storage, type, probeKey, payloads[0].bytes, userId, operationId);
        } catch (error) {
            firstWriteError = error;
        }
        if (firstWrite?.fileId && typeof firstWrite.fileId === 'string') {
            probeKey = firstWrite.fileId;
            result.objectKey = probeKey;
        }
        const firstIdentity = await inspectSaveProbeObject(storage, probeKey, userId, payloads);
        if (!firstIdentity.exists || firstIdentity.matchedIndex !== 0) {
            throw firstWriteError || new Error(firstIdentity.exists
                ? '创建后对象内容与探测数据不符；为保护未知内容，不会删除该对象。'
                : '条件创建后未找到探测对象。');
        }
        result.readBack = { status: 'passed', detail: '读回内容长度与 SHA-256 匹配。' };
        if (firstWriteError) {
            result.warning = `初次写入响应不确定，但已通过唯一键和 SHA-256 确认探测对象；${storageProbeError(firstWriteError, config)}`;
        }

        let collisionError = null;
        let secondWriteReturned = false;
        try {
            await writeSaveProbeObject(storage, type, probeKey, payloads[1].bytes, userId, operationId);
            secondWriteReturned = true;
        } catch (error) {
            collisionError = error;
        }
        const afterCollision = await inspectSaveProbeObject(storage, probeKey, userId, payloads);
        if (afterCollision.exists && afterCollision.matchedIndex === 0) {
            if (!collisionError || probeConditionalConflict(collisionError)) {
                result.conditionalWrite = {
                    status: 'passed',
                    detail: collisionError
                        ? '重复创建被目标服务拒绝，原对象保持不变。'
                        : '重复创建响应成功但原对象字节保持不变。'
                };
            } else {
                result.conditionalWrite = {
                    status: 'inconclusive',
                    detail: `目标内容未变，但第二次写入因非条件冲突错误结束：${storageProbeError(collisionError, config)}`
                };
            }
        } else if (afterCollision.exists && afterCollision.matchedIndex === 1) {
            result.conditionalWrite = {
                status: 'failed',
                detail: '重复写入改变了现存对象；目标服务未按预期保护已存在的对象。'
            };
            if (secondWriteReturned) result.readBack = { status: 'passed', detail: '重复写入后的对象与第二份探测数据匹配。' };
        } else {
            result.conditionalWrite = {
                status: 'inconclusive',
                detail: afterCollision.exists
                    ? '对象内容不再匹配任一探测数据；为安全起见不会删除。'
                    : (collisionError ? storageProbeError(collisionError, config) : '重复写入后未找到对象。')
            };
        }
    } catch (error) {
        if (result.readBack.status === 'not_run') {
            result.readBack = { status: 'failed', detail: storageProbeError(error, config) };
        }
        if (result.conditionalWrite.status === 'not_run') {
            result.conditionalWrite = { status: 'failed', detail: storageProbeError(error, config) };
        }
    } finally {
        if (mayExist) {
            try {
                const identity = await inspectSaveProbeObject(storage, probeKey, userId, payloads);
                if (!identity.exists) {
                    result.cleanup = { status: 'passed', detail: '未发现残留探测对象。' };
                } else if (identity.matchedIndex === 0 || identity.matchedIndex === 1) {
                    let deleteError = null;
                    try {
                        if (typeof storage.deleteObject === 'function') {
                            await storage.deleteObject(probeKey);
                        } else if (typeof storage.remove === 'function') {
                            await storage.remove([{ file_id: probeKey }], [], userId);
                        } else {
                            throw new Error(`${type} adapter does not expose object deletion`);
                        }
                    } catch (error) {
                        deleteError = error;
                    }
                    const remaining = await storage.head(probeKey);
                    if (!remaining) {
                        result.delete = { status: 'passed', detail: '删除后 HEAD 确认对象不存在。' };
                        result.cleanup = { status: 'passed', detail: '仅清理 SHA-256 与本次探测内容匹配的对象。' };
                    } else {
                        result.delete = { status: 'failed', detail: storageProbeError(deleteError || new Error('删除后对象仍存在。'), config) };
                        result.cleanup = { status: 'failed', detail: '删除未完成；探测对象仍存在。' };
                    }
                } else {
                    result.delete = { status: 'skipped', detail: '对象内容无法确认属于本次探测，因此未删除。' };
                    result.cleanup = { status: 'manual_review', detail: `对象仍存在且内容不匹配；请勿手动删除，核对键 ${probeKey} 与操作 ID ${operationId}。` };
                }
            } catch (error) {
                result.delete = { status: 'failed', detail: storageProbeError(error, config) };
                result.cleanup = { status: 'manual_review', detail: `无法确认或清理探测对象；如需人工检查，请使用操作 ID ${operationId} 与临时键 ${probeKey}。` };
            }
        }
    }
    result.passed = ['passed', 'unsupported'].includes(result.conditionalWrite.status)
        && result.readBack.status === 'passed' && result.delete.status === 'passed'
        && result.cleanup.status === 'passed';
    return result;
}

// 连接测试：按「存储源」测试。三种用法：
//   1. { id }                       测已保存的源
//   2. { type, config }             测表单里还没保存的内容
//   3. { mode, s3/webdav/telegram } 旧调用方式，内部转成 2
// 不依赖 listStorages 的「旧配置合成」逻辑：直接按类型构造临时源来测，
// 这样即使 storageMode 为空、只有 s3/webdav 段，也能正常测试。
app.post('/api/admin/storage-test', storageSourceManageMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const config = c.get('config') || {};

    let sourceId = typeof body.id === 'string' && body.id ? body.id : '';
    let type = STORAGE_MODES.includes(body.type) ? body.type : '';
    let sourceConfig = (body.config && typeof body.config === 'object') ? body.config : null;
    let storageTestConfig = config;

    // 旧调用方式：{ mode, webdav: {...} }
    if (!type && STORAGE_MODES.includes(body.mode)) {
        type = body.mode;
        const legacySection = body[type];
        if (legacySection && typeof legacySection === 'object') {
            sourceConfig = { ...legacySection };
        }
    }

    if (!sourceId && !type) {
        return c.json({ success: false, message: '请指定要测试的存储源' }, 400);
    }

    try {
        let storage;
        if (sourceId && !sourceConfig) {
            // 测已保存的源（源不存在/已停用会在这里报错）
            storage = getStorageById(sourceId, config, c.env);
            type = findStorage(config, sourceId)?.type || config.storageMode || '';
        } else {
            const saved = sourceId ? findStorage(config, sourceId) : null;
            type = type || saved?.type;
            if (!STORAGE_MODES.includes(type)) {
                return c.json({ success: false, message: `未知的存储类型：${type || '未指定'}` }, 400);
            }
            // 以同类型已保存源为底（旧配置也能取到 s3 / webdav / telegram 段），
            // 再用表单里填的值覆盖；留空的密文字段保持原值。
            const base = { ...(saved?.config || config[type] || {}) };
            const merged = { ...base };
            for (const [key, value] of Object.entries(sourceConfig || {})) {
                if (SECRET_STORAGE_FIELDS.includes(key) && value === '') continue;
                merged[key] = value;
            }
            // Telegram 未填时沿用环境变量的兜底凭据
            if (type === 'telegram' && !merged.botToken && !merged.chatId) {
                merged.botToken = c.env.TG_BOT_TOKEN;
                merged.chatId = c.env.TG_CHAT_ID;
            }
            const tempSource = { id: sourceId || `__test-${type}`, type, name: 'test', config: merged, enabled: true };
            storageTestConfig = {
                ...config,
                [type]: merged,
                storages: [...listStorages(config).filter(item => item.id !== tempSource.id), tempSource]
            };
            storage = getStorageById(tempSource.id, storageTestConfig, c.env);
        }

        if (typeof storage.test !== 'function') {
            return c.json({ success: false, message: '该后端不支持连接测试' }, 400);
        }
        const startedAt = Date.now();
        const result = await storage.test();
        const latencyMs = Date.now() - startedAt;
        if (body.verifySaveProtocol !== true) {
            return c.json({ success: true, message: result.message, latencyMs });
        }
        if (!STORAGE_MODES.includes(type)) {
            return c.json({ success: false, message: `无法识别存储类型：${type || '未指定'}` }, 400);
        }
        const saveProtocol = await runStorageSaveProtocolProbe(storage, type, c.get('user').id, storageTestConfig);
        return c.json({ success: true, message: result.message, latencyMs, saveProtocol });
    } catch (e) {
        return c.json({ success: false, message: redactConfiguredSecrets(e.message || '连接失败', storageTestConfig) }, 400);
    }
});

function resolveMaintenanceStorageSource(config = {}, body = {}) {
    const storages = listStorages(config);
    let source = null;
    const requestedId = body.storageId;
    const requestedType = body.storageType;

    if (requestedId !== undefined && requestedId !== null && requestedId !== '') {
        if (typeof requestedId !== 'string' || !requestedId.trim()) {
            return { error: { status: 400, message: '存储源 ID 无效' } };
        }
        source = storages.find(item => item.id === requestedId.trim());
        if (!source) return { error: { status: 404, message: '存储源不存在' } };
        if (source.enabled === false) return { error: { status: 409, message: '存储源已停用' } };
        if (requestedType !== undefined && requestedType !== null && requestedType !== ''
            && requestedType !== source.type) {
            return { error: { status: 400, message: '存储源类型与请求不匹配' } };
        }
    } else if (requestedType !== undefined && requestedType !== null && requestedType !== '') {
        if (typeof requestedType !== 'string' || !STORAGE_MODES.includes(requestedType)) {
            return { error: { status: 400, message: `未知的存储类型：${String(requestedType)}` } };
        }
        const matches = storages.filter(item => item.type === requestedType && item.enabled !== false);
        if (matches.length === 0) return { error: { status: 404, message: '没有启用的该类型存储源' } };
        if (matches.length > 1) {
            return { error: { status: 400, message: '该类型配置了多个存储源，请指定 storageId' } };
        }
        source = matches[0];
    } else {
        const id = defaultStorageId(config);
        source = storages.find(item => item.id === id) || null;
        if (!source) return { error: { status: 400, message: '尚未配置可用的存储后端' } };
    }

    if (source.type === 'telegram') {
        return { error: { status: 400, message: 'Telegram 不支持列举对象，无法扫描或对账' } };
    }
    return { source };
}

function parsePositiveInteger(value) {
    if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
    if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

// 存储对账：数据库记录 ↔ 存储对象
app.post('/api/admin/reconcile', adminMiddleware, async (c) => {
    const parsedBody = await c.req.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};
    const config = c.get('config') || {};
    const db = c.get('db');
    const rawUserId = body.userId;
    const targetUserId = rawUserId === undefined || rawUserId === null || rawUserId === ''
        ? c.get('user').id
        : parsePositiveInteger(rawUserId);
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        return c.json({ success: false, message: '用户 ID 无效' }, 400);
    }
    if (!(await data.findUserById(db, targetUserId))) return c.json({ success: false, message: '用户不存在' }, 404);

    const selected = resolveMaintenanceStorageSource(config, body);
    if (selected.error) return c.json({ success: false, message: selected.error.message }, selected.error.status);
    const source = selected.source;

    try {
        const storage = getStorageById(source.id, config, c.env);
        const report = await data.reconcileStorage(db, storage, targetUserId, source.type, {
            limit: body.limit,
            storageId: source.id,
            config
        });
        report.storageName = source.name || source.id;
        return c.json({ success: true, report, removedOrphans: 0 });
    } catch (e) {
        console.error('Reconcile failed:', e);
        return c.json({ success: false, message: e.message || '对账失败' }, 500);
    }
});

app.post('/api/admin/reconcile/action', adminMiddleware, async (c) => {
    const parsedBody = await c.req.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};
    const action = body.action;
    if (!['cleanupMissing', 'deleteOrphans'].includes(action)) {
        return c.json({ success: false, message: '对账清理操作无效' }, 400);
    }
    const candidateField = action === 'cleanupMissing' ? 'missing' : 'orphans';
    const rawCandidates = body[candidateField];
    if (!Array.isArray(rawCandidates) || rawCandidates.length === 0 || rawCandidates.length > 20000) {
        return c.json({ success: false, message: '请重新扫描并提交有效的对账项目' }, 400);
    }
    const requestedMissing = new Map();
    const requestedOrphans = new Set();
    if (action === 'cleanupMissing') {
        for (const item of rawCandidates) {
            if (!item || typeof item !== 'object' || Array.isArray(item)
                || typeof item.messageId !== 'string' || !item.messageId
                || typeof item.fileId !== 'string' || !item.fileId) continue;
            requestedMissing.set(JSON.stringify([item.messageId, item.fileId]), {
                messageId: item.messageId,
                fileId: item.fileId
            });
        }
        if (requestedMissing.size === 0) {
            return c.json({ success: false, message: '缺失记录清理项目无效' }, 400);
        }
    } else {
        for (const fileId of rawCandidates) {
            if (typeof fileId === 'string' && fileId) requestedOrphans.add(fileId);
        }
        if (requestedOrphans.size === 0) {
            return c.json({ success: false, message: '孤儿对象清理项目无效' }, 400);
        }
    }

    const rawUserId = body.userId;
    const targetUserId = rawUserId === undefined || rawUserId === null || rawUserId === ''
        ? c.get('user').id
        : parsePositiveInteger(rawUserId);
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        return c.json({ success: false, message: '用户 ID 无效' }, 400);
    }
    if (!(await data.findUserById(c.get('db'), targetUserId))) {
        return c.json({ success: false, message: '用户不存在' }, 404);
    }

    const config = c.get('config') || {};
    const selected = resolveMaintenanceStorageSource(config, body);
    if (selected.error) return c.json({ success: false, message: selected.error.message }, selected.error.status);
    const source = selected.source;

    try {
        const storage = getStorageById(source.id, config, c.env);
        const report = await data.reconcileStorage(c.get('db'), storage, targetUserId, source.type, {
            limit: body.limit,
            storageId: source.id,
            config
        });
        if (action === 'cleanupMissing') {
            const confirmedMissing = report.missing.filter(item => item && item.error == null
                && typeof item.messageId === 'string' && typeof item.fileId === 'string'
                && requestedMissing.has(JSON.stringify([item.messageId, item.fileId])));
            const cleanup = await data.removeMissingFileRecords(
                c.get('db'), storage, confirmedMissing, targetUserId, source.type,
                { storageId: source.id, config }
            );
            const removedMissing = Number(cleanup.removed) || 0;
            const skippedMissing = Math.max(0, requestedMissing.size - removedMissing);
            if (removedMissing > 0) {
                audit(c, 'storage_reconcile_cleanup_missing', {
                    userId: c.get('user').id,
                    target: String(targetUserId),
                    detail: `storage=${source.id} cleaned=${removedMissing} skipped=${skippedMissing}`
                });
            }
            return c.json({ success: true, action, removedMissing, skippedMissing, truncated: report.truncated });
        }

        if (report.orphanScan !== 'ok') {
            return c.json({ success: false, message: `孤儿对象重新扫描未完成，未删除任何对象：${report.orphanScan}` }, 409);
        }
        const selectedOrphans = report.orphans.filter(item => requestedOrphans.has(item.fileId));
        const removedOrphans = await data.removeOrphanObjects(storage, selectedOrphans, targetUserId);
        const skippedOrphans = Math.max(0, requestedOrphans.size - removedOrphans);
        if (removedOrphans > 0) {
            audit(c, 'storage_reconcile_delete_orphans', {
                userId: c.get('user').id,
                target: String(targetUserId),
                detail: `storage=${source.id} deleted=${removedOrphans} skipped=${skippedOrphans}`
            });
        }
        return c.json({ success: true, action, removedOrphans, skippedOrphans, truncated: report.truncated });
    } catch (error) {
        console.error('Reconcile cleanup failed:', error);
        return c.json({ success: false, message: error.message || '对账清理失败' }, 500);
    }
});

app.get('/api/admin/webdav', storageSourceManageMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const webdav = config.webdav || {};
    return c.json([{
        ...webdav,
        password: '',
        hasPassword: !!webdav.password
    }]);
});

app.post('/api/admin/webdav', storageSourceManageMiddleware, async (c) => {
    let webdavConfig = await c.req.json().catch(() => ({}));
    if (Array.isArray(webdavConfig)) webdavConfig = webdavConfig[0] || {};
    if (typeof webdavConfig !== 'object' || webdavConfig === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    if (webdavConfig.endpoint && !/^https?:\/\//i.test(webdavConfig.endpoint)) {
        return c.json({ success: false, message: 'Endpoint 必须是 http(s) 地址' }, 400);
    }
    await c.get('configManager').save({ webdav: webdavConfig });
    return c.json({ success: true });
});

app.get('/api/admin/s3', storageSourceManageMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const s3 = config.s3 || {};
    return c.json({
        s3: {
            ...s3,
            secretAccessKey: '',
            hasSecretAccessKey: !!s3.secretAccessKey
        }
    });
});

app.post('/api/admin/s3', storageSourceManageMiddleware, async (c) => {
    const s3Config = await c.req.json().catch(() => ({}));
    if (typeof s3Config !== 'object' || s3Config === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    if (s3Config.endpoint && !/^https?:\/\//i.test(s3Config.endpoint)) {
        return c.json({ success: false, message: 'Endpoint 必须是 http(s) 地址' }, 400);
    }
    await c.get('configManager').save({ s3: s3Config });
    return c.json({ success: true });
});

app.get('/api/admin/telegram', storageSourceManageMiddleware, async (c) => {
    const config = await c.get('configManager').load();
    const telegram = config.telegram || {};
    return c.json({
        ...telegram,
        botToken: '',
        hasBotToken: !!telegram.botToken
    });
});

app.post('/api/admin/telegram', storageSourceManageMiddleware, async (c) => {
    const telegramConfig = await c.req.json().catch(() => ({}));
    if (typeof telegramConfig !== 'object' || telegramConfig === null) {
        return c.json({ success: false, message: '配置格式错误' }, 400);
    }
    await c.get('configManager').save({ telegram: telegramConfig });
    return c.json({ success: true });
});

app.post('/api/admin/maintenance', adminMiddleware, async (c) => {
    try {
        const result = await runMaintenance(c, { force: true });
        return c.json({ success: true, result });
    } catch (e) {
        return c.json({ success: false, message: e.message || '维护任务失败' }, 500);
    }
});

app.post('/api/admin/scan', adminMiddleware, async (c) => {
    const parsedBody = await c.req.json().catch(() => ({}));
    const body = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) ? parsedBody : {};
    const userId = parsePositiveInteger(body.userId);
    const config = c.get('config') || {};
    if (!userId) return c.json({ success: false, message: 'User ID is required' }, 400);
    if (!body.storageId && !body.storageType && !defaultStorageId(config)) {
        return c.json({ success: false, message: '未指定存储类型且系统未配置默认存储' }, 400);
    }

    const targetUser = await data.findUserById(c.get('db'), userId);
    if (!targetUser) return c.json({ success: false, message: '用户不存在' }, 404);

    const selected = resolveMaintenanceStorageSource(config, body);
    if (selected.error) return c.json({ success: false, message: selected.error.message }, selected.error.status);
    const source = selected.source;

    let storageToScan;
    try {
        storageToScan = getStorageById(source.id, config, c.env);
    } catch (e) {
        return c.json({ success: false, message: `存储初始化失败: ${e.message}` }, 400);
    }

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const log = async (msg) => { try { await writer.write(encoder.encode(msg + '\n')); } catch (e) {} };

    c.executionCtx.waitUntil((async () => {
        try {
            await data.scanStorageAndImport(c.get('db'), storageToScan, userId, source.type, log, {
                storageId: source.id,
                config
            });
        } catch (e) {
            console.error('Scan import failed:', e);
            await log('扫描失败，请查看服务端日志。');
        } finally {
            try { await writer.close(); } catch (e) {}
        }
    })());

    return new Response(readable, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
});

app.post('/api/admin/add-user', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : null;

    if (!/^[^\s/\\]{2,32}$/u.test(username)) {
        return c.json({ success: false, message: '用户名需为 2-32 个字符，且不能包含空格或斜杠' }, 400);
    }
    if (password === null) return c.json({ success: false, message: '密码参数无效' }, 400);
    if (await data.findUserByName(c.get('db'), username)) {
        return c.json({ success: false, message: '用户已存在' }, 400);
    }

    const db = c.get('db');
    const created = await data.createUser(db, username, await hashAccountPassword(password, 10));
    if (created && created.id) {
        await data.createFolder(db, '/', null, created.id);
        await data.ensureGlobalMountAliasesForUser(db, created.id);
    }
    return c.json({ success: true, id: created?.id });
});

app.post('/api/admin/change-password', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    const newPassword = typeof body.newPassword === 'string' ? body.newPassword : null;

    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);
    if (newPassword === null) return c.json({ success: false, message: '密码参数无效' }, 400);
    const target = await data.findUserById(c.get('db'), userId);
    if (!target) return c.json({ success: false, message: '用户不存在' }, 404);
    if (isDefaultAdminUser(target) && !isDefaultAdminUser(c.get('user'))) {
        return c.json({ success: false, message: '非默认管理员不能修改默认管理员密码' }, 403);
    }
    if (target.is_admin && !isValidAdminPassword(newPassword)) {
        return c.json({ success: false, message: '管理员密码至少需要 6 个字符' }, 400);
    }

    await data.changeUserPassword(c.get('db'), userId, await hashAccountPassword(newPassword, 10));
    await data.deleteAuthTokensForUser(c.get('db'), userId);
    return c.json({ success: true });
});

app.post('/api/admin/delete-user', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);
    if (userId === c.get('user').id) return c.json({ success: false, message: '不能删除当前登录账号' }, 400);

    try {
        const config = c.get('config');
        const storage = c.get('storage');
        const resolveStorage = (row) => resolveStorageForCleanup(row, config, c.env || {}, storage);
        const result = await data.deleteUserWithData(c.get('db'), storage, userId, resolveStorage);
        audit(c, 'user_delete', { userId: c.get('user').id, target: String(userId) });
        return c.json(result);
    } catch (e) {
        return c.json({ success: false, message: e.message || '删除失败' }, 400);
    }
});

// ---- 审计日志 ----
app.get('/api/admin/audit', adminMiddleware, async (c) => {
    const rawUserId = c.req.query('userId');
    const userId = rawUserId ? parseInt(rawUserId, 10) : null;
    const config = c.get('config') || {};
    if (config.auditLogEnabled !== true) {
        return c.json({ logs: [], disabled: true, message: '审计日志已在管理面板关闭' });
    }
    const logs = await listAuditLogs(c.get('db'), {
        userId: Number.isInteger(userId) ? userId : null,
        limit: parseInt(c.req.query('limit'), 10) || 100,
        before: c.req.query('before') ? Number(c.req.query('before')) : null
    });
    return c.json({ logs });
});

// ---- 用量统计 ----
app.get('/api/admin/metrics', adminMiddleware, async (c) => {
    const days = parseInt(c.req.query('days'), 10) || 30;
    const rawUserId = c.req.query('userId');
    const userId = rawUserId ? parseInt(rawUserId, 10) : null;
    if (!metricsEnabled(c)) {
        return c.json({ series: [], users: [], disabled: true, message: '用量统计已在管理面板关闭' });
    }

    const series = await getMetrics(c.get('db'), { userId: Number.isInteger(userId) ? userId : null, days });
    const users = await data.listAllUsersWithQuota(c.get('db'));
    return c.json({
        series,
        users: users.map(u => ({
            id: u.id,
            username: u.username,
            isAdmin: !!u.is_admin,
            usedBytes: u.used_storage_bytes,
            maxBytes: u.max_storage_bytes
        }))
    });
});

// ---- 邀请码 ----
app.get('/api/admin/invites', adminMiddleware, async (c) => {
    return c.json({ invites: await invites.listInvites(c.get('db')) });
});

app.post('/api/admin/invites', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
        const invite = await invites.createInvite(c.get('db'), {
            createdBy: c.get('user').id,
            maxUses: body.maxUses ?? 1,
            expiresInDays: body.expiresInDays ?? 7
        });
        audit(c, 'invite_create', { userId: c.get('user').id, target: invite.code, detail: `maxUses=${invite.maxUses}` });
        return c.json({ success: true, invite });
    } catch (e) {
        return c.json({ success: false, message: e.message || '创建邀请码失败' }, 400);
    }
});

app.delete('/api/admin/invites/:code', adminMiddleware, async (c) => {
    const removed = await invites.revokeInvite(c.get('db'), c.req.param('code'));
    if (!removed) return c.json({ success: false, message: '邀请码不存在' }, 404);
    audit(c, 'invite_revoke', { userId: c.get('user').id, target: c.req.param('code') });
    return c.json({ success: true });
});

// ---- 强制下线某个用户的全部会话 ----
app.post('/api/admin/revoke-sessions', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);
    if (!(await data.findUserById(c.get('db'), userId))) return c.json({ success: false, message: '用户不存在' }, 404);
    await data.deleteAuthTokensForUser(c.get('db'), userId);
    audit(c, 'admin_revoke_sessions', { userId: c.get('user').id, target: String(userId) });
    return c.json({ success: true });
});

app.post('/api/admin/set-quota', adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const userId = parseInt(body.userId, 10);
    if (!Number.isInteger(userId)) return c.json({ success: false, message: '无效的用户 ID' }, 400);

    try {
        const result = await data.setMaxStorageForUser(c.get('db'), userId, body.maxBytes);
        if (!result.success) return c.json({ success: false, message: '用户不存在' }, 404);
        return c.json({ success: true });
    } catch (e) {
        return c.json({ success: false, message: e.message }, 400);
    }
});

// =================================================================================
// 10. WebDAV 服务端：把网盘本身暴露为 WebDAV（Basic 认证）
// =================================================================================
// Hono 默认的 RegExpRouter 只认识标准 HTTP 方法，遇到 PROPFIND / MKCOL / MOVE / COPY 会直接抛错，
// 所以 WebDAV 用一个 TrieRouter 的独立实例处理，并在进入主应用之前分流。
const handleWebDav = createWebDavHandler({ rateLimit, clientIp });
const davApp = new Hono({ router: new TrieRouter() });
davApp.use('*', initMiddleware);
davApp.all('*', handleWebDav);

app.get('/*', async (c) => {
    if (c.env.ASSETS) return toMutableResponse(await c.env.ASSETS.fetch(c.req.raw));
    return c.text('Not Found', 404);
});

export default {
    fetch(request, env, ctx) {
        const { pathname } = new URL(request.url);
        if (pathname === '/dav' || pathname.startsWith('/dav/')) {
            return davApp.fetch(request, env, ctx);
        }
        return app.fetch(request, env, ctx);
    },
    async scheduled(event, env, ctx) {
        console.log('[Cron] 开始执行定时清理任务...');
        const db = new Database(env.DB);
        try {
            await ensureSchema({ env }, db);
        } catch (error) {
            console.error('[Cron] 数据库结构初始化失败，本次任务取消:', error);
            return;
        }
        const configManager = new ConfigManager(env.CONFIG_KV);
        const config = await configManager.load({ force: true });

        ctx.waitUntil((async () => {
            try {
                await data.cleanupExpiredTokens(db);
                console.log('[Cron] Token 清理完成');
            } catch (e) {
                console.error('[Cron] Token 清理失败:', e);
            }
        })());

        ctx.waitUntil((async () => {
            try {
                let storage = null;
                if (defaultStorageId(config) || config.storageMode) {
                     storage = initStorage(config, env);
                }

                if (storage) {
                    const retentionDays = Number(env.TRASH_RETENTION_DAYS) > 0 ? Number(env.TRASH_RETENTION_DAYS) : 30;
                    const maintenanceContext = {
                        env,
                        get(name) {
                            if (name === 'db') return db;
                            if (name === 'config') return config;
                            if (name === 'storage') return storage;
                            return null;
                        }
                    };
                    await purgeExpiredMountedWebDAVTrash(maintenanceContext,
                        Date.now() - retentionDays * 24 * 60 * 60 * 1000);
                    const resolveStorage = (row) => resolveStorageForFile(row, config, env, storage);
                    await data.cleanupTrash(db, storage, retentionDays, resolveStorage);
                    console.log('[Cron] 回收站清理完成');
                }
            } catch (e) {
                console.error('[Cron] 回收站清理/存储初始化失败:', e);
            }
        })());

        ctx.waitUntil((async () => {
            try {
                await cleanupAuditLogs(db, 90);
                await cleanupMetrics(db, 180);
                console.log('[Cron] 审计日志与用量统计清理完成');
            } catch (e) {
                console.error('[Cron] 审计/统计清理失败:', e);
            }
        })());

        ctx.waitUntil(maybeRunAutomaticBackup({ db, env, forceCheck: true }).catch(error => {
            console.error('[Backup] Cron 自动备份失败:', error);
        }));

        ctx.waitUntil((async () => {
            let storage = null;
            try {
                if (defaultStorageId(config) || config.storageMode) storage = initStorage(config, env);
            } catch (error) {
                console.warn('[Cron] 默认 WebDAV 存储初始化失败，具名存储仍可单独恢复:', error.message);
            }
            const maintenanceContext = {
                env,
                get(name) {
                    if (name === 'db') return db;
                    if (name === 'config') return config;
                    if (name === 'storage') return storage;
                    return null;
                }
            };
            try {
                await recoverPendingFileSaveOperations(maintenanceContext, db);
                const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
                await db.run(
                    `DELETE FROM file_save_operations
                     WHERE state IN ('committed', 'rolled_back', 'resolved_uncertain') AND updated_at < ?`,
                    [cutoff]
                );
            } catch (error) {
                console.error('[Cron] 文件保存事务恢复/日志清理失败:', error);
            }
        })());
    }
};
