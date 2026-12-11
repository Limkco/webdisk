import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';
import {
    addFile, batchRename, checkRestoreConflicts, createFolder, ensureGlobalMountAliasesForAllUsers,
    moveItems, restoreItems, softDeleteItems
} from '../src/data.js';

const storage = { async remove() {} };
const makeFile = (messageId, fileName) => ({
    message_id: messageId,
    fileName,
    mimetype: 'text/plain',
    file_id: `objects/${messageId}`,
    thumb_file_id: null,
    tg_message_id: null,
    date: Date.now(),
    size: 1
});
const add = (db, userId, folderId, messageId, fileName) => addFile(
    db, makeFile(messageId, fileName), folderId, userId, 'webdav', null
);

function proxyDb(db, hooks = {}) {
    return {
        get(sql, params) {
            return hooks.get ? hooks.get(sql, params, db) : db.get(sql, params);
        },
        all(sql, params) {
            return hooks.all ? hooks.all(sql, params, db) : db.all(sql, params);
        },
        run(sql, params) {
            return hooks.run ? hooks.run(sql, params, db) : db.run(sql, params);
        }
    };
}

test('ensureGlobalMountAliasesForAllUsers handles empty and populated user lists', async () => {
    let users = [];
    const db = {
        async all(sql) {
            if (sql === 'SELECT id FROM users ORDER BY id') return users;
            return [];
        },
        async get() { return null; },
        async run() { return { meta: { changes: 0 } }; }
    };
    assert.equal(await ensureGlobalMountAliasesForAllUsers(db), 0);
    users = [{ id: 1 }, { id: 2 }];
    assert.equal(await ensureGlobalMountAliasesForAllUsers(db), 0);
});

test('moveItems covers multi-source defaults, preflight races, and locked-folder override', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const config = {
        defaultStorageId: 'source-a',
        storages: [{ id: 'source-a', type: 's3', name: 'Primary', config: {} }]
    };

    assert.deepEqual(await moveItems(db, storage, [], [], rootId, userId, 'rename', { config }), { success: true });

    const offTarget = await createFolder(db, 'Offline target', rootId, userId, 'source-offline');
    await add(db, userId, rootId, 'default-fallback-file', 'fallback.txt');
    const disabledConfig = {
        storages: [{ id: 'source-offline', type: 's3', name: 'Offline', enabled: false, config: {} }]
    };
    await assert.rejects(
        moveItems(db, storage, ['default-fallback-file'], [], offTarget.id, userId, 'rename', { config: disabledConfig }),
        error => {
            assert.match(error.message, /不能跨存储源移动/);
            assert.match(error.message, /默认源/);
            return true;
        }
    );

    const preflightSource = await createFolder(db, 'Preflight source', rootId, userId);
    const preflightTarget = await createFolder(db, 'Preflight target', rootId, userId);
    const missingDuringPreflight = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT id, name, parent_id, storage_id, mount_source_id FROM folders WHERE id = ?')
                && Number(params[0]) === preflightSource.id) return null;
            return base.get(sql, params);
        }
    });
    assert.deepEqual(
        await moveItems(missingDuringPreflight, storage, [], [preflightSource.id], preflightTarget.id, userId, 'rename', { config }),
        { success: true }
    );
    assert.equal((await db.get('SELECT parent_id FROM folders WHERE id = ?', [preflightSource.id])).parent_id, preflightTarget.id);

    const racedSource = await createFolder(db, 'Raced source', rootId, userId);
    const missingDuringMove = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT name, id, password, parent_id FROM folders WHERE id = ?')
                && Number(params[0]) === racedSource.id) return null;
            return base.get(sql, params);
        }
    });
    await assert.rejects(
        moveItems(missingDuringMove, storage, [], [racedSource.id], preflightTarget.id, userId, 'rename', { config }),
        /文件夹不存在或无权访问/
    );

    const lockedSource = await createFolder(db, 'Locked move source', rootId, userId);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', lockedSource.id]);
    const openTarget = await createFolder(db, 'Open move target', rootId, userId);
    assert.deepEqual(
        await moveItems(db, storage, [], [lockedSource.id], openTarget.id, userId, 'rename', { allowLocked: true }),
        { success: true }
    );
    assert.equal((await db.get('SELECT parent_id FROM folders WHERE id = ?', [lockedSource.id])).parent_id, openTarget.id);
});

test('recursive move merging handles self/cyclic IDs and propagates backend failures', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;
    const left = await createFolder(db, 'Left', rootId, userId);
    const right = await createFolder(db, 'Right', rootId, userId);

    const sameSource = await createFolder(db, 'Self merge', left.id, userId);
    const sameTarget = await createFolder(db, 'Self target', right.id, userId);
    const selfMergeDb = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT id, name FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL')
                && Number(params[0]) === sameTarget.id) {
                return { id: sameSource.id, name: 'Self merge' };
            }
            return base.get(sql, params);
        }
    });
    assert.deepEqual(await moveItems(selfMergeDb, storage, [], [sameSource.id], sameTarget.id, userId, 'overwrite'), { success: true });
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [sameSource.id])).n, 0);

    const uniqueFolder = await createFolder(db, 'Unique failure', left.id, userId);
    const uniqueFailure = proxyDb(db, {
        run(sql, params, base) {
            if (sql.startsWith('UPDATE folders SET parent_id = ?') && Number(params[1]) === uniqueFolder.id) {
                throw new Error('UNIQUE simulated');
            }
            return base.run(sql, params);
        }
    });
    await assert.rejects(moveItems(uniqueFailure, storage, [], [uniqueFolder.id], right.id, userId), /UNIQUE simulated/);

    const sourceFiles = await createFolder(db, 'Merge file error', left.id, userId);
    const targetFiles = await createFolder(db, 'Merge file error', right.id, userId);
    await add(db, userId, sourceFiles.id, 'merge-file-write-failure', 'free.txt');
    const fileWriteFailure = proxyDb(db, {
        run(sql, params, base) {
            if (sql.startsWith('UPDATE files SET folder_id = ?') && params[1] === 'merge-file-write-failure') {
                return Promise.reject(new Error('file backend unavailable'));
            }
            return base.run(sql, params);
        }
    });
    await assert.rejects(
        moveItems(fileWriteFailure, storage, [], [sourceFiles.id], right.id, userId, 'overwrite'),
        /file backend unavailable/
    );

    const sourceFolders = await createFolder(db, 'Merge folder error', left.id, userId);
    await createFolder(db, 'Merge folder error', right.id, userId);
    const childToMove = await createFolder(db, 'Unmatched child', sourceFolders.id, userId);
    let failedFolderWrites = 0;
    const folderWriteFailure = proxyDb(db, {
        run(sql, params, base) {
            if (sql.startsWith('UPDATE folders SET parent_id = ?') && Number(params[1]) === childToMove.id) {
                failedFolderWrites++;
                return Promise.reject(new Error('folder backend unavailable'));
            }
            return base.run(sql, params);
        }
    });
    await assert.rejects(
        moveItems(folderWriteFailure, storage, [], [sourceFolders.id], right.id, userId, 'overwrite'),
        /folder backend unavailable/
    );
    assert.equal(failedFolderWrites, 1, 'the child-folder merge write is the failing operation');

    const sourceCycle = await createFolder(db, 'Merge cycle', left.id, userId);
    const targetCycle = await createFolder(db, 'Merge cycle', right.id, userId);
    const sourceLoop = await createFolder(db, 'Loop', sourceCycle.id, userId);
    const targetLoop = await createFolder(db, 'Loop', targetCycle.id, userId);
    const cyclicMerge = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL')
                && Number(params[0]) === targetLoop.id && params[1] === 'Loop') {
                return { id: targetLoop.id };
            }
            return base.get(sql, params);
        },
        all(sql, params, base) {
            if (sql.startsWith('SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ? AND deleted_at IS NULL')
                && Number(params[0]) === sourceLoop.id) {
                return [{ id: sourceLoop.id, name: 'Loop' }];
            }
            return base.all(sql, params);
        }
    });
    await assert.rejects(
        moveItems(cyclicMerge, storage, [], [sourceCycle.id], right.id, userId, 'overwrite'),
        /目录结构存在循环，无法继续合并/
    );
});

test('restore edge paths cover missing roots, recursive cycles, and non-unique write errors', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const db = app.db;

    assert.deepEqual(await checkRestoreConflicts({ async get() { return null; } }, [], [], userId), []);

    const selfRestore = await createFolder(db, 'Self restore', rootId, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), selfRestore.id]);
    const selfRestoreDb = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT id, name FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL')
                && Number(params[0]) === rootId) {
                return { id: selfRestore.id, name: 'Self restore' };
            }
            return base.get(sql, params);
        }
    });
    assert.deepEqual(await restoreItems(selfRestoreDb, storage, [], [selfRestore.id], userId, 'overwrite'), { success: true });
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM folders WHERE id = ?', [selfRestore.id])).n, 0);

    const staleParent = await createFolder(db, 'Restore stale parent', rootId, userId);
    const cycleSource = await createFolder(db, 'Cycle restore', staleParent.id, userId);
    const cycleTarget = await createFolder(db, 'Cycle restore', rootId, userId);
    const cycleSourceChild = await createFolder(db, 'Loop child', cycleSource.id, userId);
    const cycleTargetChild = await createFolder(db, 'Loop child', cycleTarget.id, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?)', [Date.now(), staleParent.id, cycleSource.id]);
    const cyclicRestore = proxyDb(db, {
        get(sql, params, base) {
            if (sql.startsWith('SELECT id FROM folders WHERE parent_id = ? AND name = ? AND user_id = ? AND deleted_at IS NULL')
                && Number(params[0]) === cycleTargetChild.id && params[1] === 'Loop child') {
                return { id: cycleTargetChild.id };
            }
            return base.get(sql, params);
        },
        all(sql, params, base) {
            if (sql.startsWith('SELECT id, name FROM folders WHERE parent_id = ? AND user_id = ?')
                && Number(params[0]) === cycleSourceChild.id) {
                return [{ id: cycleSourceChild.id, name: 'Loop child' }];
            }
            return base.all(sql, params);
        }
    });
    await assert.rejects(
        restoreItems(cyclicRestore, storage, [], [cycleSource.id], userId, 'overwrite'),
        /目录结构存在循环，无法继续还原/
    );

    const failedFolder = await createFolder(db, 'Restore write failure', rootId, userId);
    await db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), failedFolder.id]);
    const folderWriteFailure = proxyDb(db, {
        run(sql, params, base) {
            if (sql.startsWith('UPDATE folders SET parent_id = ?, is_deleted = 0, deleted_at = NULL')) {
                throw new Error('restore folder backend unavailable');
            }
            return base.run(sql, params);
        }
    });
    await assert.rejects(restoreItems(folderWriteFailure, storage, [], [failedFolder.id], userId), /restore folder backend unavailable/);

    await add(db, userId, rootId, 'restore-file-write-failure', 'restore-error.txt');
    await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'restore-file-write-failure']);
    const fileWriteFailure = proxyDb(db, {
        run(sql, params, base) {
            if (sql.startsWith('UPDATE files SET folder_id = ?, is_deleted = 0, deleted_at = NULL')) {
                throw new Error('restore file backend unavailable');
            }
            return base.run(sql, params);
        }
    });
    await assert.rejects(restoreItems(fileWriteFailure, storage, ['restore-file-write-failure'], [], userId), /restore file backend unavailable/);
});

test('restore cycle guards tolerate zero IDs and cyclic child lists', async () => {
    const zeroIdDb = {
        async get(sql, params) {
            if (sql.startsWith('SELECT id, name, parent_id FROM folders WHERE id = ?') && Number(params[0]) === 0) {
                return { id: 0, name: 'Zero folder', parent_id: null };
            }
            if (sql.includes('parent_id IS NULL')) return { id: 1 };
            return null;
        },
        async all() { return []; },
        async run() { return { meta: { changes: 1 } }; }
    };
    assert.deepEqual(await restoreItems(zeroIdDb, storage, [], [0], 9), { success: true });

    const cyclicDb = {
        async get(sql, params) {
            if (sql.startsWith('SELECT id, name, parent_id FROM folders WHERE id = ?')) {
                return { id: 5, name: 'Restored root', parent_id: 1 };
            }
            if (sql.startsWith('SELECT is_deleted FROM folders WHERE id = ?')) return { is_deleted: 0 };
            return null;
        },
        async all(sql, params) {
            if (sql.startsWith('SELECT id FROM folders WHERE parent_id = ? AND user_id = ?')) {
                return Number(params[0]) === 5 ? [{ id: 6 }] : [{ id: 5 }];
            }
            return [];
        },
        async run() { return { meta: { changes: 1 } }; }
    };
    assert.deepEqual(await restoreItems(cyclicDb, storage, [], [5], 9), { success: true });
});

test('soft-delete skips path checks for parentless file rows and batchRename uses its fallback message', async () => {
    const parentlessDb = {
        async get() { return null; },
        async all(sql) {
            if (sql.includes('FROM files fi JOIN folder_status')) {
                return [{ message_id: 'orphan-file', fileName: 'orphan.txt', folder_id: null }];
            }
            if (sql.startsWith('SELECT fileName, folder_id FROM files')) {
                return [{ fileName: 'orphan.txt', folder_id: null }];
            }
            return [];
        },
        async run() { return { meta: { changes: 1 } }; }
    };
    assert.deepEqual(await softDeleteItems(parentlessDb, ['orphan-file'], [], 9), { success: true });

    const blankErrorDb = {
        async get() { throw new Error(''); },
        async all() { return []; },
        async run() { return { meta: { changes: 1 } }; }
    };
    const [result] = await batchRename(blankErrorDb, storage, [
        { id: 'blank-error', type: 'file', name: 'valid.txt' }
    ], 9);
    assert.deepEqual(result, {
        id: 'blank-error', type: 'file', success: false, message: '重命名失败'
    });
});
