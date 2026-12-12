import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_STORAGE_NAMES,
    STORAGE_MODES,
    STORAGE_TYPES,
    clearStorageCache,
    defaultStorageId,
    findStorage,
    getStorage,
    getStorageById,
    initStorage,
    listStorages,
    lookupFolderStorageId,
    resolveStorageForFile,
    resolveStorageIdForFolder
} from '../src/storage/index.js';

const storage = (id, type, options = {}) => ({
    id,
    type,
    name: options.name ?? id,
    config: options.config ?? (type === 'telegram' ? { botToken: `token-${id}`, chatId: 'chat' } : {}),
    ...(options.enabled === undefined ? {} : { enabled: options.enabled })
});

const withWarnings = async (fn) => {
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        return { value: await fn(), warnings };
    } finally {
        console.warn = originalWarn;
    }
};

test('storage source listing, default selection, and file/folder source resolution cover legacy and malformed configs', async () => {
    clearStorageCache();
    assert.deepEqual(STORAGE_MODES, ['s3', 'webdav', 'telegram', 'r2', 'local']);
    assert.equal(STORAGE_TYPES, STORAGE_MODES);
    assert.deepEqual(DEFAULT_STORAGE_NAMES, {
        s3: 'S3 兼容存储', webdav: 'WebDAV', telegram: 'Telegram Bot', r2: 'Cloudflare R2', local: '本地文件系统'
    });

    assert.deepEqual(listStorages({ storages: [{ id: '', type: 's3' }, null, { id: 'bad', type: 'unknown' }] }), []);
    assert.deepEqual(listStorages({ storageMode: 'unknown' }), []);
    assert.deepEqual(listStorages({ storageMode: 'telegram', telegram: { chatId: 'legacy' } }), [{
        id: 'telegram', type: 'telegram', name: 'Telegram Bot', config: { chatId: 'legacy' }, enabled: true, legacy: true
    }]);

    const listed = [null, storage('bad', 'unknown'), storage('disabled', 'telegram', { enabled: false }), storage('first', 'telegram'), storage('second', 'telegram')];
    const config = { storages: listed, defaultStorageId: 'second' };
    assert.deepEqual(listStorages(config), listed.slice(2));
    assert.equal(defaultStorageId(config), 'second');
    assert.equal(defaultStorageId({ storages: listed, defaultStorageId: 'disabled' }), 'first');
    assert.equal(defaultStorageId({ storages: [storage('off', 'telegram', { enabled: false })] }), null);
    assert.equal(findStorage(config, 'first').id, 'first');
    assert.equal(findStorage(config, 'missing'), null);

    assert.equal(resolveStorageIdForFolder({ id: 3, storage_id: 'leaf' }, config), 'leaf');
    assert.equal(resolveStorageIdForFolder({ id: 3, parent: { id: 2, storage_id: 'parent' } }, config), 'parent');
    assert.equal(resolveStorageIdForFolder({}, config), 'second');
    const cycle = { id: 10 };
    cycle.parent = cycle;
    assert.equal(resolveStorageIdForFolder(cycle, config), 'second');
    const objectCycle = {};
    objectCycle.parent = objectCycle;
    assert.equal(resolveStorageIdForFolder(objectCycle, {}), null);

    const rows = new Map([
        ['4', { id: 4, parent_id: 3 }],
        ['3', { id: 3, parent_id: 2, storage_id: 'parent-source' }],
        ['2', { id: 2, parent_id: null }],
        ['8', { id: 8, parent_id: 7, mount_source_id: 'mounted-source', storage_id: 'shadowed-source' }],
        ['7', { id: 7, parent_id: null, storage_id: 'ancestor-source' }],
        ['20', { id: 20, parent_id: 21 }],
        ['21', { id: 21, parent_id: 20 }]
    ]);
    const db = { async get(_sql, [id]) { return rows.get(String(id)) || null; } };
    assert.equal(await lookupFolderStorageId(db, 4, config), 'parent-source');
    assert.equal(await lookupFolderStorageId(db, 8, config), 'mounted-source');
    assert.equal(await lookupFolderStorageId(db, 2, config), 'second');
    assert.equal(await lookupFolderStorageId(db, 404, config), 'second');
    assert.equal(await lookupFolderStorageId(db, 20, {}), null, 'cyclic parent chains terminate safely');
});

test('storage factories validate modes, cache by configuration and binding, and evict old instances', () => {
    clearStorageCache();
    assert.throws(() => getStorage('invalid', {}, {}), /未配置有效的存储模式/);
    assert.throws(() => getStorage('local', { local: {} }, { NODE_STORAGE_ROOT: '/tmp/local' }), /仅支持普通 Node.js 自托管/,
        'Worker/Pages storage modules do not import or auto-register the Node filesystem adapter');
    assert.throws(() => getStorageById(undefined, {}, {}), /未指定/);
    assert.throws(() => getStorageById('off', { storages: [storage('off', 'telegram', { enabled: false, name: '' })] }), /已停用/);

    assert.throws(() => getStorage('s3', { s3: {} }), /endpoint \/ bucketName 必填/);
    assert.throws(() => getStorage('webdav', { webdav: {} }), /未填写 Endpoint/);
    const webdavConfig = { webdav: { endpoint: 'https://dav.example' } };
    const webdav = getStorage('webdav', webdavConfig);
    assert.equal(webdav.endpoint, 'https://dav.example');
    assert.equal(getStorage('webdav', webdavConfig), webdav);
    assert.throws(() => getStorage('telegram', { telegram: {} }), /未找到 Bot Token 或 Chat ID/);
    assert.throws(() => getStorage('r2', {}, {}), /未绑定 R2 存储桶/);

    const tgConfig = { telegram: { botToken: 'configured-token', chatId: 'configured-chat' } };
    const tg1 = getStorage('telegram', tgConfig);
    assert.equal(getStorage('telegram', tgConfig), tg1, 'same mode and config reuses its adapter');
    assert.notEqual(getStorage('telegram', { telegram: { ...tgConfig.telegram, botToken: 'other' } }), tg1);
    assert.equal(getStorage('telegram', { telegram: {} }, { TG_BOT_TOKEN: 'env-token', TG_CHAT_ID: 'env-chat' }).botToken, 'env-token');
    const telegramEnv = { TG_BOT_TOKEN: 'env-source-token', TG_CHAT_ID: 'env-source-chat' };
    const legacyTelegram = initStorage({ storageMode: 'telegram', telegram: { chatId: 'partial-chat' } }, telegramEnv);
    assert.equal(legacyTelegram.botToken, 'env-source-token');
    assert.equal(legacyTelegram.chatId, 'env-source-chat', 'partial credentials fall back to the complete environment pair');
    const multiTelegram = getStorageById('source-tg', {
        storages: [storage('source-tg', 'telegram', { config: { botToken: 'partial-token' } })]
    }, telegramEnv);
    assert.equal(multiTelegram.botToken, 'env-source-token');
    assert.equal(multiTelegram.chatId, 'env-source-chat');
    assert.throws(() => initStorage({ storageMode: 'telegram', telegram: {} }), /未找到 Bot Token 或 Chat ID/);

    const r2a = getStorage('r2', {}, { R2: {} });
    assert.equal(getStorage('r2', {}, { R2: r2a.bucket }), r2a);
    assert.notEqual(getStorage('r2', {}, { R2: {} }), r2a, 'different binding objects have distinct cache identities');

    const multi = { storages: [storage('source-a', 'telegram')] };
    assert.equal(getStorageById('source-a', multi), getStorageById('source-a', multi));
    assert.equal(initStorage(multi), getStorageById('source-a', multi));
    assert.equal(initStorage({ storageMode: 'telegram', telegram: tgConfig.telegram }), tg1);
    assert.throws(() => initStorage({}), /未配置有效的存储模式/);
    assert.equal(initStorage({ storageMode: 'webdav', webdav: webdavConfig.webdav }).endpoint, 'https://dav.example');

    clearStorageCache();
    const first = getStorage('telegram', { telegram: { botToken: 'cache-0', chatId: 'chat' } });
    for (let i = 1; i <= 24; i++) {
        getStorage('telegram', { telegram: { botToken: `cache-${i}`, chatId: 'chat' } });
    }
    assert.notEqual(getStorage('telegram', { telegram: { botToken: 'cache-0', chatId: 'chat' } }), first,
        'the least-recently inserted adapter is evicted at the configured cache limit');
    clearStorageCache();
});

test('initStorage and resolveStorageForFile select the right adapter and exercise all fallbacks', async () => {
    clearStorageCache();
    const multi = {
        defaultStorageId: 's3-default',
        storages: [
            storage('telegram-a', 'telegram'),
            storage('s3-first', 's3', { config: { endpoint: 'https://one.example', bucketName: 'one', accessKeyId: 'key', secretAccessKey: 'secret' } }),
            storage('s3-default', 's3', { config: { endpoint: 'https://default.example', bucketName: 'default', accessKeyId: 'key', secretAccessKey: 'secret' } }),
            storage('s3-off', 's3', { enabled: false, config: { endpoint: 'https://off.example', bucketName: 'off' } })
        ]
    };
    assert.equal(initStorage(multi).bucketName, 'default');
    assert.throws(() => getStorageById('missing', multi), /不存在或已被删除/);
    assert.throws(() => getStorageById('s3-off', multi), /s3-off.*已停用/);
    assert.equal(resolveStorageForFile({ storage_id: 'telegram-a' }, multi).botToken, 'token-telegram-a');
    assert.throws(() => resolveStorageForFile({ storage_id: 's3-off' }, multi), /已停用/);

    const fallback = { marker: 'explicit fallback' };
    assert.equal(resolveStorageForFile({ storage_type: 'imported' }, {}, {}, fallback), fallback);
    assert.equal(resolveStorageForFile({}, {}, {}, fallback), fallback);
    assert.equal(resolveStorageForFile({ storage_type: 'imported' }, {}), null);

    assert.throws(() => resolveStorageForFile({
        storage_id: 'removed', storage_type: 's3', message_id: 'file-1'
    }, multi), /文件引用的存储源不存在或已被删除/,
    'an explicit but missing source must not be silently remapped to a different bucket');

    const defaultUnavailable = {
        defaultStorageId: 's3-off',
        storages: [storage('s3-off', 's3', { enabled: false }), storage('s3-first', 's3', {
            config: { endpoint: 'https://first.example', bucketName: 'first', accessKeyId: 'key', secretAccessKey: 'secret' }
        })]
    };
    const choseFirst = await withWarnings(() => resolveStorageForFile({ storage_type: 's3' }, defaultUnavailable));
    assert.equal(choseFirst.value.bucketName, 'first', 'disabled configured default falls through to first enabled matching type');
    assert.equal(choseFirst.warnings.length, 0);

    const disabledOnly = {
        defaultStorageId: 'telegram-default',
        storages: [storage('telegram-off', 'telegram', { enabled: false }), storage('telegram-default', 'telegram', { enabled: false })]
    };
    const disabledFallback = await withWarnings(() => resolveStorageForFile({ storage_type: 'telegram' }, disabledOnly, {}, fallback));
    assert.equal(disabledFallback.value, fallback);
    assert.equal(disabledFallback.warnings.length, 1);

    const noSameType = {
        defaultStorageId: 'telegram-default',
        storages: [storage('telegram-default', 'telegram')]
    };
    const oldMode = await withWarnings(() => resolveStorageForFile({ storage_type: 's3', message_id: 'legacy-2' }, noSameType));
    assert.equal(oldMode.value.botToken, 'token-telegram-default');
    assert.equal(oldMode.warnings.length, 1, 'unavailable legacy mode warns then uses the default source');

    const fallbackWhenAllUnavailable = await withWarnings(() => resolveStorageForFile({ storage_type: 's3' }, {
        storageMode: 's3', s3: {}
    }, {}, fallback));
    assert.equal(fallbackWhenAllUnavailable.value, fallback);
    assert.equal(fallbackWhenAllUnavailable.warnings.length, 1);
    clearStorageCache();
});

test('storage source resolver prefers explicit file IDs and honors explicit fallback instances', async () => {
    clearStorageCache();
    const config = {
        defaultStorageId: 'telegram-b',
        storages: [
            storage('telegram-a', 'telegram'),
            storage('telegram-b', 'telegram'),
            storage('webdav', 'webdav', { config: { endpoint: 'https://dav.example' } })
        ]
    };
    const explicit = resolveStorageForFile({ storage_id: 'telegram-a', storage_type: 'webdav' }, config);
    assert.equal(explicit.botToken, 'token-telegram-a');
    assert.equal(resolveStorageForFile({ storage_type: 'telegram' }, config).botToken, 'token-telegram-b');

    const fallback = { marker: true };
    assert.throws(
        () => resolveStorageForFile({ storage_id: 'removed', storage_type: null }, config, {}, fallback),
        /文件引用的存储源不存在或已被删除/,
        'an explicit source ID is authoritative even when a fallback adapter was supplied'
    );

    const db = { async get(_sql, [id]) {
        if (String(id) === '1') return { id: 1, parent_id: 2 };
        if (String(id) === '2') return { id: 2, parent_id: 1 };
        return null;
    } };
    assert.equal(await lookupFolderStorageId(db, 1, config), 'telegram-b');
    clearStorageCache();
});
