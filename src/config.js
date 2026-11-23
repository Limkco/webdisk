// 配置管理：带短 TTL 的 isolate 内缓存 + “空值不覆盖密钥”的合并策略。
//
// 说明：
// - 之前的实现会把配置永久缓存在 isolate 内存中，导致多 isolate 部署时
//   管理员修改配置后部分请求长期使用旧配置。这里改为 15 秒 TTL，并支持主动失效。
// - 管理台保存时密码/密钥输入框通常为空，空字符串不应覆盖已保存的密钥。

const CONFIG_CACHE_TTL = 15 * 1000;
const SECRET_FIELDS = new Set(['password', 'secretAccessKey', 'botToken']);

const DEFAULT_CONFIG = () => ({
    storageMode: '',
    s3: {},
    webdav: {},
    telegram: {}
});

let globalConfigCache = null;
let globalConfigExpiresAt = 0;
let inflightLoad = null;

export function invalidateConfigCache() {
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
        if (inflightLoad) return inflightLoad;

        inflightLoad = (async () => {
            try {
                const stored = await this.kv.get('config', { type: 'json' });
                globalConfigCache = normalizeCacheEntry(stored);
                globalConfigExpiresAt = Date.now() + CONFIG_CACHE_TTL;
            } catch (e) {
                console.error('Config Load Error:', e);
                // 读取失败时不要永久缓存空对象：回退到默认值但只缓存很短时间
                globalConfigCache = globalConfigCache || DEFAULT_CONFIG();
                globalConfigExpiresAt = Date.now() + 3000;
            } finally {
                inflightLoad = null;
            }
            return globalConfigCache;
        })();

        return inflightLoad;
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
            if (incoming === undefined || incoming === null || typeof incoming !== 'object') continue;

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

        globalConfigCache = normalizeCacheEntry(updated);
        globalConfigExpiresAt = Date.now() + CONFIG_CACHE_TTL;
        return true;
    }
}
