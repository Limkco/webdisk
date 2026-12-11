import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { addVersion } from '../src/versions.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const AUTH = { Authorization: `Basic ${Buffer.from('tester:password123').toString('base64')}` };
const dav = (app, path, init = {}) => app.request(path, {
    ...init,
    headers: { ...AUTH, ...(init.headers || {}) }
});

async function addMount(app, name, sourceId, mountPath) {
    const { id: userId, rootId } = app.accounts.tester;
    const folder = await createFolder(app.db, name, rootId, userId, sourceId);
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        [sourceId, mountPath, sourceId, folder.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [folder.id, userId, userId, folder.id, Date.now()]
    );
    return folder;
}

function file(db, { userId, folderId, messageId, name, key, size = 1, storageId = null, storageType = 'webdav', mimetype = 'text/plain' }) {
    return addFile(db, {
        message_id: messageId,
        fileName: name,
        mimetype,
        file_id: key,
        thumb_file_id: null,
        tg_message_id: null,
        date: Date.now(),
        size
    }, folderId, userId, storageType, storageId);
}

test('COPY falls back across storage instances, handles empty files, and enforces the destination source quota', async t => {
    const source = await startFakeWebDAV();
    const target = await startFakeWebDAV();
    t.after(() => source.server.close());
    t.after(() => target.server.close());
    source.objects.set('/source/guide.txt', Buffer.from('four'));
    const app = await createTestApp({
        config: {
            defaultStorageId: 'target',
            storages: [
                { id: 'source', type: 'webdav', name: 'Source', enabled: true, config: { endpoint: source.endpoint } },
                { id: 'target', type: 'webdav', name: 'Target', enabled: true, quotaBytes: 100, config: { endpoint: target.endpoint } }
            ]
        },
        users: [{ username: 'tester', password: 'password123', isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    await file(app.db, { userId, folderId: rootId, messageId: 'cross-source', name: 'source.txt', key: 'source/guide.txt', size: 4, storageId: 'source' });
    await file(app.db, { userId, folderId: rootId, messageId: 'empty-source', name: 'empty-source.txt', key: '', size: 0, storageId: 'source' });

    const downloaded = await dav(app, '/dav/source.txt');
    assert.equal(downloaded.status, 200);
    assert.equal(await downloaded.text(), 'four');
    const head = await dav(app, '/dav/source.txt', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('content-type'), 'text/plain');
    assert.match(head.headers.get('etag') || '', /^W\/"cross-source-/);

    const copied = await dav(app, '/dav/source.txt', {
        method: 'COPY', headers: { Destination: '/dav/cross-copy.txt' }
    });
    assert.equal(copied.status, 201);
    assert.equal(target.objects.size, 1);
    assert.equal([...target.objects.values()][0].toString(), 'four');
    const copiedRow = await app.db.get('SELECT file_id, storage_id, size FROM files WHERE fileName = ?', ['cross-copy.txt']);
    assert.equal(copiedRow.storage_id, 'target');
    assert.equal(copiedRow.size, 4);

    const emptyCopy = await dav(app, '/dav/empty-source.txt', {
        method: 'COPY', headers: { Destination: '/dav/empty-copy.txt' }
    });
    assert.equal(emptyCopy.status, 201);
    assert.equal((await app.db.get('SELECT file_id, size FROM files WHERE fileName = ?', ['empty-copy.txt'])).file_id, '');
    assert.equal(target.objects.size, 1, 'copying a zero-byte row does not create a remote object');

    source.failNext('GET', '/source/guide.txt', 503);
    const failedCopy = await dav(app, '/dav/source.txt', {
        method: 'COPY', headers: { Destination: '/dav/failed-copy.txt' }
    });
    assert.equal(failedCopy.status, 500, 'a cross-storage download failure is surfaced as COPY failure');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['failed-copy.txt'])).n, 0);

    await app.kv.put('config', JSON.stringify({
        defaultStorageId: 'target',
        storages: [
            { id: 'source', type: 'webdav', name: 'Source', enabled: true, config: { endpoint: source.endpoint } },
            { id: 'target', type: 'webdav', name: 'Target', enabled: true, quotaBytes: 6, config: { endpoint: target.endpoint } }
        ]
    }));
    const quotaFailure = await dav(app, '/dav/source.txt', {
        method: 'COPY', headers: { Destination: '/dav/over-quota-copy.txt' }
    });
    assert.equal(quotaFailure.status, 507, 'the default destination source quota includes its existing copy');
});

test('missing storage configuration is reported for reads and COPY rather than throwing', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    await file(app.db, { userId, folderId: rootId, messageId: 'unconfigured', name: 'unconfigured.txt', key: 'missing/object', storageType: 'not-configured' });

    assert.equal((await dav(app, '/dav/unconfigured.txt')).status, 500);
    const copy = await dav(app, '/dav/unconfigured.txt', {
        method: 'COPY', headers: { Destination: '/dav/unconfigured-copy.txt' }
    });
    assert.equal(copy.status, 500);
});

test('remote DAV write failures map to their method-specific errors without committing mirror changes', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    remote.directories.add('/library');
    remote.objects.set('/library/seed.txt', Buffer.from('seed'));
    const app = await createTestApp({
        config: {
            defaultStorageId: 'remote',
            storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
                config: { endpoint: remote.endpoint } }]
        },
        users: [{ username: 'tester', password: 'password123', isAdmin: false,
            permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true } }]
    });
    t.after(() => app.d1.close());
    const mount = await addMount(app, 'Mount', 'remote', '/library');
    const existingFile = await file(app.db, {
        userId: app.accounts.tester.id,
        folderId: mount.id,
        messageId: 'mounted-seed', name: 'seed.txt', key: 'library/seed.txt', size: 4, storageId: 'remote'
    });
    assert.ok(existingFile);

    const originalFetch = globalThis.fetch;
    let failedMethod = null;
    let failedMessage = 'remote unavailable';
    globalThis.fetch = async (input, init = {}) => {
        if (String(init.method || 'GET').toUpperCase() === failedMethod) throw new Error(failedMessage);
        return originalFetch(input, init);
    };
    try {
        failedMethod = 'PUT';
        assert.equal((await dav(app, '/dav/Mount/put-fails.txt', { method: 'PUT', body: 'x' })).status, 500);

        failedMethod = 'MKCOL';
        assert.equal((await dav(app, '/dav/Mount/mkcol-fails', { method: 'MKCOL' })).status, 409);
        failedMessage = '目录已存在';
        assert.equal((await dav(app, '/dav/Mount/mkcol-already-exists', { method: 'MKCOL' })).status, 405);
        failedMessage = 'remote unavailable';

        failedMethod = 'DELETE';
        assert.equal((await dav(app, '/dav/Mount/seed.txt', { method: 'DELETE' })).status, 502);
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE message_id = ?', ['mounted-seed'])).n, 1);

        failedMethod = 'MOVE';
        assert.equal((await dav(app, '/dav/Mount/seed.txt', {
            method: 'MOVE', headers: { Destination: '/dav/Mount/moved.txt' }
        })).status, 502);

        failedMethod = 'COPY';
        assert.equal((await dav(app, '/dav/Mount/seed.txt', {
            method: 'COPY', headers: { Destination: '/dav/Mount/copied.txt' }
        })).status, 502);
    } finally {
        globalThis.fetch = originalFetch;
    }

    const versionKey = '.webdisk-versions/seed-version';
    remote.objects.set(`/${versionKey}`, Buffer.from('old version'));
    await addVersion(app.db, {
        messageId: 'mounted-seed',
        userId: app.accounts.tester.id,
        fileId: versionKey,
        storageType: 'webdav',
        storageId: 'remote',
        size: 12
    });
    const successfulDelete = await dav(app, '/dav/Mount/seed.txt', { method: 'DELETE' });
    assert.equal(successfulDelete.status, 204);
    assert.equal(remote.objects.has(`/${versionKey}`), false,
        'purging a mirrored file resolves and removes versions from their original storage source');
    assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM file_versions WHERE message_id = ?', ['mounted-seed'])).n, 0);
});

test('a failed asynchronous old-object cleanup is logged without changing the successful PUT response', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: remote.endpoint } } });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    await file(app.db, { userId, folderId: rootId, messageId: 'replace-me', name: 'replace.txt', key: 'old-object', size: 3 });
    await app.db.run('UPDATE files SET thumb_file_id = ? WHERE message_id = ?', ['old-thumb', 'replace-me']);
    remote.objects.set('/old-object', Buffer.from('old'));
    remote.objects.set('/old-thumb', Buffer.from('thumb'));

    const originalFetch = globalThis.fetch;
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    globalThis.fetch = async (input, init = {}) => {
        if (String(init.method || 'GET').toUpperCase() === 'DELETE') throw new Error('cleanup unavailable');
        return originalFetch(input, init);
    };
    try {
        const response = await dav(app, '/dav/replace.txt', { method: 'PUT', body: 'replacement' });
        assert.equal(response.status, 204);
        await app.settle();
        assert.equal((await app.db.get('SELECT size FROM files WHERE message_id = ?', ['replace-me'])).size, 11);
        assert.ok(warnings.some(([message]) => String(message).includes('回收旧对象失败')));
    } finally {
        globalThis.fetch = originalFetch;
        console.warn = originalWarn;
    }
});
