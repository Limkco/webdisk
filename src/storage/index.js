import { S3Storage } from './s3.js';
import { WebDAVStorage } from './webdav.js';
import { TelegramStorage } from './telegram.js';
import { R2Storage } from './r2.js';

export const STORAGE_MODES = ['s3', 'webdav', 'telegram', 'r2'];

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
    return `${mode}:${JSON.stringify(section || {})}:r2=${r2BindingId(env)}`;
}

/**
 * 按模式创建存储实例（带进程内缓存）
 * @param {string} mode - 's3' | 'webdav' | 'telegram' | 'r2'
 * @param {Object} config - 全局配置对象 (包含 s3, webdav, telegram, storageMode)
 * @param {Object} env - Cloudflare Worker 环境变量（R2 绑定、Telegram 兜底凭据）
 */
export function getStorage(mode, config, env = {}) {
    if (!STORAGE_MODES.includes(mode)) {
        throw new Error(`未配置有效的存储模式 (当前: ${mode || '无'})。请进入管理后台配置 S3、WebDAV、R2 或 Telegram 存储后端。`);
    }

    let section = config[mode] || {};
    // Telegram：只有配置里真正包含 botToken + chatId 时才使用配置；
    // 否则回退到环境变量（旧实现因 config.telegram 默认为 {} 而导致环境变量永远失效）
    if (mode === 'telegram') {
        const configured = config.telegram || {};
        section = (configured.botToken && configured.chatId)
            ? configured
            : { botToken: env.TG_BOT_TOKEN, chatId: env.TG_CHAT_ID };
        if (!section.botToken || !section.chatId) {
            throw new Error('Telegram 存储模式已启用，但未找到 Bot Token 或 Chat ID（请检查环境变量 TG_BOT_TOKEN 和 TG_CHAT_ID）。');
        }
    }

    const key = cacheKey(mode, section, env);
    if (instanceCache.has(key)) return instanceCache.get(key);

    let instance;
    switch (mode) {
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
 * 存储后端工厂函数（按当前配置的 storageMode）
 */
export function initStorage(config, env = {}) {
    return getStorage(config.storageMode, config, env);
}

/**
 * 为某个文件挑选存储后端。
 * files.storage_type 记录了对象实际所在的模式；切换后端后旧文件仍按原后端读取。
 * 旧数据里的 'imported' / 空值视为“当前后端”。
 */
export function resolveStorageForFile(file, config, env = {}, fallback = null) {
    const mode = file && file.storage_type;
    if (!mode || mode === 'imported' || mode === config.storageMode) {
        return fallback || (config.storageMode ? getStorage(config.storageMode, config, env) : null);
    }
    try {
        return getStorage(mode, config, env);
    } catch (e) {
        console.warn(`无法为文件 ${file.message_id || ''} 初始化 ${mode} 存储后端，回退到当前后端:`, e.message);
        return fallback || (config.storageMode ? getStorage(config.storageMode, config, env) : null);
    }
}

export function clearStorageCache() {
    instanceCache.clear();
}
