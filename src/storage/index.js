import { S3Storage } from './s3.js';
import { WebDAVStorage } from './webdav.js';
import { TelegramStorage } from './telegram.js';
import { R2Storage } from './r2.js';

export const STORAGE_MODES = ['s3', 'webdav', 'telegram', 'r2', 'local'];

// Node.js 自托管入口会注册本地文件系统适配器。这个工厂保持可选，
// 避免 Worker/Pages 模块图加载任何 node: 内建模块。
const nodeStorageFactories = new Map();

export function registerNodeStorageFactory(type, factory) {
    if (type !== 'local' || typeof factory !== 'function') {
        throw new TypeError(`不支持注册此存储适配器：${type}`);
    }
    nodeStorageFactories.set(type, factory);
}

// 同一份配置只创建一个实例：WebDAV 适配器内部缓存了“已确认存在的目录”，
// 复用实例可以避免批量上传时反复 PROPFIND。
const instanceCache = new Map();
const MAX_CACHED_INSTANCES = 24;

// R2 实例直接持有存储桶绑定，缓存键必须能区分不同的绑定对象
const bindingIds = new WeakMap();
let nextBindingId = 1;

function r2BindingId(env) {
    const binding = env && env.R2;
    if (!binding || typeof binding !== 'object') return 'none';
    if (!bindingIds.has(binding)) bindingIds.set(binding, nextBindingId++);
    return bindingIds.get(binding);
}

function cacheKey(mode, section, env) {
    const localRoot = mode === 'local' ? String(env?.NODE_STORAGE_ROOT || '') : '';
    return `${mode}:${JSON.stringify(section || {})}:r2=${r2BindingId(env)}:local=${localRoot}`;
}

// ============================================================================
// 多存储源
// ----------------------------------------------------------------------------
// config.storages: [{ id, type, name, config: {...}, enabled }]
//   - id   : 稳定标识，写进 files.storage_id / folders.storage_id
//   - type : 's3' | 'webdav' | 'telegram' | 'r2' | 'local'
//   - name : 面板上显示的名字
// 旧部署没有 storages 时，会把 storageMode + s3/webdav/telegram 自动当成唯一一个源，
// 因此老数据（storage_type 记为模式名）依然可以按模式解析。
// ============================================================================

export const STORAGE_TYPES = STORAGE_MODES;

/** 列出所有已配置的源（含旧配置合成的默认源） */
export function listStorages(config = {}) {
    const list = Array.isArray(config.storages) ? config.storages.filter(s => s && s.id && STORAGE_TYPES.includes(s.type)) : [];
    if (list.length > 0) return list;
    // 兼容旧配置：单一 storageMode
    if (config.storageMode && STORAGE_TYPES.includes(config.storageMode)) {
        return [{
            id: config.storageMode,
            type: config.storageMode,
            name: DEFAULT_STORAGE_NAMES[config.storageMode] || config.storageMode,
            config: config[config.storageMode] || {},
            enabled: true,
            legacy: true
        }];
    }
    return [];
}

export const DEFAULT_STORAGE_NAMES = {
    s3: 'S3 兼容存储',
    webdav: 'WebDAV',
    telegram: 'Telegram Bot',
    r2: 'Cloudflare R2',
    local: '本地文件系统'
};

/** 默认源：优先使用仍启用的 config.defaultStorageId，否则取第一个启用的源。 */
export function defaultStorageId(config = {}) {
    const list = listStorages(config);
    const configuredDefault = list.find(s => s.id === config.defaultStorageId && s.enabled !== false);
    if (configuredDefault) return configuredDefault.id;
    const enabled = list.find(s => s.enabled !== false);
    return enabled ? enabled.id : null;
}

export function findStorage(config = {}, id) {
    return listStorages(config).find(s => s.id === id) || null;
}

/**
 * 按「源 id」创建实例（带进程内缓存）
 */
function telegramConfig(config = {}, env = {}) {
    const configured = config || {};
    const section = configured.botToken && configured.chatId
        ? configured
        : { botToken: env.TG_BOT_TOKEN, chatId: env.TG_CHAT_ID };
    if (!section.botToken || !section.chatId) {
        throw new Error('Telegram 存储模式已启用，但未找到 Bot Token 或 Chat ID（请检查环境变量 TG_BOT_TOKEN 和 TG_CHAT_ID）。');
    }
    return section;
}

export function getStorageById(id, config = {}, env = {}) {
    const source = findStorage(config, id);
    if (!source) {
        throw new Error(`存储源不存在或已被删除（${id || '未指定'}）。请在管理面板检查存储源配置。`);
    }
    if (source.enabled === false) {
        throw new Error(`存储源「${source.name || source.id}」已停用。`);
    }
    const section = source.type === 'telegram'
        ? telegramConfig(source.config, env)
        : source.config || {};
    return buildInstance(source.type, section, env, source.id);
}

/**
 * 按模式创建存储实例（带进程内缓存）
 * @param {string} mode - 's3' | 'webdav' | 'telegram' | 'r2' | 'local'
 * @param {Object} config - 全局配置对象 (包含 s3, webdav, telegram, storageMode)
 * @param {Object} env - Cloudflare Worker 环境变量（R2 绑定、Telegram 兜底凭据）
 */
export function getStorage(mode, config, env = {}) {
    if (!STORAGE_MODES.includes(mode)) {
        throw new Error(`未配置有效的存储模式 (当前: ${mode || '无'})。请进入管理后台配置 S3、WebDAV、R2 或 Telegram 存储后端。`);
    }

    const section = mode === 'telegram'
        ? telegramConfig(config.telegram, env)
        : config[mode] || {};

    return buildInstance(mode, section, env, mode);
}

/**
 * 实际的实例构建 + 缓存。cacheId 区分「不同源但同类型」的情况。
 */
function buildInstance(mode, section, env, cacheId) {
    const key = cacheKey(cacheId, section, env);
    if (instanceCache.has(key)) return instanceCache.get(key);

    let instance;
    switch (mode) {
        case 'local': {
            const factory = nodeStorageFactories.get('local');
            if (!factory) {
                throw new Error('本地文件系统存储仅支持普通 Node.js 自托管部署；Cloudflare Workers/Pages 无法访问主机磁盘。');
            }
            instance = factory(section, env, cacheId);
            break;
        }
        case 's3':
            if (!section.endpoint || !section.bucketName) {
                throw new Error('S3 存储模式已启用，但配置不完整（endpoint / bucketName 必填）。');
            }
            instance = new S3Storage(section);
            break;
        case 'webdav':
            if (!section.endpoint) {
                throw new Error('WebDAV 存储模式已启用，但未填写 Endpoint。');
            }
            instance = new WebDAVStorage(section);
            break;
        case 'telegram':
            instance = new TelegramStorage(section);
            break;
        case 'r2':
            if (!env.R2) {
                throw new Error('R2 存储模式已启用，但未绑定 R2 存储桶（绑定变量名必须为 R2）。');
            }
            instance = new R2Storage(env.R2);
            break;
    }

    if (instanceCache.size >= MAX_CACHED_INSTANCES) {
        instanceCache.delete(instanceCache.keys().next().value);
    }
    instanceCache.set(key, instance);
    return instance;
}

/**
 * 默认存储后端：多源配置取 defaultStorageId，旧配置取 storageMode
 */
export function initStorage(config, env = {}) {
    const id = defaultStorageId(config);
    if (!id) {
        // 保持旧错误文案，方便老部署排查
        return getStorage(config.storageMode, config, env);
    }
    return getStorageById(id, config, env);
}

/**
 * 为某个文件挑选存储后端。
 * 新增 files.storage_id（多源时精确到源）；老数据回落到 storage_type（模式名）。
 * 旧数据里的 'imported' / 空值视为「默认源」。
 */
export function resolveStorageForFile(file, config, env = {}, fallback = null) {
    const fallbackOr = () => {
        if (fallback) return fallback;
        const id = defaultStorageId(config);
        return id ? getStorageById(id, config, env) : null;
    };

    const sourceId = file && file.storage_id;
    if (sourceId) {
        const source = findStorage(config, sourceId);
        if (!source) {
            // An explicit source ID is authoritative. Falling back to another bucket of the same
            // type can return or overwrite an unrelated object when a source was removed/misconfigured.
            throw new Error(`文件引用的存储源不存在或已被删除（${sourceId}）。`);
        }
        if (source.enabled === false) {
            throw new Error(`存储源「${source.name || source.id}」已停用。`);
        }
        return getStorageById(sourceId, config, env);
    }

    const mode = file && file.storage_type;
    if (!mode || mode === 'imported') return fallbackOr();

    // 老数据只有模式名：优先找同模式的源（可能有多个，取默认或第一个）
    const sameType = listStorages(config).filter(s => s.type === mode);
    if (sameType.length > 0) {
        const preferred = sameType.find(s => s.id === defaultStorageId(config)) || sameType[0];
        try {
            return getStorageById(preferred.id, config, env);
        } catch (e) {
            console.warn(`无法初始化 ${mode} 存储源，回退到默认源:`, e.message);
            return fallbackOr();
        }
    }

    try {
        return getStorage(mode, config, env);
    } catch (e) {
        console.warn(`无法为文件 ${file.message_id || ''} 初始化 ${mode} 存储后端，回退到默认源:`, e.message);
        return fallbackOr();
    }
}

/**
 * 某个目录对应的存储源 id：目录上有 storage_id 就用自己的，
 * 否则沿父链往上找（子目录继承父目录的源），都没有则用默认源。
 */
export function resolveStorageIdForFolder(folder, config = {}) {
    let node = folder;
    const visited = new Set();
    while (node) {
        const key = node.id == null ? node : `id:${node.id}`;
        if (visited.has(key)) break;
        visited.add(key);
        if (node.storage_id) return node.storage_id;
        node = node.parent || null;
    }
    return defaultStorageId(config);
}

/**
 * 查一个目录实际所属的源 id（沿父链继承；挂载点取它挂的源）。
 * 用在“禁止跨源移动”这类判定上：必须看真实归属，而不是只看这一行。
 */
export async function lookupFolderStorageId(db, folderId, config = {}) {
    let current = folderId;
    const visited = new Set();
    while (current != null) {
        const key = String(current);
        if (visited.has(key)) break;
        visited.add(key);
        const row = await db.get('SELECT id, parent_id, storage_id, mount_source_id FROM folders WHERE id = ?', [current]);
        if (!row) break;
        if (row.mount_source_id) return row.mount_source_id;
        if (row.storage_id) return row.storage_id;
        current = row.parent_id;
    }
    return defaultStorageId(config);
}

export function clearStorageCache() {
    instanceCache.clear();
}
