import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const auth = username => ({ Authorization: `Basic ${Buffer.from(`${username}:password123`).toString('base64')}` });
async function setup(t) {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } } });
    t.after(() => app.d1.close());
    return { app, webdav };
}
const dav = (app, path, init = {}) => app.request(path, {
    ...init,
    headers: { ...auth('tester'), ...(init.headers || {}) }
});
const add = (db, userId, folderId, id, name, key, size = 1) => addFile(db, {
    message_id: id, fileName: name, mimetype: 'text/plain', file_id: key,
    thumb_file_id: null, tg_message_id: null, date: Date.now(), size
}, folderId, userId, 'webdav');

test('Basic authentication rejects malformed/oversized credentials, tolerates KV outages, and rate-limits failures', async t => {
    const { app } = await setup(t);
    const invalid = [
        'Basic %%%',
        `Basic ${Buffer.from('no-colon').toString('base64')}`,
        `Basic ${Buffer.from(':password').toString('base64')}`,
        `Basic ${Buffer.from('tester:').toString('base64')}`,
        `Basic ${Buffer.from(`${'u'.repeat(65)}:password`).toString('base64')}`,
        `Basic ${Buffer.from(`tester:${'p'.repeat(257)}`).toString('base64')}`
    ];
    for (const authorization of invalid) {
        const response = await app.anonymous('/dav/', { method: 'PROPFIND', headers: { Authorization: authorization } });
        assert.equal(response.status, 401);
    }

    const originalGet = app.kv.get.bind(app.kv);
    const originalPut = app.kv.put.bind(app.kv);
    app.kv.get = async (key, options) => {
        if (key.startsWith('dav_auth:')) throw new Error('cache unavailable');
        return originalGet(key, options);
    };
    app.kv.put = async (key, value, options) => {
        if (key.startsWith('dav_auth:')) throw new Error('cache unavailable');
        return originalPut(key, value, options);
    };
    const validDespiteKv = await app.anonymous('/dav/', { method: 'PROPFIND', headers: auth('tester') });
    assert.equal(validDespiteKv.status, 207);

    await app.db.run('UPDATE users SET is_disabled = 1 WHERE username = ?', ['tester']);
    const disabledCacheHit = await app.anonymous('/dav/', { method: 'PROPFIND', headers: auth('tester') });
    assert.equal(disabledCacheHit.status, 401);

    const rateIp = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    for (let attempt = 0; attempt < 20; attempt++) {
        const response = await app.anonymous('/dav/', {
            method: 'PROPFIND',
            headers: { Authorization: 'Basic %%%', 'CF-Connecting-IP': rateIp }
        });
        assert.equal(response.status, 401);
    }
    const limited = await app.anonymous('/dav/', {
        method: 'PROPFIND',
        headers: { Authorization: 'Basic %%%', 'CF-Connecting-IP': rateIp }
    });
    assert.equal(limited.status, 429);
});

test('WebDAV account authentication accepts blank and unlimited regular-user passwords but enforces the admin minimum', async t => {
    const webdav = await startFakeWebDAV();
    t.after(() => webdav.server.close());
    const app = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: webdav.endpoint } },
        users: [
            { username: 'admin', password: 'admin-password', isAdmin: true, session: 'admin-token' },
            { username: 'short-admin', password: 'short', isAdmin: true },
            { username: 'blank-user', password: '', isAdmin: false },
            { username: 'long-user', password: 'p'.repeat(300), isAdmin: false }
        ]
    });
    t.after(() => app.d1.close());

    const requestWithPassword = (username, password) => app.anonymous('/dav/', {
        method: 'PROPFIND',
        headers: {
            Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
            'CF-Connecting-IP': `198.51.100.${Math.floor(Math.random() * 200) + 1}`
        }
    });

    assert.equal((await requestWithPassword('blank-user', '')).status, 207,
        '普通用户空密码应可用于 WebDAV Basic 认证');
    assert.equal((await requestWithPassword('long-user', 'p'.repeat(300))).status, 207,
        '超过 256 个字符的密码应可用于 WebDAV Basic 认证');
    assert.equal((await requestWithPassword('long-user', `${'p'.repeat(300)}x`)).status, 401,
        '长密码的末尾字符必须参与验证');
    assert.equal((await requestWithPassword('admin', '')).status, 401,
        '管理员空密码必须被拒绝');
    assert.equal((await requestWithPassword('short-admin', 'short')).status, 401,
        '管理员少于 6 位的密码必须被拒绝');
    assert.equal((await requestWithPassword('admin', 'admin-password')).status, 207);

    const oldLongPassword = 'p'.repeat(300);
    assert.equal((await requestWithPassword('long-user', oldLongPassword)).status, 207);
    const newLongPassword = 'q'.repeat(300);
    const changed = await app.request('/api/admin/change-password', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: 'remember_me=admin-token'
        },
        body: JSON.stringify({ userId: app.accounts['long-user'].id, newPassword: newLongPassword })
    });
    assert.equal(changed.status, 200);
    assert.equal((await requestWithPassword('long-user', oldLongPassword)).status, 401,
        'cached Basic credentials must stop working immediately after a password change');
    assert.equal((await requestWithPassword('long-user', newLongPassword)).status, 207);
});

test('DAV edge routes cover collection/file responses, malformed targets, preconditions, and type guards', async t => {
    const { app, webdav } = await setup(t);
    const { id: userId, rootId } = app.accounts.tester;
    const folder = await createFolder(app.db, 'Folder', rootId, userId);
    await add(app.db, userId, rootId, 'empty-dav-file', 'empty.bin', '', 0);
    await add(app.db, userId, rootId, 'broken-dav-file', 'broken.txt', 'objects/broken.txt', 3);
    await add(app.db, userId, rootId, 'move-source-file', 'move-source.txt', 'objects/move-source.txt', 4);
    await add(app.db, userId, rootId, 'move-target-file', 'move-target.txt', 'objects/move-target.txt', 4);
    webdav.objects.set('/objects/broken.txt', Buffer.from('bad'));
    webdav.objects.set('/objects/move-source.txt', Buffer.from('from'));
    webdav.objects.set('/objects/move-target.txt', Buffer.from('into'));

    const headEmpty = await dav(app, '/dav/empty.bin', { method: 'HEAD' });
    assert.equal(headEmpty.status, 200);
    assert.equal(headEmpty.headers.get('content-length'), '0');
    assert.equal(await headEmpty.text(), '');
    const emptyGet = await dav(app, '/dav/empty.bin');
    assert.equal(emptyGet.status, 200);
    assert.equal(await emptyGet.text(), '');
    const fileProps = await dav(app, '/dav/empty.bin', { method: 'PROPFIND', headers: { Depth: '0' } });
    assert.equal(fileProps.status, 207);
    assert.match(await fileProps.text(), /empty\.bin/);

    const collection = await dav(app, '/dav/', { method: 'GET' });
    assert.equal(collection.status, 200);
    assert.match(await collection.text(), /empty\.bin/);
    const headCollection = await dav(app, '/dav/', { method: 'HEAD' });
    assert.equal(headCollection.status, 200);
    assert.equal(await headCollection.text(), '');
    webdav.failNext('GET', '/objects/broken.txt', 503);
    const failedDownload = await dav(app, '/dav/broken.txt');
    assert.equal(failedDownload.status, 500);
    const recoveredDownload = await dav(app, '/dav/broken.txt');
    assert.equal(recoveredDownload.status, 200);
    assert.equal(await recoveredDownload.text(), 'bad');

    assert.equal((await dav(app, '/dav/', { method: 'PUT', body: 'x' })).status, 405);
    assert.equal((await dav(app, '/dav/%3Fbad-name', { method: 'PUT', body: 'x' })).status, 400);
    assert.equal((await dav(app, '/dav/missing-parent/new.txt', { method: 'PUT', body: 'x' })).status, 409);
    assert.equal((await dav(app, '/dav/missing-parent/child', { method: 'MKCOL' })).status, 409);
    assert.equal((await dav(app, '/dav/nonempty', { method: 'MKCOL', body: 'x' })).status, 415);
    assert.equal((await dav(app, '/dav/%3Fbad-folder', { method: 'MKCOL' })).status, 400);
    assert.equal((await dav(app, '/dav/no-such-item', { method: 'DELETE' })).status, 404);
    assert.equal((await dav(app, '/dav/no-such-item', { method: 'PROPFIND' })).status, 404);
    assert.equal((await dav(app, '/dav/%E0%A4%A', { method: 'PROPFIND' })).status, 400);

    const missingDestination = await dav(app, '/dav/move-source.txt', { method: 'MOVE' });
    assert.equal(missingDestination.status, 400);
    const malformedTarget = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/elsewhere/file.txt' }
    });
    assert.equal(malformedTarget.status, 400);
    const sameTarget = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/move-source.txt' }
    });
    assert.equal(sameTarget.status, 403);
    const absentParent = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/no-parent/dest.txt' }
    });
    assert.equal(absentParent.status, 409);
    const typeMismatch = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/Folder/' }
    });
    assert.equal(typeMismatch.status, 409);
    const noOverwrite = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/move-target.txt', Overwrite: 'F' }
    });
    assert.equal(noOverwrite.status, 412);

    const moved = await dav(app, '/dav/move-source.txt', {
        method: 'MOVE', headers: { Destination: '/dav/move-target.txt', Overwrite: 'T' }
    });
    assert.equal(moved.status, 204);
    assert.equal((await app.db.get('SELECT is_deleted FROM files WHERE message_id = ?', ['move-target-file'])).is_deleted, 1);
    assert.equal((await app.db.get('SELECT fileName FROM files WHERE message_id = ?', ['move-source-file'])).fileName, 'move-target.txt');

    assert.equal((await dav(app, '/dav/Folder/', {
        method: 'COPY', headers: { Destination: '/dav/copied-folder/' }
    })).status, 501);
    assert.ok(folder.id > 0);
});

test('a missing active user root is reported as a server-side path resolution error', async t => {
    const { app } = await setup(t);
    const rootId = app.accounts.tester.rootId;
    await app.db.run('UPDATE folders SET is_deleted = 1 WHERE id = ?', [rootId]);
    const response = await dav(app, '/dav/', { method: 'PROPFIND' });
    assert.equal(response.status, 500);
    assert.equal(await response.text(), '根目录不存在');
});
