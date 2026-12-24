import ConfigManager, {
    BACKUP_CONFIG_CHANGED_AT_KEY, BACKUP_CONFIG_REVISION_KEY, incrementBackupConfigRevision
} from './config.js';
import { findStorage, getStorageById, listStorages } from './storage/index.js';
import { normalizeMountPath, toSafeStorageKey } from './storage/keys.js';
import { isReservedWebDAVPath } from './webdav-mount-paths.js';
import {
    createBackupPayload, decryptBackup, encryptBackup, getBackupDataRevision, getBackupDataState
} from './backup.js';
import { deleteBackupObject, downloadBackupObject, uploadBackupObject } from './backup-storage.js';

const SETTINGS_KEY = 'system_backup_settings_v1';
const STATE_KEY = 'system_backup_state_v1';
const CATALOG_KEY = 'system_backup_catalog_v1';
const PASSPHRASE_KEY = 'system_backup_passphrase_v1';
export const BACKUP_WEBDAV_SOURCE_ID = 'backup-only-webdav';
const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    storageId: '',
    path: 'webdisk-backups',
    frequencyHours: 24,
    retentionCount: 7,
    backupOnChange: true,
    changeDebounceMinutes: 15
});
const ALLOWED_TYPES = new Set(['s3', 'webdav', 'telegram', 'local']);
const MAX_TELEGRAM_ARCHIVE_BYTES = 19 * 1024 * 1024;

function backupWebDAVEndpointForDashboard(value) {
    if (typeof value !== 'string') return '';
    try {
        const endpoint = new URL(value);
        endpoint.username = '';
        endpoint.password = '';
        return endpoint.toString();
    } catch (error) {
        return '';
    }
}

function isAllowedBackupType(type, env = {}) {
    return ALLOWED_TYPES.has(type) && (type !== 'local' || env.NODE_SELF_HOSTED === true);
}

function backupTypeError(type) {
    return type === 'local'
        ? '本地文件系统备份仅支持普通 Node.js 自托管部署'
        : '备份目标仅支持 S3、WebDAV 或 Telegram';
}
const BACKUP_LOCK_TTL = 10 * 60 * 1000;
const FAILED_RETRY_DELAY = 10 * 60 * 1000;
let lastAutomaticCheckAt = 0;

export async function getBackupEncryptionKey(kv, env) {
    const savedPassphrase = kv ? await kv.get(PASSPHRASE_KEY) : null;
    if (typeof savedPassphrase === 'string' && savedPassphrase.length > 0) return savedPassphrase;
    if (typeof env?.BACKUP_ENCRYPTION_KEY === 'string' && env.BACKUP_ENCRYPTION_KEY.length > 0) {
        return env.BACKUP_ENCRYPTION_KEY;
    }
    throw new Error('请先在「系统备份与恢复」设置并保存统一备份口令');
}

export async function isBackupEncryptionKeyConfigured(kv, env) {
    try {
        await getBackupEncryptionKey(kv, env);
        return true;
    } catch (error) {
        return false;
    }
}

export async function saveBackupEncryptionKey(kv, passphrase) {
    if (typeof passphrase !== 'string') throw new Error('统一备份口令格式无效');
    if (passphrase.length === 0) return false;
    await kv.put(PASSPHRASE_KEY, passphrase);
    return true;
}

export function getBackupStorageConfig(config = {}) {
    const storages = [...listStorages(config)];
    const dedicatedWebDAV = config?.backupWebDAV;
    if (dedicatedWebDAV?.id === BACKUP_WEBDAV_SOURCE_ID
        && dedicatedWebDAV.type === 'webdav'
        && !storages.some(source => source.id === dedicatedWebDAV.id)) {
        storages.push(dedicatedWebDAV);
    }
    return { ...config, storages };
}

export function normalizeBackupSettings(raw = {}) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const path = normalizeMountPath(typeof source.path === 'string' ? source.path : DEFAULT_SETTINGS.path);
    return {
        ...DEFAULT_SETTINGS,
        enabled: source.enabled === true,
        storageId: typeof source.storageId === 'string' ? source.storageId.trim() : '',
        path: path && path !== '/' ? toSafeStorageKey(path) : DEFAULT_SETTINGS.path,
        frequencyHours: integerWithin(source.frequencyHours, 1, 8760, DEFAULT_SETTINGS.frequencyHours),
        retentionCount: integerWithin(source.retentionCount, 1, 100, DEFAULT_SETTINGS.retentionCount),
        backupOnChange: source.backupOnChange !== false,
        changeDebounceMinutes: integerWithin(source.changeDebounceMinutes, 1, 1440, DEFAULT_SETTINGS.changeDebounceMinutes)
    };
}

export function validateBackupSettingsInput(raw, config, env = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('备份设置格式无效');
    const settings = normalizeBackupSettings(raw);
    const normalizedPath = normalizeMountPath(typeof raw.path === 'string' ? raw.path : '');
    if (!normalizedPath || normalizedPath === '/') throw new Error('请填写有效的备份目标目录');
    if (settings.enabled && !settings.storageId) throw new Error('启用自动备份前，请选择一个存储源');
    if (settings.storageId) {
        const source = findStorage(getBackupStorageConfig(config), settings.storageId);
        if (!source) throw new Error('所选备份存储源不存在');
        if (!isAllowedBackupType(source.type, env)) throw new Error(backupTypeError(source.type));
        if (source.enabled === false) throw new Error('所选备份存储源已停用');
        if (source.type === 'webdav' && isReservedWebDAVPath(settings.path)) {
            throw new Error('备份目录不能使用 WebDAV 系统保留路径');
        }
    }
    return settings;
}

export async function loadBackupSettings(kv) {
    const raw = await kv.get(SETTINGS_KEY, { type: 'json' });
    return normalizeBackupSettings(raw);
}

export async function saveBackupSettings(kv, settings) {
    const normalized = normalizeBackupSettings(settings);
    await kv.put(SETTINGS_KEY, JSON.stringify(normalized));
    await incrementBackupConfigRevision(kv);
    return normalized;
}

export async function getBackupDashboard({ kv, config, env }) {
    const [settings, state, catalog, encryptionConfigured] = await Promise.all([
        loadBackupSettings(kv),
        readJson(kv, STATE_KEY, {}),
        readJson(kv, CATALOG_KEY, []),
        isBackupEncryptionKeyConfigured(kv, env)
    ]);
    const backupStorageConfig = getBackupStorageConfig(config);
    const storages = (Array.isArray(backupStorageConfig.storages) ? backupStorageConfig.storages : [])
        .filter(source => source && isAllowedBackupType(source.type, env))
        .map(source => ({
            id: source.id,
            type: source.type,
            name: source.name || source.id,
            enabled: source.enabled !== false,
            backupOnly: source.backupOnly === true
        }));
    if (!storages.length && config?.storageMode && isAllowedBackupType(config.storageMode, env)) {
        storages.push({ id: config.storageMode, type: config.storageMode, name: config.storageMode, enabled: true });
    }
    const configuredWebDAV = config?.backupWebDAV?.id === BACKUP_WEBDAV_SOURCE_ID
        ? config.backupWebDAV
        : null;

    return {
        settings,
        backupWebDAV: configuredWebDAV ? {
            id: BACKUP_WEBDAV_SOURCE_ID,
            name: typeof configuredWebDAV.name === 'string' && configuredWebDAV.name ? configuredWebDAV.name : '专用 WebDAV 备份',
            endpoint: backupWebDAVEndpointForDashboard(configuredWebDAV.config?.endpoint),
            hasUsername: typeof configuredWebDAV.config?.username === 'string' && configuredWebDAV.config.username.length > 0,
            hasPassword: typeof configuredWebDAV.config?.password === 'string' && configuredWebDAV.config.password.length > 0
        } : null,
        encryptionConfigured,
        scheduleNote: 'Cloudflare Pages 采用请求驱动：到期后需等下一次站点请求才执行；站点无人访问期间不会运行。',
        state: {
            lastBackupAt: Number(state.lastBackupAt) || null,
            lastReason: typeof state.lastReason === 'string' ? state.lastReason : null,
            lastError: state.lastError ? '上次备份失败，请查看 Worker 日志。' : null,
            lastAttemptAt: Number(state.lastAttemptAt) || null
        },
        storages,
        backups: (Array.isArray(catalog) ? catalog : []).slice().sort((a, b) => Number(b.createdAt) - Number(a.createdAt)).map(item => ({
            id: item.id,
            createdAt: Number(item.createdAt) || null,
            size: Number(item.size) || 0,
            reason: item.reason || 'manual',
            storageId: item.storageId,
            storageType: item.storageType,
            path: item.path,
            fileName: item.fileName
        }))
    };
}

export async function createOnlineBackup(options) {
    if (!options?.db) throw new Error('数据库不可用');
    return withBackupLock(options.db, () => createOnlineBackupUnlocked(options));
}

async function createOnlineBackupUnlocked({ db, env, reason = 'manual' }) {
    const kv = env?.CONFIG_KV;
    if (!kv) throw new Error('配置 KV 不可用');
    const configRevision = Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0;
    const encryptionKey = await getBackupEncryptionKey(kv, env);
    const liveConfig = await new ConfigManager(kv).load({ force: true });
    const storageConfig = getBackupStorageConfig(liveConfig);
    const settings = validateBackupSettingsInput(await loadBackupSettings(kv), storageConfig, env);
    if (!settings.storageId) throw new Error('请先选择在线备份目标存储源');
    const source = findStorage(storageConfig, settings.storageId);
    if (!source || !isAllowedBackupType(source.type, env) || source.enabled === false) {
        throw new Error('在线备份目标不存在、已停用或类型不受支持');
    }
    const storage = getStorageById(source.id, storageConfig, env);
    const now = Date.now();
    const backupConfig = prepareBackupConfig(liveConfig, env);
    const payload = await createBackupPayload(db, {
        config: backupConfig,
        settings,
        configRevision,
        createdAt: now
    });
    if ((Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0) !== configRevision) {
        throw new Error('系统配置在生成备份时发生了变化，请稍后重试');
    }
    const archive = await encryptBackup(payload, encryptionKey);
    if ((Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0) !== configRevision) {
        throw new Error('系统配置在生成备份时发生了变化，请稍后重试');
    }
    const archiveBytes = new TextEncoder().encode(archive);
    if (source.type === 'telegram' && archiveBytes.byteLength > MAX_TELEGRAM_ARCHIVE_BYTES) {
        throw new Error('此备份超过 Telegram 可恢复下载的 19 MB 上限，请改用 S3 或 WebDAV');
    }
    const previousCatalog = await readBackupCatalog(kv);

    const fileName = `webdisk-backup-${new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomUUID().slice(0, 8)}.wdbak`;
    const uploadResult = await uploadBackupObject(storage, source.type, settings.path, fileName, new Blob([archiveBytes]));
    const entry = {
        id: crypto.randomUUID(),
        createdAt: now,
        size: archiveBytes.byteLength,
        reason,
        storageId: source.id,
        storageType: source.type,
        path: settings.path,
        fileName,
        key: uploadResult.key,
        fileId: uploadResult.fileId,
        telegramMessageId: uploadResult.telegramMessageId
    };

    const catalog = [entry, ...previousCatalog];
    const prunePlan = planCatalogPrune({ catalog, limit: settings.retentionCount, config: storageConfig });
    await kv.put(CATALOG_KEY, JSON.stringify(prunePlan.catalog));
    const failedDeletes = [];
    for (const oldEntry of prunePlan.remove) {
        try {
            const oldSource = findStorage(storageConfig, oldEntry.storageId);
            if (!oldSource || oldSource.type !== oldEntry.storageType) {
                throw new Error('旧备份存储源不存在或类型已改变');
            }
            await deleteBackupObject(getStorageById(oldSource.id, storageConfig, env), oldSource.type, oldEntry);
        } catch (error) {
            console.warn('[Backup] 清理旧备份失败:', error.message);
            failedDeletes.push(oldEntry);
        }
    }
    if (failedDeletes.length) {
        try {
            const restoredCatalog = [...prunePlan.catalog, ...failedDeletes]
                .sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
            await kv.put(CATALOG_KEY, JSON.stringify(restoredCatalog));
        } catch (error) {
            console.error('[Backup] 无法恢复清理失败的备份目录项:', error);
        }
    }
    await writeBackupState(kv, {
        lastBackupAt: now,
        lastDataRevision: payload.dataRevision,
        lastConfigRevision: payload.configRevision,
        lastReason: reason,
        lastAttemptAt: now,
        lastError: null
    });
    return { id: entry.id, createdAt: now, size: entry.size, fileName, reason };
}

export async function maybeRunAutomaticBackup({ db, env, forceCheck = false }) {
    const now = Date.now();
    if (!forceCheck && now - lastAutomaticCheckAt < 60_000) return { skipped: true, reason: 'isolate-throttle' };
    lastAutomaticCheckAt = now;

    const kv = env?.CONFIG_KV;
    if (!kv || !db) return { skipped: true, reason: 'bindings' };
    const settings = await loadBackupSettings(kv);
    if (!settings.enabled || !settings.storageId) return { skipped: true, reason: 'disabled' };

    const state = await readJson(kv, STATE_KEY, {});
    const dataState = await getBackupDataState(db);
    const configRevision = Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0;
    const configChangedAt = Number(await kv.get(BACKUP_CONFIG_CHANGED_AT_KEY)) || 0;
    const lastBackupAt = Number(state.lastBackupAt) || 0;
    const lastAttemptAt = Number(state.lastAttemptAt) || 0;
    if (state.lastError && now - lastAttemptAt < FAILED_RETRY_DELAY) return { skipped: true, reason: 'retry-delay' };

    const dailyDue = !lastBackupAt || now - lastBackupAt >= settings.frequencyHours * 60 * 60 * 1000;
    const dataChanged = dataState.revision !== Number(state.lastDataRevision || 0);
    const configChanged = configRevision !== Number(state.lastConfigRevision || 0);
    const changed = dataChanged || configChanged;
    const fallbackChangeAt = lastBackupAt || (now - settings.changeDebounceMinutes * 60 * 1000);
    const latestChangeAt = Math.max(
        dataChanged ? (dataState.changedAt || fallbackChangeAt) : 0,
        configChanged ? (configChangedAt || fallbackChangeAt) : 0
    );
    const changeDue = settings.backupOnChange && changed
        && now - latestChangeAt >= settings.changeDebounceMinutes * 60 * 1000;
    if (!dailyDue && !changeDue) return { skipped: true, reason: 'not-due' };

    try {
        return await createOnlineBackup({ db, env, reason: dailyDue ? (changed ? 'daily+change' : 'daily') : 'change' });
    } catch (error) {
        console.error('[Backup] 自动备份失败:', error);
        await writeBackupState(kv, {
            ...state,
            lastAttemptAt: now,
            lastError: 'failed'
        });
        return { success: false, message: error.message };
    }
}

export async function restoreOnlineBackup({ db, env, backupId }) {
    const kv = env?.CONFIG_KV;
    if (!kv) throw new Error('配置 KV 不可用');
    const encryptionKey = await getBackupEncryptionKey(kv, env);
    const catalog = await readJson(kv, CATALOG_KEY, []);
    const entry = (Array.isArray(catalog) ? catalog : []).find(item => item.id === backupId);
    if (!entry) throw new Error('找不到该在线备份记录');
    const config = await new ConfigManager(kv).load({ force: true });
    const storageConfig = getBackupStorageConfig(config);
    const source = findStorage(storageConfig, entry.storageId);
    if (!source || source.type !== entry.storageType || !isAllowedBackupType(source.type, env)) {
        throw new Error('备份来源不存在或配置已改变；请上传本地备份文件恢复');
    }
    const storage = getStorageById(source.id, storageConfig, env);
    const bytes = await downloadBackupObject(storage, source.type, entry);
    return decryptBackup(new TextDecoder().decode(bytes), encryptionKey);
}

export async function saveRestoreState({ kv, db }) {
    const now = Date.now();
    await incrementBackupConfigRevision(kv);
    await writeBackupState(kv, {
        lastBackupAt: now,
        lastDataRevision: await getBackupDataRevision(db),
        lastConfigRevision: Number(await kv.get(BACKUP_CONFIG_REVISION_KEY)) || 0,
        lastReason: 'restore',
        lastAttemptAt: now,
        lastError: null
    });
}

export async function withBackupLock(db, task) {
    const token = crypto.randomUUID();
    const now = Date.now();
    const result = await db.run(
        `UPDATE system_backup_meta SET lease_token = ?, lease_until = ?
         WHERE id = 1 AND (lease_until IS NULL OR lease_until < ?)`,
        [token, now + BACKUP_LOCK_TTL, now]
    );
    if (Number(result?.meta?.changes) !== 1) throw new Error('已有备份或恢复任务正在执行，请稍后重试');
    try {
        return await task();
    } finally {
        try {
            await db.run('UPDATE system_backup_meta SET lease_token = NULL, lease_until = NULL WHERE id = 1 AND lease_token = ?', [token]);
        } catch (e) { /* lease expires automatically if cleanup fails */ }
    }
}

function planCatalogPrune({ catalog, limit, config }) {
    const sorted = catalog.slice().sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
    const newest = sorted[0];
    if (!newest) return { catalog: [], remove: [] };

    const sameDestination = (entry) => entry.storageId === newest.storageId
        && entry.storageType === newest.storageType
        && entry.path === newest.path;
    const destinationEntries = sorted.filter(sameDestination);
    const retainedIds = new Set(sorted.filter(entry => !sameDestination(entry)).map(entry => entry.id));
    const remove = [];

    for (const entry of destinationEntries.slice(0, limit)) retainedIds.add(entry.id);
    for (const entry of destinationEntries.slice(limit)) {
        // Telegram messages are append-only from this backup feature's perspective. Keep the
        // catalog pointer and remote message so every historical archive remains restorable.
        if (entry.storageType === 'telegram') {
            retainedIds.add(entry.id);
            continue;
        }
        const source = findStorage(config, entry.storageId);
        if (!source || source.type !== entry.storageType || source.enabled === false) {
            retainedIds.add(entry.id);
            continue;
        }
        remove.push(entry);
    }

    return {
        catalog: sorted.filter(entry => retainedIds.has(entry.id)),
        remove
    };
}

async function writeBackupState(kv, state) {
    await kv.put(STATE_KEY, JSON.stringify(state));
}

async function readBackupCatalog(kv) {
    const value = await kv.get(CATALOG_KEY, { type: 'json' });
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || typeof item.id !== 'string')) {
        throw new Error('在线备份目录格式无效；为保护历史备份记录，已停止本次上传');
    }
    return value;
}

async function readJson(kv, key, fallback) {
    try {
        const value = await kv.get(key, { type: 'json' });
        if (value !== null && value !== undefined) return value;
    } catch (e) { /* try string form */ }
    try {
        const value = await kv.get(key);
        if (typeof value === 'string') return JSON.parse(value);
    } catch (e) { /* return default below */ }
    return fallback;
}

export function prepareBackupConfig(config, env) {
    const backupConfig = JSON.parse(JSON.stringify(config || {}));
    if (env?.TG_BOT_TOKEN && env?.TG_CHAT_ID) {
        backupConfig.telegram = {
            ...(backupConfig.telegram || {}),
            botToken: backupConfig.telegram?.botToken || env.TG_BOT_TOKEN,
            chatId: backupConfig.telegram?.chatId || env.TG_CHAT_ID
        };
        if (Array.isArray(backupConfig.storages)) {
            backupConfig.storages = backupConfig.storages.map(source => source?.type === 'telegram'
                ? { ...source, config: {
                    ...(source.config || {}),
                    botToken: source.config?.botToken || env.TG_BOT_TOKEN,
                    chatId: source.config?.chatId || env.TG_CHAT_ID
                } }
                : source);
        }
    }
    return backupConfig;
}

function integerWithin(value, min, max, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}
