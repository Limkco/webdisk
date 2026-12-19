import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { invalidateConfigCache } from '../src/config.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';
import { addFile } from '../src/data.js';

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
    assert.equal(tasks.length, 5, 'Cron schedules automatic-backup and WebDAV save-recovery work');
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

test('scheduled cleanup permanently purges expired shared WebDAV trash and removes its mirror', async t => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.objects.set('/library/expired-shared.txt', Buffer.from('expired shared object'));
    t.after(() => dav.server.close());
    const app = await createTestApp({
        config: {
            storages: [{ id: 'dav-main', type: 'webdav', name: 'Remote', enabled: true,
                config: { endpoint: dav.endpoint } }],
            defaultStorageId: 'dav-main'
        },
        env: { TRASH_RETENTION_DAYS: '14' },
        users: [
            { username: 'tester', isAdmin: true, session: 'test-token' },
            { username: 'alice', session: 'alice-token' },
            { username: 'bob', session: 'bob-token' }
        ]
    });
    t.after(() => app.d1.close());

    const created = await app.json('/api/folder/create', {
        name: 'WebDAV', parentId: app.encryptId(app.accounts.tester.rootId)
    });
    assert.equal(created.status, 200);
    const folder = (await created.json()).folder;
    const mounted = await app.json('/api/admin/mount', {
        folderId: folder.id, sourceId: 'dav-main', path: '/library'
    });
    assert.equal(mounted.status, 200, await mounted.clone().text());

    const listing = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(folder.id))}?syncNow=1`);
    assert.equal(listing.status, 200, await listing.clone().text());
    const file = (await listing.json()).contents.files.find(item => item.name === 'expired-shared.txt');
    assert.ok(file);
    const trashed = await app.json('/api/delete', { files: [file.message_id] });
    assert.equal(trashed.status, 200, await trashed.clone().text());

    // A metadata-only row has no remote key; it must never authorize deleting a same-name object.
    dav.objects.set('/library/metadata-only.txt', Buffer.from('must remain untouched'));
    await addFile(app.db, {
        message_id: 'metadata-only-expired', fileName: 'metadata-only.txt', mimetype: 'text/plain',
        file_id: '', date: Date.now(), size: 0
    }, folder.id, app.accounts.tester.id, 'webdav', 'dav-main');
    const metadataTrash = await app.json('/api/delete', { files: ['metadata-only-expired'] });
    assert.equal(metadataTrash.status, 200, await metadataTrash.clone().text());
    await app.db.run('UPDATE files SET deleted_at = ? WHERE message_id IN (?, ?)',
        [Date.now() - 20 * DAY, file.message_id, 'metadata-only-expired']);
    assert.equal((await app.db.get(
        'SELECT COUNT(*) AS n FROM files WHERE fileName = ? AND is_deleted = 1', ['expired-shared.txt']
    )).n, 3, 'the shared trash entry should have one mirror for each user alias');

    const errors = await runScheduled(app, t);
    assert.deepEqual(errors, []);
    assert.equal(dav.objects.has('/library/expired-shared.txt'), false,
        'expired shared trash should permanently delete the WebDAV object');
    assert.equal(dav.requests.filter(request => request.method === 'DELETE'
        && request.url === '/library/expired-shared.txt').length, 1,
    'the shared object is deleted once, not once per alias');
    assert.equal(dav.objects.get('/library/metadata-only.txt').toString(), 'must remain untouched',
        'metadata without a remote key must not delete a same-name remote object');
    assert.equal(dav.requests.filter(request => request.method === 'DELETE'
        && request.url === '/library/metadata-only.txt').length, 0);
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id IN (?, ?)',
        [file.message_id, 'metadata-only-expired'])).n, 0, 'expired trash metadata should be removed');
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
