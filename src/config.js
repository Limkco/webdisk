// 配置管理：带短 TTL 的 isolate 内缓存 + “空值不覆盖密钥”的合并策略。
//
// 说明：
// - 之前的实现会把配置永久缓存在 isolate 内存中，导致多 isolate 部署时
//   管理员修改配置后部分请求长期使用旧配置。这里改为 15 秒 TTL，并支持主动失效。
// - 管理台保存时密码/密钥输入框通常为空，空字符串不应覆盖已保存的密钥。

const CONFIG_CACHE_TTL = 15 * 1000;
const SECRET_FIELDS = new Set(['password', 'secretAccessKey', 'botToken']);
export const BACKUP_CONFIG_REVISION_KEY = 'system_backup_config_revision';
export const BACKUP_CONFIG_CHANGED_AT_KEY = 'system_backup_config_changed_at';

export async function incrementBackupConfigRevision(kv) {
    if (!kv) return;
    try {
        const current = Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0;
        await kv.put(BACKUP_CONFIG_REVISION_KEY, String(current + 1));
        await kv.put(BACKUP_CONFIG_CHANGED_AT_KEY, String(Date.now()));
    } catch (e) {
        // A missed revision only delays change-triggered backup until the next daily run.
        console.warn('[Backup] 无法更新配置修订号:', e.message);
    }
}

const DEFAULT_CONFIG = () => ({
    storageMode: '',
    // 多存储源：[{ id, type, name, config: {...}, enabled }]
    storages: [],
    defaultStorageId: '',
    s3: {},
    webdav: {},
    telegram: {},
    // 记录类功能开关，默认全部关闭（不记录、不写库）。
    // 关闭时会顺手清掉该功能的历史数据，避免库里留着一堆“已经不需要”的行。
    // 说明：审计日志与操作记录写的是同一张 audit_logs 表——任一方开启就会写入，
    //       两个视图各自受自己的开关控制；只有两个都关闭时才停止写入并清空历史。
    auditLogEnabled: false,      // 管理员「审计日志」（全站事件）
    operationLogEnabled: false,  // 用户「操作记录」（自己的操作）
    metricsEnabled: false        // 用量统计（metrics_daily）
});

// 允许通过管理面板切换的记录类开关
export const RECORDING_FLAGS = ['auditLogEnabled', 'operationLogEnabled', 'metricsEnabled'];

let globalConfigCache = null;
let globalConfigExpiresAt = 0;
let inflightLoad = null;
let configLoadEpoch = 0;

export function invalidateConfigCache() {
    configLoadEpoch++;
    inflightLoad = null;
    globalConfigCache = null;
    globalConfigExpiresAt = 0;
}

function normalizeCacheEntry(raw) {
    const config = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    return {
        ...DEFAULT_CONFIG(),
        ...config,
        s3: { ...(config.s3 || {}) },
        webdav: { ...(config.webdav || {}) },
        telegram: { ...(config.telegram || {}) }
    };
}

export default class ConfigManager {
    constructor(kv) {
        this.kv = kv;
    }

    async load(options = {}) {
        const { force = false } = options;
        if (!force && globalConfigCache && Date.now() < globalConfigExpiresAt) {
            return globalConfigCache;
        }
        if (!force && inflightLoad) return inflightLoad;
        if (force) inflightLoad = null;

        const epoch = ++configLoadEpoch;
        const loadPromise = (async () => {
            try {
                const stored = await this.kv.get('config', { type: 'json' });
                const loaded = normalizeCacheEntry(stored);
                if (epoch === configLoadEpoch) {
                    globalConfigCache = loaded;
                    globalConfigExpiresAt = Date.now() + CONFIG_CACHE_TTL;
                }
                return loaded;
            } catch (e) {
                console.error('Config Load Error:', e);
                // 读取失败时不要永久缓存空对象：回退到默认值但只缓存很短时间
                const fallback = globalConfigCache || DEFAULT_CONFIG();
                if (epoch === configLoadEpoch) {
                    globalConfigCache = fallback;
                    globalConfigExpiresAt = Date.now() + 3000;
                }
                return fallback;
            }
        })();

        if (force) return loadPromise;
        inflightLoad = loadPromise;
        try {
            return await loadPromise;
        } finally {
            if (inflightLoad === loadPromise) inflightLoad = null;
        }
    }

    // 只把传入的键写入 KV，不把 isolate 内存缓存里的旧值一起回写。
    // 供管理面板的开关类设置使用：多 isolate 部署时，缓存可能落后于 KV，
    // 用 save() 会把旧配置整体覆盖回去。
    async patch(fields) {
        // Never replace the entire KV value with a partial patch when the read fails.
        // A transient KV outage during get() must fail the operation, not erase credentials
        // and storage-source configuration when put() happens to recover immediately after.
        const stored = await this.kv.get('config', { type: 'json' });
        if (stored !== null && stored !== undefined &&
            (typeof stored !== 'object' || Array.isArray(stored))) {
            throw new Error('Stored config has an invalid shape; refusing to overwrite it');
        }
        const updated = { ...(stored || {}), ...fields };
        await this.kv.put('config', JSON.stringify(updated));
        await incrementBackupConfigRevision(this.kv);

        configLoadEpoch++;
        globalConfigCache = normalizeCacheEntry(updated);
        globalConfigExpiresAt = Date.now() + CONFIG_CACHE_TTL;
        return updated;
    }

    async save(newConfig) {
        const current = await this.load();
        const updated = {
            ...current,
            ...newConfig,
            // 未知字段直接合并；子对象逐字段处理
        };

        for (const section of ['s3', 'webdav', 'telegram']) {
            const incoming = newConfig[section];
            if (incoming === undefined || incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
                // The top-level spread above may have replaced the existing section with null,
                // undefined, or an invalid shape; invalid section updates must leave it intact.
                updated[section] = { ...(current[section] || {}) };
                continue;
            }

            const base = { ...(current[section] || {}) };
            for (const [key, value] of Object.entries(incoming)) {
                if (value === undefined) continue;
                // 密码/密钥留空表示“保持原值”
                if (SECRET_FIELDS.has(key) && value === '') continue;
                base[key] = value;
            }
            updated[section] = base;
        }

        await this.kv.put('config', JSON.stringify(updated));
        await incrementBackupConfigRevision(this.kv);

        configLoadEpoch++;
        globalConfigCache = normalizeCacheEntry(updated);
        globalConfigExpiresAt = Date.now() + CONFIG_CACHE_TTL;
        return true;
    }
}
