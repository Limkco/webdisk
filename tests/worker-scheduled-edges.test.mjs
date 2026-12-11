import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { invalidateConfigCache } from '../src/config.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const DAY = 24 * 60 * 60 * 1000;

async function runScheduled(app, t) {
    invalidateConfigCache();
    const tasks = [];
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => errors.push(args);
    t.after(() => { console.error = originalError; });

    await worker.scheduled({ cron: '0 0 * * *' }, app.env, {
        waitUntil(promise) { tasks.push(Promise.resolve(promise)); }
    });
    await Promise.all(tasks);
    assert.equal(tasks.length, 4, 'Cron now also schedules the automatic-backup check');
    return errors;
}

test('scheduled cleanup runs without a configured storage backend', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const errors = await runScheduled(app, t);
    assert.deepEqual(errors, []);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM auth_tokens')).n, 1);
});

test('scheduled cleanup resolves old trash through its original WebDAV source', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } },
        env: { TRASH_RETENTION_DAYS: '14' }
    });
    t.after(() => app.d1.close());

    const uploaded = await app.upload([{ name: 'scheduled-trash.txt', content: 'expired' }]);
    assert.equal(uploaded.status, 200);
    const file = await app.db.get(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files WHERE fileName = ?`,
        ['scheduled-trash.txt']
    );
    assert.ok(file);
    assert.ok(dav.objects.has(`/${file.file_id}`));
    await app.db.run(
        'UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now() - 20 * DAY, file.message_id]
    );

    const errors = await runScheduled(app, t);
    assert.deepEqual(errors, []);
    assert.equal(await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', [file.message_id]).then(row => row.n), 0);
    assert.equal(dav.objects.has(`/${file.file_id}`), false);
});

test('scheduled cleanup isolates unavailable storage initialization and continues audit cleanup', async t => {
    const app = await createTestApp({ config: { storageMode: 'r2' } });
    t.after(() => app.d1.close());

    const errors = await runScheduled(app, t);
    assert.ok(errors.some(args => args[0] === '[Cron] 回收站清理/存储初始化失败:'
        && /R2 存储模式已启用/.test(args[1]?.message)));
    assert.equal(await app.db.get('SELECT COUNT(*) AS n FROM audit_logs').then(row => row.n), 0);
});

test('admin maintenance forces a full cleanup and resolves trashed objects by storage source', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());

    const uploaded = await app.upload([{ name: 'maintenance-trash.txt', content: 'expired' }]);
    assert.equal(uploaded.status, 200);
    const file = await app.db.get(
        `SELECT CAST(message_id AS TEXT) AS message_id, file_id FROM files WHERE fileName = ?`,
        ['maintenance-trash.txt']
    );
    await app.db.run(
        'UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?',
        [Date.now() - 40 * DAY, file.message_id]
    );

    const response = await app.json('/api/admin/maintenance', {});
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result, {
        tokens: true, trash: true, audit: true, metrics: true, shares: true
    });
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', [file.message_id])).n, 0);
    assert.equal(dav.objects.has(`/${file.file_id}`), false);
    assert.ok(Number(await app.kv.get('last_maintenance_at')) > 0);
});
