import test from 'node:test';
import assert from 'node:assert/strict';
import * as audit from '../src/audit.js';
import ConfigManager, { invalidateConfigCache } from '../src/config.js';
import * as invites from '../src/invites.js';
import * as metrics from '../src/metrics.js';
import {
    DEFAULT_USER_PERMISSIONS,
    USER_PERMISSION_DEFINITIONS,
    hasUserPermission,
    normalizeUserPermissions
} from '../src/permissions.js';

const makeDb = (overrides = {}) => ({
    run: async () => ({ meta: { changes: 1 } }),
    all: async () => [],
    get: async () => null,
    ...overrides
});

test('audit helpers: ignore invalid writes, normalize fields, swallow DB errors, and build optional filters', async (t) => {
    const calls = [];
    const db = makeDb({ run: async (...args) => { calls.push(args); return { meta: { changes: 1 } }; } });
    await audit.logAudit(null, { action: 'ignored' });
    await audit.logAudit(db, {});
    await audit.logAudit(db, { action: 0 });
    assert.equal(calls.length, 0);

    await audit.logAudit(db, { userId: 4, action: 8, target: 0, detail: false, ip: '127.0.0.1' });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1].slice(0, 5), [4, '8', '0', 'false', '127.0.0.1']);
    assert.ok(Number.isFinite(calls[0][1][5]));

    const warn = t.mock.method(console, 'warn', () => {});
    await audit.logAudit(makeDb({ run: async () => { throw new Error('disk full'); } }), { action: 'error-path' });
    assert.equal(warn.mock.callCount(), 1);

    const queries = [];
    const listingDb = makeDb({ all: async (...args) => { queries.push(args); return []; } });
    await audit.listAuditLogs(listingDb, { limit: -2 });
    assert.deepEqual(queries[0][1], [1], 'limit must clamp to at least one');
    assert.doesNotMatch(queries[0][0], /WHERE/);
    await audit.listAuditLogs(listingDb, { userId: 7, before: '1234', limit: 900 });
    assert.deepEqual(queries[1][1], [7, 1234, 500], 'both filters and the upper limit clamp should be applied');
    assert.match(queries[1][0], /a\.user_id = \? AND a\.created_at < \?/);
    await audit.listAuditLogs(listingDb, { limit: 'not-a-number' });
    assert.deepEqual(queries[2][1], [100], 'invalid limits should use the default');

    assert.equal(await audit.cleanupAuditLogs(makeDb({ run: async () => ({ meta: { changes: 3 } }) }), 0), 3);
    assert.equal(await audit.cleanupAuditLogs(makeDb({ run: async () => ({}) })), 0);
});

test('permission normalization covers malformed JSON, arrays, partial objects, and admin aliases', () => {
    assert.deepEqual(normalizeUserPermissions('{'), { ...DEFAULT_USER_PERMISSIONS });
    assert.deepEqual(normalizeUserPermissions([]), { ...DEFAULT_USER_PERMISSIONS });
    assert.deepEqual(normalizeUserPermissions(null), { ...DEFAULT_USER_PERMISSIONS });

    const normalized = normalizeUserPermissions(JSON.stringify({ write: true, share: 1, unknown: true }));
    assert.equal(normalized.write, true);
    assert.equal(normalized.share, false, 'only literal true grants a permission');
    assert.equal(normalized.storageManage, false, 'storage management defaults off');
    assert.equal(normalized.rename, true, 'omitted granular permissions retain their defaults');
    assert.equal(Object.keys(normalized).length, USER_PERMISSION_DEFINITIONS.length, 'unknown keys must not leak into the permission set');

    assert.equal(hasUserPermission(null, 'write'), false);
    assert.equal(hasUserPermission({ isAdmin: true }, 'unknown'), true);
    assert.equal(hasUserPermission({ is_admin: true }, 'unknown'), true);
    assert.equal(hasUserPermission({ is_admin: 1 }, 'unknown'), true);
    assert.equal(hasUserPermission({ is_admin: 0, permissions: { write: true } }, 'write'), true);
    assert.equal(hasUserPermission({ is_admin: 0, permissions: { write: false } }, 'write'), false);
});

test('ConfigManager load: defaults, cache hit, force refresh, and concurrent request coalescing', async () => {
    invalidateConfigCache();
    let reads = 0;
    let releaseRead;
    const kv = {
        get: async () => {
            reads++;
            if (reads === 1) return new Promise(resolve => { releaseRead = resolve; });
            return { storages: [] };
        },
        put: async () => {}
    };
    const manager = new ConfigManager(kv);
    const first = manager.load();
    const second = manager.load();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, 'parallel loads should share one KV read');
    releaseRead({ s3: null, webdav: { endpoint: 'https://dav.example.test' } });
    const [loadedA, loadedB] = await Promise.all([first, second]);
    assert.deepEqual(loadedA, loadedB);
    assert.equal(loadedA.storageMode, '');
    assert.deepEqual(loadedA.s3, {});
    assert.equal(loadedA.webdav.endpoint, 'https://dav.example.test');

    assert.strictEqual(await manager.load(), loadedA, 'cached loads should return the cache');
    assert.equal(reads, 1);
    const forced = await manager.load({ force: true });
    assert.equal(reads, 2, 'force bypasses the cache');
    assert.deepEqual(forced.storages, []);
    invalidateConfigCache();
});

test('forced ConfigManager reads bypass stale in-flight loads without letting them overwrite the fresh cache', async () => {
    invalidateConfigCache();
    let reads = 0;
    let releaseStale;
    const manager = new ConfigManager({
        get: async () => {
            reads++;
            if (reads === 1) return new Promise(resolve => { releaseStale = resolve; });
            return { storageMode: 'webdav' };
        },
        put: async () => {}
    });

    const staleRequest = manager.load();
    await new Promise(resolve => setImmediate(resolve));
    const fresh = await manager.load({ force: true });
    assert.equal(fresh.storageMode, 'webdav');
    assert.equal(reads, 2, 'force must issue a fresh KV read even while another read is pending');
    releaseStale({ storageMode: 's3' });
    assert.equal((await staleRequest).storageMode, 's3');
    assert.equal((await manager.load()).storageMode, 'webdav', 'the stale response must not replace the fresh cache');
    invalidateConfigCache();
});

test('ConfigManager cache expires on the documented TTL and malformed stored shapes normalize safely', async (t) => {
    invalidateConfigCache();
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    let reads = 0;
    const manager = new ConfigManager({
        get: async () => {
            reads++;
            return reads === 1 ? { storageMode: 'first' } : [];
        },
        put: async () => {}
    });
    const first = await manager.load();
    assert.equal((await manager.load()).storageMode, 'first');
    assert.equal(reads, 1, 'valid cache avoids another KV read');
    now += 16_000;
    const afterExpiry = await manager.load();
    assert.equal(reads, 2, 'expired cache triggers a fresh KV read');
    assert.equal(afterExpiry.storageMode, '', 'arrays normalize to the default config');
    assert.deepEqual(afterExpiry.storages, []);
    assert.notStrictEqual(afterExpiry, first);
    invalidateConfigCache();

    const nullValueManager = new ConfigManager({ get: async () => null, put: async () => {} });
    assert.equal((await nullValueManager.load()).storageMode, '', 'null KV values normalize to defaults');
    invalidateConfigCache();
});

test('ConfigManager recovers from KV load errors but refuses a partial patch when the fresh read fails', async (t) => {
    invalidateConfigCache();
    const errors = t.mock.method(console, 'error', () => {});
    let reads = 0;
    const writes = [];
    const kv = {
        get: async () => {
            reads++;
            if (reads === 1 || reads === 3) throw new Error('KV unavailable');
            return { storageMode: 's3', s3: { endpoint: 'https://keep.example', secretAccessKey: 'keep-me' }, auditLogEnabled: true };
        },
        put: async (...args) => { writes.push(args); }
    };
    const manager = new ConfigManager(kv);

    const fallback = await manager.load();
    assert.equal(fallback.auditLogEnabled, false);
    assert.equal(errors.mock.callCount(), 1);
    const refreshed = await manager.load({ force: true });
    assert.equal(refreshed.auditLogEnabled, true);

    await assert.rejects(manager.patch({ metricsEnabled: true }), /KV unavailable/);
    assert.equal(writes.length, 0, 'a failed read must never overwrite existing config with a partial object');
    assert.equal((await manager.load()).auditLogEnabled, true, 'failed patch preserves the last good cache');
    assert.equal((await manager.load()).s3.secretAccessKey, 'keep-me');
    invalidateConfigCache();
});

test('ConfigManager patch merges fresh KV fields without restoring stale cache values', async () => {
    invalidateConfigCache();
    const writes = [];
    const kv = {
        get: async () => ({ storageMode: 's3', auditLogEnabled: false, unknownFreshField: 'fresh' }),
        put: async (...args) => { writes.push(args); }
    };
    const manager = new ConfigManager(kv);
    const result = await manager.patch({ auditLogEnabled: true });
    assert.deepEqual(result, { storageMode: 's3', auditLogEnabled: true, unknownFreshField: 'fresh' });
    assert.deepEqual(JSON.parse(writes[0][1]), result);
    assert.equal((await manager.load()).unknownFreshField, 'fresh');
    invalidateConfigCache();
});

test('ConfigManager load error keeps a previously loaded cache for the short fallback window', async (t) => {
    invalidateConfigCache();
    const errors = t.mock.method(console, 'error', () => {});
    let reads = 0;
    const manager = new ConfigManager({
        get: async () => {
            reads++;
            if (reads === 1) return { storageMode: 'webdav' };
            throw new Error('temporary KV outage');
        },
        put: async () => {}
    });
    const initial = await manager.load();
    const fallback = await manager.load({ force: true });
    assert.equal(fallback.storageMode, 'webdav', 'a transient forced refresh failure should retain the last known good cache');
    assert.equal(errors.mock.callCount(), 1);
    assert.equal((await manager.load()).storageMode, 'webdav', 'the short fallback cache should remain usable');
    invalidateConfigCache();
});

test('ConfigManager save merges object fields and preserves blank secrets', async () => {
    invalidateConfigCache();
    const writes = [];
    let stored = {
        s3: { endpoint: 'https://old.example.test', secretAccessKey: 'kept' },
        webdav: { endpoint: 'https://dav.example.test', password: 'dav-secret' },
        telegram: { botToken: 'bot-secret', chatId: '1' },
        customFlag: true
    };
    const kv = {
        get: async () => structuredClone(stored),
        put: async (...args) => {
            writes.push(args);
            if (args[0] === 'config') stored = JSON.parse(args[1]);
        }
    };
    const manager = new ConfigManager(kv);
    assert.equal(await manager.save({
        s3: { endpoint: 'https://new.example.test', secretAccessKey: '', omitted: undefined },
        webdav: { password: '', username: 'user' },
        telegram: null,
        customFlag: false
    }), true);
    const saved = JSON.parse(writes[0][1]);
    assert.deepEqual(saved.s3, { endpoint: 'https://new.example.test', secretAccessKey: 'kept' });
    assert.deepEqual(saved.webdav, { endpoint: 'https://dav.example.test', password: 'dav-secret', username: 'user' });
    assert.deepEqual(saved.telegram, { botToken: 'bot-secret', chatId: '1' });
    assert.equal(saved.customFlag, false);
    assert.equal((await manager.load()).s3.endpoint, 'https://new.example.test');

    await manager.save({ s3: [], webdav: 'invalid', telegram: null });
    assert.deepEqual(stored.s3, saved.s3, 'array-valued sections must not replace valid objects');
    assert.deepEqual(stored.webdav, saved.webdav, 'non-object section values must be ignored');
    assert.deepEqual(stored.telegram, saved.telegram, 'null sections must leave the stored object intact');
    await manager.save({ s3: { secretAccessKey: 'rotated-secret' } });
    assert.equal(stored.s3.secretAccessKey, 'rotated-secret', 'non-empty secret values should replace the saved secret');
    const rotatedS3 = structuredClone(stored.s3);
    await manager.save({ customFlag: 'updated-without-storage-sections' });
    assert.deepEqual(stored.s3, rotatedS3, 'omitted sections must remain unchanged');
    assert.deepEqual(stored.webdav, saved.webdav);
    assert.deepEqual(stored.telegram, saved.telegram);
    invalidateConfigCache();
});

test('invite helpers validate inputs, list expiry/exhaustion, and consume atomically', async () => {
    assert.equal(invites.normalizeInviteCode('  abcd-efgh  '), 'ABCD-EFGH');
    assert.equal(invites.normalizeInviteCode(null), '');

    const inserted = [];
    const db = makeDb({
        run: async (...args) => { inserted.push(args); return { meta: { changes: 1 } }; },
        all: async () => [
            { code: 'expired', max_uses: 2, used_count: 0, expires_at: Date.now() - 1, created_at: 1, created_by: 'admin' },
            { code: 'full', max_uses: 1, used_count: 1, expires_at: null, created_at: 2, created_by: null },
            { code: 'valid', max_uses: 3, used_count: null, expires_at: null, created_at: 3, created_by: 'admin' }
        ]
    });

    const created = await invites.createInvite(db, { createdBy: 9, maxUses: '2', expiresInDays: '0' });
    assert.match(created.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(created.maxUses, 2);
    assert.equal(created.expiresAt, null);
    assert.equal(inserted[0][1][1], 9);
    assert.equal(inserted[0][1][3], null);
    const expiresBefore = Date.now();
    const expiring = await invites.createInvite(db, { createdBy: 9, maxUses: 1, expiresInDays: 1 });
    assert.ok(expiring.expiresAt > expiresBefore);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, maxUses: 0 }), /1-1000/);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, maxUses: 1001 }), /1-1000/);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, maxUses: 1.5 }), /1-1000/);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, expiresInDays: -1 }), /0-365/);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, expiresInDays: 366 }), /0-365/);
    await assert.rejects(() => invites.createInvite(db, { createdBy: 1, expiresInDays: 'nope' }), /0-365/);

    const listed = await invites.listInvites(db);
    assert.equal(listed[0].expired, true);
    assert.equal(listed[1].exhausted, true);
    assert.equal(listed[2].usedCount, 0);
    assert.equal(listed[2].exhausted, false);

    let nextInvite = null;
    const lookupDb = makeDb({ get: async () => nextInvite });
    assert.equal(await invites.getValidInvite(lookupDb, 'missing'), null);
    nextInvite = { expires_at: Date.now() - 1, used_count: 0, max_uses: 1 };
    assert.equal(await invites.getValidInvite(lookupDb, 'expired'), null);
    nextInvite = { expires_at: null, used_count: 1, max_uses: 1 };
    assert.equal(await invites.getValidInvite(lookupDb, 'full'), null);
    nextInvite = { expires_at: null, used_count: 0, max_uses: 1 };
    assert.deepEqual(await invites.getValidInvite(lookupDb, ' valid '), nextInvite);

    assert.equal(await invites.consumeInvite(makeDb({ run: async () => ({ meta: { changes: 1 } }) }), 'abc'), true);
    assert.equal(await invites.consumeInvite(makeDb({ run: async () => ({ meta: { changes: 0 } }) }), 'abc'), false);
    assert.equal(await invites.revokeInvite(makeDb({ run: async () => ({ meta: { changes: 1 } }) }), 'abc'), true);
    assert.equal(await invites.revokeInvite(makeDb({ run: async () => ({}) }), 'missing'), false);
});

test('metrics helpers ignore invalid writes, tolerate failures, and aggregate supported metrics', async (t) => {
    const writes = [];
    const db = makeDb({ run: async (...args) => { writes.push(args); return { meta: { changes: 1 } }; } });
    await metrics.recordMetric(null, 1, 'upload');
    await metrics.recordMetric(db, 0, 'upload');
    await metrics.recordMetric(db, 1, '');
    assert.equal(writes.length, 0);
    await metrics.recordMetric(db, 1, 'upload', { count: 2, bytes: 4096 });
    assert.equal(writes.length, 1);
    assert.equal(writes[0][1][1], 1);
    await metrics.recordMetric(db, 2, 'download');
    assert.deepEqual(writes[1][1].slice(1), [2, 'download', 1, 0], 'defaults should record one event and zero bytes');

    const warn = t.mock.method(console, 'warn', () => {});
    await metrics.recordMetric(makeDb({ run: async () => { throw new Error('db down'); } }), 1, 'download');
    assert.equal(warn.mock.callCount(), 1);

    const today = metrics.todayKey();
    const queries = [];
    const queryDb = makeDb({ all: async (...args) => {
        queries.push(args);
        return [
            { day: today, metric: 'upload', count: '2', bytes: '500' },
            { day: today, metric: 'download', count: '3', bytes: '900' },
            { day: today, metric: 'share_download', count: '4', bytes: '0' },
            { day: today, metric: 'other', count: '9', bytes: '9' },
            { day: '2000-01-01', metric: 'upload', count: '99', bytes: '99' }
        ];
    } });
    const rows = await metrics.getMetrics(queryDb, { userId: 7, days: 2 });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.at(-1), {
        day: today, upload: 2, uploadBytes: 500, download: 3, downloadBytes: 900, shareDownload: 4
    });
    assert.match(queries[0][0], /AND user_id = \?/);
    assert.equal(queries[0][1][1], 7);
    assert.equal(rows[0].upload, 0, 'missing metrics should be filled with zeroes');

    const allUsers = await metrics.getMetrics(makeDb({ all: async () => [] }), { days: 0 });
    assert.equal(allUsers.length, 30, 'zero days uses the default window');
    const negativeDays = await metrics.getMetrics(makeDb({ all: async () => [] }), { days: -5 });
    assert.equal(negativeDays.length, 1, 'negative windows clamp to one day');
    const invalidDays = await metrics.getMetrics(makeDb({ all: async () => [] }), { days: 'invalid' });
    assert.equal(invalidDays.length, 30, 'invalid windows use the default length');
    const hugeDays = await metrics.getMetrics(makeDb({ all: async () => [] }), { days: 500 });
    assert.equal(hugeDays.length, 365, 'windows clamp to one year');
    const invalidCounts = await metrics.getMetrics(makeDb({ all: async () => [
        { day: today, metric: 'upload', count: 'invalid', bytes: null }
    ] }), { days: 1 });
    assert.equal(invalidCounts[0].upload, 0);
    assert.equal(invalidCounts[0].uploadBytes, 0);
    assert.equal(await metrics.cleanupMetrics(makeDb({ run: async () => ({ meta: { changes: 2 } }) }), 0), 2);
    assert.equal(await metrics.cleanupMetrics(makeDb({ run: async () => ({}) })), 0);
});
