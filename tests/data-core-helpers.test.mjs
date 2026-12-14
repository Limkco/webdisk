import test from 'node:test';
import assert from 'node:assert/strict';
import {
    SQL_CHUNK_SIZE, addFile, changeUserPassword, checkFileExist, checkQuota, checkSourceQuota,
    cleanupExpiredTokens, collectFolderSubtreeIds, createFolder, createUser, deleteAuthTokensForUser, deleteUser,
    disableTotp, enableTotp, findLockedAncestor, findLockedDescendantName, findUserById, findUserByName,
    getFilesByIds, getFolderPath, getSingleSourceUsage, getSourceUsage, getStorageUsageSummary, getUniqueName,
    getUserQuota, isDescendant, isFolderPathLocked, isItemLocked, listAllUsers,
    listAllUsersWithQuota, markFileOpened, normalizeTags, parseBackupCodes,
    setItemMeta, setMaxStorageForUser, setTotpSecret, setUserPermissions,
    updateFile, updateTotpBackupCodes, updateTotpLastStep
} from '../src/data.js';

function fakeDb(handlers = {}) {
    const calls = { get: [], all: [], run: [] };
    return {
        calls,
        async get(sql, params = []) { calls.get.push([sql, params]); return handlers.get ? handlers.get(sql, params, calls) : null; },
        async all(sql, params = []) { calls.all.push([sql, params]); return handlers.all ? handlers.all(sql, params, calls) : []; },
        async run(sql, params = []) { calls.run.push([sql, params]); return handlers.run ? handlers.run(sql, params, calls) : { meta: { changes: 1, last_row_id: 1 } }; }
    };
}

const fileData = (overrides = {}) => ({
    message_id: 'file-1', fileName: 'report.txt', mimetype: 'text/plain', file_id: 'object-1',
    thumb_file_id: null, tg_message_id: null, date: 10, size: 42, ...overrides
});

test('safe naming and collision resolution cover Unicode, illegal characters, extensions, and folders', async () => {
    assert.equal(SQL_CHUNK_SIZE, 90);
    assert.equal(await import('../src/data.js').then(m => m.sanitizeName('e\u0301.txt')), 'é.txt');
    const { sanitizeName } = await import('../src/data.js');
    assert.equal(sanitizeName(null), null);
    assert.equal(sanitizeName('  '), null);
    assert.equal(sanitizeName('..'), '_');
    assert.equal(sanitizeName(' /a\\b:*?"<>| '), '_a_b_______');
    assert.equal(sanitizeName('a\u0000b'), 'ab');
    const long = sanitizeName(`${'x'.repeat(210)}.txt`);
    assert.equal(long.length, 200);
    assert.ok(long.endsWith('.txt'));
    assert.equal(sanitizeName('x'.repeat(201)), 'x'.repeat(200), 'long names without an extension are truncated directly');

    let occupied = new Set();
    const db = fakeDb({ get: (_sql, [name]) => occupied.has(name) ? { exists_flag: 1 } : null });
    assert.equal(await getUniqueName(db, 4, 'photo.png', 2, 'file'), 'photo.png');
    occupied = new Set(['photo.png', 'photo (1).png']);
    assert.equal(await getUniqueName(db, 4, 'photo.png', 2, 'file'), 'photo (2).png');
    occupied = new Set(['.env']);
    assert.equal(await getUniqueName(db, 4, '.env', 2, 'file'), '.env (1)');
    occupied = new Set(['Folder.name']);
    assert.equal(await getUniqueName(db, 4, 'Folder.name', 2, 'folder'), 'Folder.name (1)');
});

test('recursive lock helpers and subtree collection handle empty IDs, cycles, and found records', async () => {
    const db = fakeDb({
        get: (sql, params) => {
            if (sql.includes('WITH RECURSIVE chain') && sql.includes('password')) return params[0] === 7 ? { id: 3, name: 'locked' } : null;
            if (sql.includes('SELECT 1 AS found')) return params[0] === 2 && params[3] === 1 ? { found: 1 } : null;
            if (sql.includes('WITH RECURSIVE sub')) return params[0] === 3 ? { name: 'inside lock' } : null;
            if (sql.includes('SELECT folder_id FROM files')) return params[0] === 'f' ? { folder_id: 7 } : null;
            if (sql.includes('WITH RECURSIVE anc')) return params[0] === 7 ? { locked: 1 } : null;
            return null;
        },
        all: () => [{ id: 1, parent_id: null }, { id: 2, parent_id: 1 }, { id: 3, parent_id: 1 }, { id: 4, parent_id: 2 }, { id: 5, parent_id: 5 }]
    });
    assert.equal(await findLockedAncestor(db, 0, 1), null);
    assert.deepEqual(await findLockedAncestor(db, 7, 1), { id: 3, name: 'locked' });
    assert.equal(await isDescendant(db, 0, 1, 1), false);
    assert.equal(await isDescendant(db, 2, 2, 1), true);
    assert.equal(await isDescendant(db, 1, 2, 1), true);
    assert.equal(await isDescendant(db, 1, 3, 1), false);
    assert.equal(await findLockedDescendantName(db, null, 1), null);
    assert.equal(await findLockedDescendantName(db, [0, 1, 2], 1), null);
    assert.equal(await findLockedDescendantName(db, [0, 3], 1), 'inside lock');
    assert.deepEqual(await collectFolderSubtreeIds(db, 1, [1, 2, 999, 5, 5]), new Set(['1', '2', '3', '4', '999', '5']));
    assert.equal(await isFolderPathLocked(db, null, 1), false);
    assert.equal(await isFolderPathLocked(db, 7, 1), true);
    assert.equal(await isItemLocked(db, null, 'file', 1), false);
    assert.equal(await isItemLocked(db, 'missing', 'file', 1), false);
    assert.equal(await isItemLocked(db, 'f', 'file', 1), true);
    assert.equal(await isItemLocked(db, 'bad-id', 'folder', 1), false);
});

test('user, permission, quota, and source-usage helpers cover defaults and no-op results', async () => {
    assert.deepEqual(await createUser(fakeDb({ run: () => ({ meta: { last_row_id: 23 } }) }), 'u', 'hash'), { id: 23, username: 'u' });
    const fallback = fakeDb({ run: () => ({ meta: {} }), get: () => ({ id: 24 }) });
    assert.deepEqual(await createUser(fallback, 'u2', 'hash'), { id: 24, username: 'u2' });
    await findUserByName(fallback, 'u2');
    await findUserById(fallback, 24);
    assert.match(fallback.calls.get.at(-1)[0], /id = \?/);

    const permDb = fakeDb({ run: (_sql, _params, calls) => ({ meta: { changes: calls.run.length === 1 ? 1 : 0 } }) });
    assert.equal((await setUserPermissions(permDb, 4, { storageRead: false }, true)).isDisabled, true);
    assert.match(permDb.calls.run[1][0], /DELETE FROM auth_tokens/);
    assert.deepEqual(await setUserPermissions(permDb, 99, {}, false), { success: false });
    assert.deepEqual(await changeUserPassword(fakeDb({ run: () => ({ meta: { changes: 2 } }) }), 1, 'hash'), { success: true, changes: 2 });
    await listAllUsers(fakeDb({ all: () => [{ id: 1 }] }));
    await deleteUser(fakeDb(), 1);
    const tokenDelete = fakeDb();
    await deleteAuthTokensForUser(tokenDelete, 1, 'keep');
    await deleteAuthTokensForUser(tokenDelete, 1);
    await cleanupExpiredTokens(tokenDelete);
    assert.deepEqual(tokenDelete.calls.run[0][1], [1, 'keep']);
    assert.match(tokenDelete.calls.run.at(-1)[0], /DELETE FROM auth_tokens WHERE expires_at < \?/);

    let n = 0;
    const quotaDb = fakeDb({ get: () => (++n % 2 ? { max_storage_bytes: 100 } : { total_size: 65 }) });
    assert.deepEqual(await getUserQuota(quotaDb, 1), { max: 100, used: 65 });
    n = 0;
    assert.equal(await checkQuota(quotaDb, 1, 35), true);
    n = 0;
    assert.equal(await checkQuota(quotaDb, 1, 36), false);
    let unlimitedCalls = 0;
    const unlimitedQuota = fakeDb({ get: () => (++unlimitedCalls % 2 ? { max_storage_bytes: 0 } : { total_size: 500 }) });
    assert.equal(await checkQuota(unlimitedQuota, 1, 1000), true, 'a zero quota is treated as unlimited');
    assert.deepEqual(await getUserQuota(fakeDb({ get: () => null }), 2), { max: 1073741824, used: 0 });

    const usageDb = fakeDb({ all: () => [{ source_id: 'a', bytes: '12', files: '3' }, { source_id: 'b', bytes: 'bad', files: null }] });
    assert.deepEqual(await getSourceUsage(usageDb, 'default'), new Map([['a', { bytes: 12, files: 3 }], ['b', { bytes: 0, files: 0 }]]));
    const aggregateDb = fakeDb({ all: () => [
        { source_id: 'a', bytes: '12', files: '1' },
        { source_id: 'b', bytes: '30', files: '2' },
        { source_id: 'orphan', bytes: '99', files: '1' }
    ] });
    const configuredSources = [{ id: 'a', quotaBytes: 100 }, { id: 'b', quotaBytes: 200 }];
    assert.deepEqual(await getStorageUsageSummary(aggregateDb, configuredSources, 'a'), { max: 300, used: 42 });
    assert.deepEqual(await getStorageUsageSummary(aggregateDb, [{ id: 'a', quotaBytes: 0 }, { id: 'b', quotaBytes: 200 }], 'a'), { max: 0, used: 42 },
        '任一存储源不限额时，合计上限显示为无限');
    assert.deepEqual(await getStorageUsageSummary(aggregateDb, [], null), { max: null, used: 0 }, '没有配置存储源时不显示无限');
    assert.deepEqual(await getSingleSourceUsage(fakeDb({ get: () => null }), 'source'), { bytes: 0, files: 0 });
    assert.deepEqual(await checkSourceQuota(fakeDb(), 's', 100, 0), { allowed: true, used: 0, max: 0 });
    assert.deepEqual(await checkSourceQuota(fakeDb(), 's', -1, 50), { allowed: true, used: 0, max: 50 });
    assert.deepEqual(await checkSourceQuota(fakeDb({ get: () => ({ bytes: 20 }) }), 's', 31, 50), { allowed: false, used: 20, max: 50 });

    assert.deepEqual(await listAllUsersWithQuota(fakeDb({ all: () => [] })), []);
    const users = Array.from({ length: 91 }, (_, i) => ({ id: i + 1, username: `u${i}`, is_admin: 0, max_storage_bytes: null, permissions: '{}', is_disabled: 0 }));
    users[0].max_storage_bytes = 256;
    const listing = fakeDb({ all: sql => sql.startsWith('SELECT id, username') ? users : [{ user_id: 1, total_size: 78 }] });
    const usersWithQuota = await listAllUsersWithQuota(listing);
    assert.equal(usersWithQuota.length, 91);
    assert.equal(usersWithQuota[0].max_storage_bytes, 256);
    assert.equal(usersWithQuota[0].used_storage_bytes, 78);
    assert.equal(usersWithQuota[1].max_storage_bytes, 1073741824);
    assert.equal(listing.calls.all.length, 3);
    assert.equal(listing.calls.all[1][1].length, 90);
    await assert.rejects(setMaxStorageForUser(listing, 1, -1), /配额必须是非负数字/);
    assert.deepEqual(await setMaxStorageForUser(listing, 1, 12.9), { success: true, changes: 1 });
    assert.equal(listing.calls.run.at(-1)[1][0], 12);
});

test('file and folder CRUD sanitizes values, resolves soft-delete collisions, and chunks D1 bindings', async () => {
    const { sanitizeName } = await import('../src/data.js');
    await assert.rejects(addFile(fakeDb(), { ...fileData(), fileName: '' }, 1, 2, 's3'), /文件名无效/);
    const inserted = fakeDb({ run: () => ({ meta: { last_row_id: 7 } }) });
    assert.deepEqual(await addFile(inserted, fileData({ fileName: '../x?.txt' }), 3, 4, 's3', 'source'), { success: true, id: 7, fileId: 'file-1' });
    assert.equal(inserted.calls.run[0][1][1], '.._x_.txt');
    assert.equal((await addFile(fakeDb({ run: () => ({ meta: { last_row_id: 0 } }) }), fileData(), 1, 2, 's3')).id, 0);

    let inserts = 0;
    const conflict = fakeDb({
        run: sql => { if (sql.startsWith('INSERT INTO files') && inserts++ === 0) throw new Error('UNIQUE conflict'); return { meta: { last_row_id: 9 } }; },
        get: () => ({ pk: 'trash' })
    });
    assert.equal((await addFile(conflict, fileData(), 1, 2, 's3')).id, 9);
    assert.match(conflict.calls.run[1][0], /UPDATE files SET fileName/);
    let retryCount = 0;
    const noIdAfterRetry = fakeDb({
        run: sql => {
            if (sql.startsWith('INSERT INTO files') && retryCount++ === 0) throw new Error('UNIQUE conflict');
            return { meta: { last_row_id: 0 } };
        },
        get: () => ({ pk: 'trash' })
    });
    assert.equal((await addFile(noIdAfterRetry, fileData(), 1, 2, 's3')).id, 0);
    await assert.rejects(addFile(fakeDb({ run: () => { throw new Error('UNIQUE conflict'); }, get: () => null }), fileData(), 1, 2, 's3'), /UNIQUE conflict/);

    const updates = fakeDb();
    await updateFile(updates, 'f', { starred: 1, tags: 'a,b', ignored: true }, 2);
    assert.doesNotMatch(updates.calls.run[0][0], /is_deleted = 0/);
    await updateFile(updates, 'f', { fileName: 'next.txt' }, 2);
    assert.match(updates.calls.run[1][0], /deleted_at = NULL/);
    assert.deepEqual(await updateFile(updates, 'f', { unknown: 1 }, 2), { success: true, changes: 0 });
    await assert.rejects(updateFile(updates, 'f', { fileName: '' }, 2), /文件名无效/);

    const empty = fakeDb();
    assert.deepEqual(await getFilesByIds(empty, [], 2), []);
    const ids = Array.from({ length: 91 }, (_, i) => `id-${i}`);
    const chunks = fakeDb({ all: (sql, params) => { assert.ok(params.length <= 100); return [{ sql, params }]; } });
    assert.equal((await getFilesByIds(chunks, ids, 2, { includeDeleted: true, allowHiddenMounts: true })).length, 2);
    assert.equal(chunks.calls.all.length, 2);
    assert.ok(chunks.calls.all[0][0].includes('1 = 1'));
    assert.equal(await checkFileExist(fakeDb({ get: () => ({ id: 1 }) }), 1, 'a', 2), true);
    assert.equal(await checkFileExist(fakeDb(), 1, 'a', 2), false);

    assert.equal((await createFolder(fakeDb(), '/', null, 2)).id, 1);
    const rootFallback = fakeDb({ run: () => ({ meta: {} }), get: () => ({ id: 12 }) });
    assert.deepEqual(await createFolder(rootFallback, 'Root', null, 2), { success: true, id: 12 });
    assert.match(rootFallback.calls.get[0][0], /parent_id IS NULL/);
    const childFallback = fakeDb({ run: () => ({ meta: {} }), get: () => ({ id: 13 }) });
    assert.deepEqual(await createFolder(childFallback, 'Child', 12, 2), { success: true, id: 13 });
    await assert.rejects(createFolder(fakeDb(), '', 1, 2), /文件夹名称无效/);
    const trashed = fakeDb({
        run: sql => sql.startsWith('INSERT INTO folders') ? (inserts++ === 100 ? { meta: { last_row_id: 22 } } : { meta: { last_row_id: 22 } }) : { meta: { changes: 1 } },
        get: () => ({ id: 4, deleted_at: 1 })
    });
    // The first insert must fail as a uniqueness conflict; retry succeeds after trash-name repair.
    let folderInserts = 0;
    trashed.run = async (sql, params = []) => {
        trashed.calls.run.push([sql, params]);
        if (sql.startsWith('INSERT INTO folders') && folderInserts++ === 0) throw new Error('UNIQUE conflict');
        return sql.startsWith('INSERT INTO folders') ? { meta: { last_row_id: 22 } } : { meta: { changes: 1 } };
    };
    assert.deepEqual(await createFolder(trashed, 'same', null, 2), { success: true, id: 22 });
    const activeDuplicate = fakeDb({ run: () => { throw new Error('UNIQUE conflict'); }, get: () => ({ id: 1, deleted_at: null }) });
    await assert.rejects(createFolder(activeDuplicate, 'same', 1, 2), /文件夹已存在/);
    const unresolvedDuplicate = fakeDb({ run: () => { throw new Error('UNIQUE conflict'); }, get: () => null });
    await assert.rejects(createFolder(unresolvedDuplicate, 'same', 1, 2), /UNIQUE conflict/);
    await assert.rejects(createFolder(fakeDb({ run: () => { throw new Error('database unavailable'); } }), 'same', 1, 2), /database unavailable/);
});

test('tags, item metadata, TOTP helpers, and breadcrumbs cover limits and malformed data', async () => {
    assert.deepEqual(normalizeTags(null), []);
    assert.deepEqual(normalizeTags(' Alpha,alpha， beta,,gamma '), ['Alpha', 'alpha', 'beta', 'gamma']);
    assert.deepEqual(normalizeTags([null, 'x\u0000', 'x', 'z'.repeat(30)]), ['x', 'z'.repeat(24)]);
    assert.equal(normalizeTags(Array.from({ length: 25 }, (_, i) => `tag${i}`)).length, 20);
    const db = fakeDb();
    assert.deepEqual(await setItemMeta(db, 'file', 'f', {}, 2), { success: true, changes: 0 });
    assert.deepEqual(await setItemMeta(db, 'file', 'f', { starred: true, tags: ['a', 'b'] }, 2), { success: true, changes: 1 });
    assert.deepEqual(await setItemMeta(db, 'file', 'f', { tags: [] }, 2), { success: true, changes: 1 });
    assert.equal(db.calls.run.at(-1)[1][0], null);
    assert.deepEqual(await setItemMeta(db, 'file', 'f', { starred: false }, 2), { success: true, changes: 1 });
    assert.equal(db.calls.run.at(-1)[1][0], 0);
    assert.deepEqual(await setItemMeta(db, 'folder', 'bad', { starred: 1 }, 2), { success: false, changes: 0 });
    assert.deepEqual(await setItemMeta(db, 'folder', '12', { starred: 1 }, 2), { success: true, changes: 1 });
    await assert.rejects(setItemMeta(db, 'unknown', 1, { starred: 1 }, 2), /类型错误/);
    assert.deepEqual(await markFileOpened(db, 'f', 2), { updated: true });
    assert.deepEqual(await markFileOpened(fakeDb({ run: () => ({ meta: { changes: 0 } }) }), 'f', 2), { updated: false });
    assert.equal(await setTotpSecret(db, 2, 'secret'), true);
    assert.equal(await enableTotp(db, 2, { backupCodes: null, lastStep: 1 }), true);
    const noChanges = fakeDb({ run: () => ({}) });
    assert.equal(await setTotpSecret(noChanges, 2, 'secret'), false);
    assert.equal(await enableTotp(noChanges, 2, { backupCodes: null, lastStep: 1 }), false);
    await updateTotpBackupCodes(db, 2, null);
    await updateTotpLastStep(db, 2, 3);
    assert.deepEqual(await disableTotp(db, 2), { success: true });
    assert.deepEqual(parseBackupCodes(null), []);
    assert.deepEqual(parseBackupCodes('{bad'), []);
    assert.deepEqual(parseBackupCodes('{"x":1}'), []);
    assert.deepEqual(parseBackupCodes('[1,"two"]'), ['1', 'two']);

    const rows = new Map([['3', { id: 3, name: 'leaf', parent_id: 2 }], ['2', { id: 2, name: '/', parent_id: null }], ['8', { id: 8, name: 'cycle', parent_id: 8 }]]);
    const pathDb = fakeDb({ get: (_sql, [id]) => rows.get(String(id)) || null });
    assert.deepEqual((await getFolderPath(pathDb, 3, 2)).map(folder => folder.name), ['/', 'leaf']);
    assert.equal((await getFolderPath(pathDb, 8, 2)).length, 1);
    assert.deepEqual(await getFolderPath(pathDb, 99, 2), []);
});
