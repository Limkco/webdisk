import test from 'node:test';
import assert from 'node:assert/strict';
import Database from '../src/database.js';
import { createTestApp } from './helpers/test-app.mjs';

function captureConsole(method, fn) {
    const original = console[method];
    const entries = [];
    console[method] = (...args) => entries.push(args);
    return Promise.resolve().then(fn).finally(() => { console[method] = original; }).then(value => ({ value, entries }));
}

test('Database methods return D1 results, apply run wrapping, and pass query/batch errors through', async () => {
    const d1 = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async run() { if (sql === 'bad run') throw new Error('synthetic run'); return { meta: { changes: 2 }, params }; },
                        async first() { if (sql === 'bad get') throw new Error('synthetic get'); return { sql, params }; },
                        async all() {
                            if (sql === 'bad all') throw new Error('synthetic all');
                            return sql === 'empty results' ? {} : { results: [{ sql, params }] };
                        }
                    };
                }
            };
        },
        async batch(statements) {
            if (statements === 'bad batch') throw new Error('synthetic batch');
            return statements;
        }
    };
    const db = new Database(d1);
    assert.deepEqual(await db.run('ok run', [1]), { meta: { changes: 2 }, params: [1] });
    assert.deepEqual(await db.get('ok get', [2]), { sql: 'ok get', params: [2] });
    assert.deepEqual(await db.all('ok all', [3]), [{ sql: 'ok all', params: [3] }]);
    assert.deepEqual(await db.all('empty results'), []);
    assert.deepEqual(await db.batch(['statement']), ['statement']);

    const logged = await captureConsole('error', async () => {
        await assert.rejects(db.run('bad run'), /数据库操作失败: synthetic run/);
        await assert.rejects(db.get('bad get'), /synthetic get/);
        await assert.rejects(db.all('bad all'), /synthetic all/);
        await assert.rejects(db.batch('bad batch'), /synthetic batch/);
    });
    assert.equal(logged.entries.length, 4, 'each D1 adapter failure is logged once');
    assert.match(logged.entries[0][0], /SQL 执行错误/);
    assert.match(logged.entries[1][0], /SQL 查询错误 \(get\)/);
    assert.match(logged.entries[2][0], /SQL 查询错误 \(all\)/);
    assert.match(logged.entries[3][0], /批量操作失败/);
});

test('opt-in D1 diagnostics aggregate rows_read and never log bound parameter values', async () => {
    const secret = 'private-session-token';
    const d1 = {
        prepare(sql) {
            return {
                bind(...params) {
                    return {
                        async all() {
                            return {
                                results: [{ id: 1 }],
                                meta: { rows_read: 41, duration: 2.5 }
                            };
                        },
                        async first() { return { id: 1, sql, params }; },
                        async run() { return { meta: { changes: 1 } }; }
                    };
                }
            };
        }
    };
    const db = new Database(d1, { enabled: true, method: 'GET', route: '/api/folder' });
    await db.all('SELECT id FROM files WHERE user_id = ?', [secret]);
    await db.get('SELECT id FROM auth_tokens WHERE token = ?', [secret]);
    const logged = await captureConsole('log', async () => db.flushDiagnostics());
    assert.equal(logged.entries.length, 1);
    assert.equal(logged.entries[0][0], '[D1_DIAGNOSTICS]');
    const summary = JSON.parse(logged.entries[0][1]);
    assert.equal(summary.method, 'GET');
    assert.equal(summary.route, '/api/folder');
    assert.equal(summary.queryCount, 2);
    assert.equal(summary.knownRowsRead, 41);
    assert.equal(summary.rowsReadCalls, 1);
    assert.equal(summary.unknownReadCalls, 1, 'first() does not expose D1 result metadata');
    assert.equal(JSON.stringify(summary).includes(secret), false, 'bound values are never logged');

    const quiet = await captureConsole('log', async () => {
        const uninstrumented = new Database(d1);
        await uninstrumented.all('SELECT 1');
        uninstrumented.flushDiagnostics();
    });
    assert.equal(quiet.entries.length, 0, 'diagnostics stay silent unless explicitly enabled');
});

test('Worker emits per-route D1 diagnostics only when explicitly enabled', async t => {
    const app = await createTestApp({ config: {}, env: { D1_READ_DIAGNOSTICS: '1' } });
    t.after(() => app.d1.close());
    const endpoint = `/api/folder/${encodeURIComponent(app.encryptId(app.accounts.tester.rootId))}`;
    const logged = await captureConsole('log', async () => {
        const response = await app.request(endpoint);
        assert.equal(response.status, 200, await response.clone().text());
    });
    const diagnostic = logged.entries.find(args => args[0] === '[D1_DIAGNOSTICS]');
    assert.ok(diagnostic, 'a summary is emitted at the end of the request');
    const summary = JSON.parse(diagnostic[1]);
    assert.equal(summary.method, 'GET');
    assert.equal(summary.route, '/api/folder');
    assert.ok(summary.queryCount > 0);
    assert.equal(JSON.stringify(summary).includes('test-token'), false, 'the session cookie is not logged');
});

test('legacy share columns migrate into the shares table once and are cleared', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const expiry = Date.now() + 60_000;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, user_id, folder_id, share_token, share_password, share_expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ['legacy-file', 'legacy.txt', 'remote-file', userId, rootId, 'file-token', 'hash-file', expiry]
    );
    await app.db.run(
        `INSERT INTO folders (name, parent_id, user_id, share_token, share_password, share_expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ['Legacy Folder', rootId, userId, 'folder-token', 'hash-folder', expiry]
    );

    const db = new Database(app.d1);
    await db.initDB({ silent: true });
    const migrated = await db.all('SELECT token, item_type, item_id, user_id, password, expires_at FROM shares ORDER BY token');
    assert.deepEqual(migrated.map(row => [row.token, row.item_type, row.item_id, row.password]), [
        ['file-token', 'file', 'legacy-file', 'hash-file'],
        ['folder-token', 'folder', String((await db.get("SELECT id FROM folders WHERE name = 'Legacy Folder' AND user_id = ?", [userId])).id), 'hash-folder']
    ]);
    assert.ok(migrated.every(row => row.expires_at === expiry));
    assert.deepEqual(await db.all('SELECT share_token, share_password, share_expires_at FROM files WHERE message_id = ?', ['legacy-file']), [
        { share_token: null, share_password: null, share_expires_at: null }
    ]);
    const folder = await db.get('SELECT share_token, share_password, share_expires_at FROM folders WHERE name = ?', ['Legacy Folder']);
    assert.deepEqual(folder, { share_token: null, share_password: null, share_expires_at: null });

    await db.initDB({ silent: true });
    assert.equal((await db.all('SELECT token FROM shares')).length, 2, 'rerunning migration does not recreate cleared shares');
});

test('schema migration tolerates unsupported PRAGMA, duplicate alters, and optional legacy migration failures', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    app.d1.exec(`CREATE TABLE mount_shares (
        owner_folder_id INTEGER, owner_user_id INTEGER, shared_user_id INTEGER,
        shared_folder_id INTEGER, created_at INTEGER
    )`);
    const db = new Database(app.d1);
    const originalAll = db.all.bind(db);
    const originalRun = db.run.bind(db);
    db.all = async (sql, params) => {
        if (sql.startsWith('PRAGMA table_info')) throw new Error('PRAGMA unavailable');
        if (sql.includes('SELECT owner_folder_id')) throw new Error('legacy mount table is unreadable');
        if (sql.includes('SELECT share_token, CAST(message_id')) throw new Error('legacy share table is unreadable');
        return originalAll(sql, params);
    };
    let injectedAlter = false;
    let injectedIndex = false;
    db.run = async (sql, params) => {
        if (!injectedAlter && sql.startsWith('ALTER TABLE files ADD COLUMN tg_message_id')) {
            injectedAlter = true;
            throw new Error('synthetic migration failure');
        }
        if (!injectedIndex && sql.startsWith('CREATE INDEX IF NOT EXISTS idx_files_folder')) {
            injectedIndex = true;
            throw new Error('synthetic index failure');
        }
        return originalRun(sql, params);
    };
    const warnings = await captureConsole('warn', () => captureConsole('error', () => db.initDB({ silent: true })));
    assert.equal(injectedAlter, true);
    assert.equal(injectedIndex, true);
    const messages = warnings.entries.map(args => args[0]);
    assert.ok(messages.some(message => String(message).includes('Migration Warning (files.tg_message_id)')));
    assert.ok(messages.some(message => String(message).includes('Migration Warning (legacy mount shares)')));
    assert.ok(messages.some(message => String(message).includes('Migration Warning (legacy shares)')));
    assert.ok(messages.some(message => String(message).includes('Index creation failed')));
    assert.ok(warnings.value.entries.length >= 1, 'duplicate ALTER errors are logged by the D1 adapter but migration continues');
});
