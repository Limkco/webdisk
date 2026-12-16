import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { addFile, createFolder } from '../src/data.js';
import Database from '../src/database.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { TelegramStorage } from '../src/storage/telegram.js';
import { S3Storage } from '../src/storage/s3.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const context = { waitUntil(promise) { Promise.resolve(promise).catch(() => {}); }, passThroughOnException() {} };

function rawPost(app, path, body) {
    return app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

test('static HTML fallback handles responses without a content type', async () => {
    let calls = 0;
    const response = await worker.fetch(new Request('https://worker-coverage.invalid/login'), {
        SESSION_SECRET: 'worker-coverage-secret-123',
        ASSETS: {
            async fetch() {
                calls++;
                return calls === 1
                    ? new Response(null)
                    : new Response('raw static response');
            }
        }
    }, context);

    assert.equal(response.status, 200);
    assert.equal(calls, 2);
    assert.equal(await response.text(), 'raw static response');
});

test('missing bindings return the non-HTML repair response when no Accept header is sent', async () => {
    const response = await worker.fetch(new Request('https://worker-coverage.invalid/'), {
        SESSION_SECRET: 'worker-coverage-secret-123'
    }, context);
    assert.equal(response.status, 503);
    assert.match(await response.text(), /缺少绑定：DB/);
});

test('schema initialization accepts callable database bindings and tolerates KV marker failures', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const callableD1 = function callableD1() {};
    callableD1.prepare = app.d1.prepare.bind(app.d1);
    callableD1.batch = app.d1.batch.bind(app.d1);
    app.env.DB = callableD1;
    const originalGet = app.kv.get.bind(app.kv);
    const originalPut = app.kv.put.bind(app.kv);
    app.kv.get = async (key, options) => {
        if (key === 'schema_ready_v1') throw new Error('schema marker unavailable');
        return originalGet(key, options);
    };
    app.kv.put = async (key, value) => {
        if (key === 'schema_ready_v1') throw new Error('schema marker write unavailable');
        return originalPut(key, value);
    };

    const first = await app.request('/setup');
    assert.equal(first.status, 200);
    const second = await app.request('/setup');
    assert.equal(second.status, 200, 'the callable binding reuses its completed schema initialization');
});

test('empty legacy share metadata exercises file response defaults and null expiry', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, is_deleted)
         VALUES ('', '', NULL, '', NULL, NULL, ?, ?, 0)`,
        [app.accounts.tester.rootId, userId]
    );
    await app.db.run(
        `INSERT INTO shares (token, item_type, item_id, user_id, password, expires_at, max_downloads, download_count, view_count, created_at)
         VALUES (?, 'file', '', ?, NULL, NULL, NULL, 0, 0, ?)`,
        ['empty-legacy-share', userId, Date.now()]
    );

    const summary = await app.anonymous('/api/public/share/empty-legacy-share');
    assert.equal(summary.status, 200);
    assert.equal((await summary.json()).expiresAt, null);

    const download = await app.anonymous('/share/download/empty-legacy-share');
    assert.equal(download.status, 200);
    assert.match(download.headers.get('etag') || '', /^W\/"[0-9a-f]{64}"$/);
    assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''download");
    assert.equal(await download.text(), '');
});

test('online editing enforces personal and source quotas before writing', async t => {
    const personalDav = await startFakeWebDAV();
    t.after(() => personalDav.server.close());
    const personal = await createTestApp({
        config: { storageMode: 'webdav', webdav: { endpoint: personalDav.endpoint } },
        users: [{ username: 'tester', password: 'password123', isAdmin: false, session: 'test-token', quota: 1 }]
    });
    t.after(() => personal.d1.close());
    const personalId = 'personal-quota-edit';
    await addFile(personal.db, {
        message_id: personalId, fileName: 'personal.txt', mimetype: 'text/plain', file_id: '', size: 0, date: 0
    }, personal.accounts.tester.rootId, personal.accounts.tester.id, 'webdav');
    const personalLimit = await personal.json('/api/file/save', { id: personalId, content: 'too large' });
    assert.equal(personalLimit.status, 413);
    assert.equal((await personalLimit.json()).message, '存储空间不足');

    const sourceDav = await startFakeWebDAV();
    t.after(() => sourceDav.server.close());
    const source = await createTestApp({ config: {
        defaultStorageId: 'limited',
        storages: [{ id: 'limited', type: 'webdav', name: '', enabled: true, quotaBytes: 2,
            config: { endpoint: sourceDav.endpoint } }]
    } });
    t.after(() => source.d1.close());
    const sourceId = 'source-quota-edit';
    await addFile(source.db, {
        message_id: sourceId, fileName: 'source.txt', mimetype: 'text/plain', file_id: '', size: 0, date: 0
    }, source.accounts.tester.rootId, source.accounts.tester.id, 'webdav');
    const sourceLimit = await source.json('/api/file/save', { id: sourceId, content: 'too large' });
    assert.equal(sourceLimit.status, 413);
    assert.match((await sourceLimit.json()).message, /存储源「limited」空间不足/);
});

test('uploads skip non-files, fall back for blank names, and normalize a missing thumbnail key', async t => {
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: 'https://unused.invalid' } } });
    t.after(() => app.d1.close());
    const originalUpload = WebDAVStorage.prototype.upload;
    WebDAVStorage.prototype.upload = async function (_file, name) {
        return name.endsWith('.thumb.jpg') ? { fileId: '' } : { fileId: 'primary-object' };
    };
    try {
        const form = new FormData();
        form.append('metadata', 'not a file');
        form.append('thumb_invalid', new File(['bad'], 'invalid-thumb.jpg', { type: 'image/jpeg' }));
        form.append('files', new File(['payload'], '   ', { type: 'text/plain' }), '   ');
        form.append('thumb_0', new File(['thumb'], 'thumb.jpg', { type: 'image/jpeg' }));
        const response = await app.request(`/upload?folderId=${app.folderId}&conflictMode=rename`, {
            method: 'POST', body: form
        });
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, true, JSON.stringify(body));
        assert.match(body.results[0].name, /^unnamed_\d+$/);
        const row = await app.db.get('SELECT file_id, thumb_file_id FROM files WHERE fileName = ?', [body.results[0].name]);
        assert.deepEqual(row, { file_id: 'primary-object', thumb_file_id: null });
    } finally {
        WebDAVStorage.prototype.upload = originalUpload;
    }
});

test('blank adapter errors use safe upload fallbacks even when the legacy storage type is unknown', async t => {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        storageMode: 'legacy-unknown',
        defaultStorageId: 'known-dav',
        storages: [{ id: 'known-dav', type: 'webdav', name: 'Known DAV', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());

    const originalUpload = WebDAVStorage.prototype.upload;
    WebDAVStorage.prototype.upload = async () => { throw new Error(''); };
    try {
        const response = await app.upload([{ name: 'blank-error.txt', content: 'payload' }]);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.success, false);
        assert.equal(body.results[0].error, '上传失败，请检查存储源配置、网络和访问权限后重试。');
    } finally {
        WebDAVStorage.prototype.upload = originalUpload;
    }
});

test('storage initialization with an empty exception still produces a safe actionable message', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 'dav', storages: [{ id: 'dav', type: 'webdav', name: 'DAV', enabled: true,
            config: { endpoint: 'https://unused.invalid', username: 'u', password: 'p' } }]
    } });
    t.after(() => app.d1.close());
    const originalBtoa = globalThis.btoa;
    globalThis.btoa = () => { throw new Error(''); };
    try {
        const response = await app.request('/api/folders');
        assert.equal(response.status, 200);
        assert.ok(Array.isArray(await response.json()));
    } finally {
        globalThis.btoa = originalBtoa;
    }
});

test('inherited mounted uploads report storage initialization failures without falling back to the default source', async t => {
    const active = await startFakeWebDAV();
    t.after(() => active.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'broken',
        storages: [
            { id: 'active', type: 'webdav', name: 'Active', enabled: true, config: { endpoint: active.endpoint } },
            { id: 'broken', type: 'webdav', name: 'Broken', enabled: true,
                config: { endpoint: 'https://broken.invalid', username: 'user', password: 'π' } }
        ]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mount = await createFolder(app.db, 'Broken mount', rootId, userId, 'broken');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['broken', '/library', 'broken', mount.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [mount.id, userId, userId, mount.id, Date.now()]
    );
    const inherited = await createFolder(app.db, 'Inherited', mount.id, userId);
    await app.db.run('UPDATE folders SET storage_id = NULL, mount_path = NULL WHERE id = ?', [inherited.id]);

    const originalTrim = String.prototype.trim;
    String.prototype.trim = function () {
        const value = String(this);
        return value === 'Invalid character' || value.includes('greater than 255') ? '' : originalTrim.call(this);
    };
    try {
        const response = await app.upload([{ name: 'blocked.txt', content: 'x' }], 'rename', { folderId: inherited.id });
        assert.equal(response.status, 400);
        assert.equal((await response.json()).message, '挂载目录的存储源初始化失败，请检查存储源类型、必填配置和绑定。');
    } finally {
        String.prototype.trim = originalTrim;
    }
});

test('mount administration protects shared aliases, validates paths, and reconfigures a mount atomically', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    remote.directories.add('/other');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'remote', storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint } }
        ] },
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'viewer', password: 'password123', isAdmin: false, session: 'viewer-token' }
        ]
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    const viewerId = app.accounts.viewer.id;
    const makeFolder = async (name, parentId, token = 'test-token') => {
        const response = await app.request('/api/folder/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${token}` },
            body: JSON.stringify({ name, parentId: app.encryptId(parentId) })
        });
        assert.equal(response.status, 200, await response.clone().text());
        return (await response.json()).folder;
    };
    const mountRequest = (body, token = 'test-token') => app.request('/api/admin/mount', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${token}` },
        body: JSON.stringify(body)
    });

    const invalidId = await mountRequest({ folderId: 'not-a-number', sourceId: 'remote', path: '/library' });
    assert.equal(invalidId.status, 400);
    const invalidPathFolder = await makeFolder('Invalid path target', rootId);
    const invalidPath = await mountRequest({ folderId: invalidPathFolder.id, sourceId: 'remote', path: '/../outside' });
    assert.equal(invalidPath.status, 400);
    const reservedPath = await mountRequest({ folderId: invalidPathFolder.id, sourceId: 'remote', path: '/.webdisk-trash' });
    assert.equal(reservedPath.status, 400);

    const mount = await makeFolder('Shared mount', rootId);
    const mounted = await mountRequest({ folderId: mount.id, sourceId: 'remote', path: '/library' });
    assert.equal(mounted.status, 200, await mounted.clone().text());
    assert.equal((await mounted.json()).success, true);

    const viewerAlias = await app.db.get(
        'SELECT alias_folder_id FROM mount_aliases WHERE mount_folder_id = ? AND user_id = ?', [mount.id, viewerId]
    );
    assert.ok(viewerAlias);
    const nested = await createFolder(app.db, 'Nested mount target', mount.id, app.accounts.tester.id);
    const nestedMount = await mountRequest({ folderId: nested.id, sourceId: 'remote', path: '/other' });
    assert.equal(nestedMount.status, 409);
    await app.db.run('DELETE FROM folders WHERE id = ?', [nested.id]);

    const viewerUnmount = await mountRequest({ folderId: viewerAlias.alias_folder_id, unmount: true }, 'viewer-token');
    assert.equal(viewerUnmount.status, 403, 'a non-owner cannot unmount their shared alias');
    const ownerUnmountAlias = await mountRequest({ folderId: viewerAlias.alias_folder_id, unmount: true });
    assert.equal(ownerUnmountAlias.status, 403, 'the owner cannot unmount another user\'s alias as if it were a configured root');

    const manual = await makeFolder('Manual mount metadata', rootId);
    await app.db.run('UPDATE folders SET storage_id = ?, mount_path = ? WHERE id = ?', ['remote', '/manual', manual.id]);
    const unmountedManual = await mountRequest({ folderId: manual.id, unmount: true });
    assert.equal(unmountedManual.status, 200);
    assert.deepEqual(await app.db.get('SELECT storage_id, mount_path FROM folders WHERE id = ?', [manual.id]),
        { storage_id: null, mount_path: null });

    const remounted = await mountRequest({ folderId: mount.id, sourceId: 'remote', path: '/other' });
    assert.equal(remounted.status, 200, await remounted.clone().text());
    assert.equal((await app.db.get('SELECT mount_path FROM folders WHERE id = ?', [mount.id])).mount_path, '/other');

});

test('delete guards reject shared mount aliases and conceal hidden aliases in the trash', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'remote', storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint } }
        ] },
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'viewer', password: 'password123', isAdmin: false, session: 'viewer-token',
                permissions: { ...DEFAULT_USER_PERMISSIONS, storageManage: true, viewHidden: true } }
        ]
    });
    t.after(() => app.d1.close());
    const owner = app.accounts.tester;
    const viewer = app.accounts.viewer;
    const mount = await createFolder(app.db, 'Shared mount', owner.rootId, owner.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', mount.id]);
    const viewerAlias = await createFolder(app.db, 'Shared mount', viewer.rootId, viewer.id);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', viewerAlias.id]);
    for (const [userId, aliasId] of [[owner.id, mount.id], [viewer.id, viewerAlias.id]]) {
        await app.db.run(
            `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
             VALUES (?, ?, ?, ?, ?)`, [mount.id, owner.id, userId, aliasId, Date.now()]
        );
    }

    const cannotDeleteAlias = await app.request('/api/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'remember_me=viewer-token' },
        body: JSON.stringify({ folders: [viewerAlias.id] })
    });
    assert.equal(cannotDeleteAlias.status, 409);

    await app.db.run('UPDATE users SET permissions = ? WHERE id = ?', [
        JSON.stringify({ ...DEFAULT_USER_PERMISSIONS, storageManage: true, viewHidden: false }), viewer.id
    ]);
    await app.db.run('INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [mount.id, viewer.id, owner.id, Date.now()]);
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), viewerAlias.id]);
    const hiddenAliasDelete = await app.request('/api/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'remember_me=viewer-token' },
        body: JSON.stringify({ folders: [viewerAlias.id], permanent: true })
    });
    assert.equal(hiddenAliasDelete.status, 404);
});

test('mount visibility and browser routes validate IDs, ownership, missing records, and remote failures', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: { defaultStorageId: 'remote', storages: [
            { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint } }
        ] },
        users: [
            { username: 'tester', password: 'password123', isAdmin: true, session: 'test-token' },
            { username: 'viewer', password: 'password123', isAdmin: false, session: 'viewer-token' }
        ]
    });
    t.after(() => app.d1.close());
    const ownerId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const requestAs = (path, token = 'test-token') => app.request(path, { headers: { Cookie: `remember_me=${token}` } });
    const postAs = (path, body, token = 'test-token') => app.request(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `remember_me=${token}` },
        body: JSON.stringify(body)
    });
    const createMount = async (name, sourceId, mountPath = '/library') => {
        const folder = await createFolder(app.db, name, rootId, ownerId);
        await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', [sourceId, mountPath, folder.id]);
        await app.db.run(
            `INSERT OR IGNORE INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
             VALUES (?, ?, ?, ?, ?)`, [folder.id, ownerId, ownerId, folder.id, Date.now()]
        );
        return folder;
    };

    assert.equal((await requestAs('/api/admin/mount-hides?mountFolderId=nope')).status, 400);
    assert.equal((await requestAs('/api/admin/mount-hides?mountFolderId=999999')).status, 404);
    const orphan = await createFolder(app.db, 'Orphan mount', rootId, ownerId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['deleted-source', '/', orphan.id]);
    assert.equal((await requestAs(`/api/admin/mount-hides?mountFolderId=${orphan.id}`)).status, 403);

    assert.equal((await postAs('/api/admin/mount-hides', { mountFolderId: 1, userId: 2, hidden: 'yes' })).status, 400);
    assert.equal((await postAs('/api/admin/mount-hides', { mountFolderId: 999999, userId: 2, hidden: true })).status, 404);
    assert.equal((await postAs('/api/admin/mount-hides', { mountFolderId: orphan.id, userId: 2, hidden: true })).status, 403);
    const mount = await createMount('Visible mount', 'remote');
    assert.equal((await postAs('/api/admin/mount-hides', { mountFolderId: mount.id, userId: ownerId, hidden: true })).status, 400);
    assert.equal((await postAs('/api/admin/mount-hides', { mountFolderId: mount.id, userId: 999999, hidden: true })).status, 404);

    assert.equal((await requestAs('/api/admin/mount-browser/nope/1')).status, 400);
    assert.equal((await requestAs('/api/admin/mount-browser/999999/1')).status, 404);
    assert.equal((await requestAs(`/api/admin/mount-browser/${app.accounts.viewer.id}/${rootId}`)).status, 403);

    const deletedMount = await createMount('Deleted mount', 'remote');
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id = ?', [Date.now(), deletedMount.id]);
    assert.equal((await requestAs(`/api/admin/mount-browser/${ownerId}/${deletedMount.id}`)).status, 404);

    const missingSourceMount = await createMount('Missing source mount', 'deleted-source');
    assert.equal((await requestAs(`/api/admin/mount-browser/${ownerId}/${missingSourceMount.id}`)).status, 404);

    remote.failNext('PROPFIND', '/library', 503, 'offline');
    const failedSync = await requestAs(`/api/admin/mount-browser/${ownerId}/${mount.id}`);
    assert.equal(failedSync.status, 502);
    assert.match((await failedSync.json()).message, /offline|读取挂载目录失败/);
});

test('WebDAV move planning rejects incompatible sources and covers skip, empty objects, and exhausted names', async t => {
    const remote = await startFakeWebDAV();
    for (const directory of ['/library', '/library/Destination', '/library/A', '/library/B']) remote.directories.add(directory);
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'dav',
        storages: [
            { id: 'dav', type: 'webdav', name: 'DAV', enabled: true, config: { endpoint: remote.endpoint } },
            { id: 's3', type: 's3', name: 'S3', enabled: true,
                config: { endpoint: 'https://s3.invalid', bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }
        ]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mount = await createFolder(app.db, 'Mount', rootId, userId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['dav', '/library', mount.id]);
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`, [mount.id, userId, userId, mount.id, Date.now()]
    );
    const mountedFolder = async (name, parentId, path) => {
        const folder = await createFolder(app.db, name, parentId, userId, 'dav');
        await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', [path, folder.id]);
        return folder;
    };
    const makeFile = (messageId, name, fileId, folderId, storageId = 'dav', storageType = 'webdav') => addFile(app.db, {
        message_id: messageId, fileName: name, mimetype: 'text/plain', file_id: fileId,
        thumb_file_id: null, tg_message_id: null, date: Date.now(), size: fileId ? 1 : 0
    }, folderId, userId, storageType, storageId);
    const move = (files, folders, target, conflictMode = 'rename') => app.json('/api/move', {
        files, folders, targetFolderId: app.encryptId(target.id), conflictMode
    });
    const destination = await mountedFolder('Destination', mount.id, '/library/Destination');
    const s3Folder = await createFolder(app.db, 'S3 destination', rootId, userId, 's3');

    await makeFile('move-target-type', 'wrong-target.txt', 'library/wrong-target.txt', mount.id);
    const wrongType = await move(['move-target-type'], [], s3Folder);
    assert.equal(wrongType.status, 400);
    assert.match((await wrongType.json()).message, /只能移动到同一 WebDAV 存储源/);

    await makeFile('move-unsupported', 'unsupported.txt', 'library/unsupported.txt', mount.id);
    const originalMoveObject = WebDAVStorage.prototype.moveObject;
    WebDAVStorage.prototype.moveObject = undefined;
    try {
        const unsupported = await move(['move-unsupported'], [], destination);
        assert.equal(unsupported.status, 400);
        assert.match((await unsupported.json()).message, /不支持移动操作/);
    } finally {
        WebDAVStorage.prototype.moveObject = originalMoveObject;
    }

    const ordinaryDav = await createFolder(app.db, 'Legacy DAV source', rootId, userId, 'dav');
    const ordinaryTarget = await createFolder(app.db, 'Legacy DAV target', rootId, userId, 'dav');
    const mountedChild = await mountedFolder('Mounted child', mount.id, '/library/Mounted child');
    await makeFile('move-plan-only', 'plan-only.txt', 'legacy/plan-only.txt', ordinaryDav.id);
    const planThenAliasMismatch = await move(['move-plan-only'], [mountedChild.id], ordinaryTarget);
    assert.equal(planThenAliasMismatch.status, 400);
    assert.match((await planThenAliasMismatch.json()).message, /同一全局挂载别名内移动/);

    await makeFile('move-cross-source', 'foreign-source.txt', 's3/foreign-source.txt', s3Folder.id, 's3', 's3');
    const crossSource = await move(['move-cross-source'], [], destination);
    assert.equal(crossSource.status, 400);
    assert.match((await crossSource.json()).message, /不能跨存储源移动/);

    await makeFile('move-overwrite-cross-source', 'foreign-overwrite.txt', 'library/foreign-overwrite.txt', mount.id);
    await makeFile('move-overwrite-target', 'foreign-overwrite.txt', 's3/foreign-overwrite.txt', destination.id, 's3', 's3');
    const crossOverwrite = await move(['move-overwrite-cross-source'], [], destination, 'overwrite');
    assert.equal(crossOverwrite.status, 400);
    assert.match((await crossOverwrite.json()).message, /不能跨存储源覆盖文件/);

    remote.objects.set('/library/skip-ok.txt', Buffer.from('move me'));
    await makeFile('move-skip-ok', 'skip-ok.txt', 'library/skip-ok.txt', mount.id);
    const skipWithoutCollision = await move(['move-skip-ok'], [], destination, 'skip');
    assert.equal(skipWithoutCollision.status, 200, await skipWithoutCollision.clone().text());
    assert.equal((await app.db.get('SELECT folder_id, file_id FROM files WHERE message_id = ?', ['move-skip-ok'])).folder_id, destination.id);

    await makeFile('move-empty-key', 'empty-key.txt', '', mount.id);
    const emptyKey = await move(['move-empty-key'], [], destination, 'rename');
    assert.equal(emptyKey.status, 200, await emptyKey.clone().text());
    assert.equal(remote.objects.get('/library/Destination/empty-key.txt')?.length, 0);

    remote.objects.set('/library/rollback-a.txt', Buffer.from('first'));
    remote.objects.set('/library/rollback-b.txt', Buffer.from('second'));
    await makeFile('move-rollback-a', 'rollback-a.txt', 'library/rollback-a.txt', mount.id);
    await makeFile('move-rollback-b', 'rollback-b.txt', 'library/rollback-b.txt', mount.id);
    remote.failNext('MOVE', '/library/rollback-b.txt', 503, 'second move failed');
    remote.failNext('MOVE', '/library/Destination/rollback-a.txt', 503, 'rollback failed');
    const rollbackErrors = [];
    const originalRollbackConsoleError = console.error;
    console.error = (...args) => rollbackErrors.push(args);
    let rollback;
    try {
        rollback = await move(['move-rollback-a', 'move-rollback-b'], [], destination);
    } finally {
        console.error = originalRollbackConsoleError;
    }
    assert.equal(rollback.status, 400);
    assert.ok(rollbackErrors.some(args => args[0] === 'WebDAV 移动回滚失败:'));

    const collisionFolder = await mountedFolder('Name collision', mount.id, '/library/Name collision');
    await makeFile('move-folder-file-collision', 'Name collision', 'library/Destination/Name collision', destination.id);
    const folderFileCollision = await move([], [collisionFolder.id], destination);
    assert.equal(folderFileCollision.status, 400);
    assert.match((await folderFileCollision.json()).message, /同名文件/);

    const sourceA = await mountedFolder('Source A', mount.id, '/library/A');
    const sourceB = await mountedFolder('Source B', mount.id, '/library/B');
    const duplicateA = await mountedFolder('Duplicate', sourceA.id, '/library/A/Duplicate');
    const duplicateB = await mountedFolder('Duplicate', sourceB.id, '/library/B/Duplicate');
    const duplicateFolders = await move([], [duplicateA.id, duplicateB.id], destination, 'overwrite');
    assert.equal(duplicateFolders.status, 400);
    assert.match((await duplicateFolders.json()).message, /批量移动中存在重复名称/);

    await makeFile('move-name-exhaustion', 'exhaust.txt', 'library/exhaust.txt', mount.id);
    await makeFile('move-name-exhaustion-target', 'exhaust.txt', 'library/Destination/exhaust.txt', destination.id);
    const originalGet = Database.prototype.get;
    const originalConsoleError = console.error;
    Database.prototype.get = async function (sql, params) {
        if (String(sql).includes('SELECT 1 FROM files WHERE folder_id = ? AND user_id = ? AND fileName = ? AND deleted_at IS NULL LIMIT 1')) {
            return { occupied: true };
        }
        return originalGet.call(this, sql, params);
    };
    console.error = () => {};
    try {
        const exhausted = await move(['move-name-exhaustion'], [], destination, 'rename');
        assert.equal(exhausted.status, 400);
        assert.match((await exhausted.json()).message, /无法生成不冲突的名称/);
    } finally {
        Database.prototype.get = originalGet;
        console.error = originalConsoleError;
    }
});

test('mounted renames create a missing empty object and roll back remote directory moves on metadata failure', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    remote.directories.add('/library/RenameMe');
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote', storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mount = await createFolder(app.db, 'Mount', rootId, userId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', mount.id]);
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`, [mount.id, userId, userId, mount.id, Date.now()]
    );
    const folder = await createFolder(app.db, 'RenameMe', mount.id, userId, 'remote');
    await app.db.run('UPDATE folders SET mount_path = ? WHERE id = ?', ['/library/RenameMe', folder.id]);
    await addFile(app.db, {
        message_id: 'rename-empty-mounted', fileName: 'empty.txt', mimetype: 'text/plain', file_id: '', size: 0, date: Date.now()
    }, folder.id, userId, 'webdav', 'remote');

    const cannotRenameRoot = await app.json('/api/rename', { type: 'folder', id: mount.id, name: 'Renamed mount' });
    assert.equal(cannotRenameRoot.status, 403);
    const emptyRename = await app.json('/api/rename', { type: 'file', id: 'rename-empty-mounted', name: 'renamed-empty.txt' });
    assert.equal(emptyRename.status, 200, await emptyRename.clone().text());
    assert.equal(remote.objects.get('/library/RenameMe/renamed-empty.txt')?.length, 0);

    remote.failNext('MOVE', '/library/Renamed', 503, 'rollback failed');
    const originalRun = Database.prototype.run;
    const originalError = console.error;
    const logs = [];
    Database.prototype.run = async function (sql, params) {
        if (String(sql).trim() === 'UPDATE folders SET name = ? WHERE id = ? AND user_id = ?') {
            throw new Error('metadata rename failed');
        }
        return originalRun.call(this, sql, params);
    };
    console.error = (...args) => logs.push(args);
    try {
        const failedRename = await app.json('/api/rename', { type: 'folder', id: folder.id, name: 'Renamed' });
        assert.equal(failedRename.status, 400);
        assert.equal((await failedRename.json()).message, 'metadata rename failed');
    } finally {
        Database.prototype.run = originalRun;
        console.error = originalError;
    }
    assert.ok(logs.some(args => args[0] === 'WebDAV 目录重命名回滚失败:'));
    assert.equal((await app.db.get('SELECT name FROM folders WHERE id = ?', [folder.id])).name, 'RenameMe');
    assert.equal(remote.directories.has('/library/Renamed'), true, 'the injected rollback outage leaves the remote move visible');
});

test('mount reservations report stale roots, unique conflicts, and a concurrent duplicate-root race', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const sources = ['remote', 'unique', 'throwing', 'mismatch', 'racing'].map(id => ({
        id, type: 'webdav', name: id, enabled: true, config: { endpoint: remote.endpoint }
    }));
    const app = await createTestApp({ config: { defaultStorageId: 'remote', storages: sources } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const mount = await createFolder(app.db, 'Existing root', rootId, userId);
    await app.db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['remote', '/library', mount.id]);
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`, [mount.id, userId, userId, mount.id, Date.now()]
    );
    await app.request('/api/folders'); // warm the schema cache before fault injection
    const postMount = (folderId, sourceId) => app.json('/api/admin/mount', { folderId, sourceId, path: '/library' });

    const originalAll = Database.prototype.all;
    Database.prototype.all = async function (sql, params) {
        if (String(sql).includes('FROM folders f LEFT JOIN users u') && String(sql).includes('WHERE f.mount_source_id = ?')) return [];
        return originalAll.call(this, sql, params);
    };
    try {
        const stale = await app.json('/api/admin/mount', { folderId: mount.id, sourceId: 'remote', unmount: true });
        assert.equal(stale.status, 409);
        assert.match((await stale.json()).message, /挂载目录已变化/);
    } finally {
        Database.prototype.all = originalAll;
    }

    const uniqueFolder = await createFolder(app.db, 'Unique conflict', rootId, userId);
    const originalRun = Database.prototype.run;
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('INSERT INTO storage_mount_roots')) throw new Error('UNIQUE constraint failed: storage_mount_roots.source_id');
        return originalRun.call(this, sql, params);
    };
    try {
        const conflict = await postMount(uniqueFolder.id, 'unique');
        assert.equal(conflict.status, 409);
        assert.match((await conflict.json()).message, /正在为其他存储源配置挂载/);
    } finally {
        Database.prototype.run = originalRun;
    }

    const unexpectedFolder = await createFolder(app.db, 'Unexpected lease error', rootId, userId);
    Database.prototype.run = async function (sql, params) {
        if (String(sql).includes('INSERT INTO storage_mount_roots')) throw new Error('lease storage unavailable');
        return originalRun.call(this, sql, params);
    };
    try {
        const failed = await postMount(unexpectedFolder.id, 'throwing');
        assert.equal(failed.status, 500);
    } finally {
        Database.prototype.run = originalRun;
    }

    const mismatchFolder = await createFolder(app.db, 'Mismatched reservation', rootId, userId);
    const originalGet = Database.prototype.get;
    Database.prototype.get = async function (sql, params) {
        if (String(sql).trim() === 'SELECT mount_folder_id, lease_until, lease_token FROM storage_mount_roots WHERE source_id = ?') {
            return { mount_folder_id: -1, lease_until: Date.now() + 60_000, lease_token: 'concurrent-token' };
        }
        return originalGet.call(this, sql, params);
    };
    try {
        const mismatch = await postMount(mismatchFolder.id, 'mismatch');
        assert.equal(mismatch.status, 409);
        assert.match((await mismatch.json()).message, /另一个挂载配置正在进行/);
    } finally {
        Database.prototype.get = originalGet;
    }

    const racingFolder = await createFolder(app.db, 'Racing reservation', rootId, userId);
    let mountQueries = 0;
    Database.prototype.all = async function (sql, params) {
        if (String(sql).includes('FROM folders f LEFT JOIN users u') && String(sql).includes('WHERE f.mount_source_id = ?')) {
            mountQueries++;
            if (mountQueries === 3) return [
                { id: 7001, name: 'Duplicate one', mount_path: '/one', owner_name: 'tester' },
                { id: 7002, name: 'Duplicate two', mount_path: '/two', owner_name: 'tester' }
            ];
            return [];
        }
        return originalAll.call(this, sql, params);
    };
    try {
        const race = await postMount(racingFolder.id, 'racing');
        assert.equal(race.status, 409);
        assert.equal((await race.json()).mounts.length, 2);
        assert.equal(await app.db.get('SELECT source_id FROM storage_mount_roots WHERE source_id = ?', ['racing']), null,
            'the failed second preflight releases its lease');
    } finally {
        Database.prototype.all = originalAll;
    }
});

test('S3 mounts use the list fallback and release their reservation after a remote listing error', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 's3',
        storages: [{ id: 's3', type: 's3', name: 'S3', enabled: true,
            config: { endpoint: 'https://s3.invalid', bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const failedFolder = await createFolder(app.db, 'Failed S3 mount', rootId, userId);
    const originalList = S3Storage.prototype.list;
    S3Storage.prototype.list = async () => ({ error: 'simulated list outage' });
    try {
        const failed = await app.json('/api/admin/mount', { folderId: failedFolder.id, sourceId: 's3', path: '/prefix' });
        assert.equal(failed.status, 400);
        assert.match((await failed.json()).message, /无法读取远端路径 \/prefix：simulated list outage/);
        assert.equal(await app.db.get('SELECT source_id FROM storage_mount_roots WHERE source_id = ?', ['s3']), null);

        S3Storage.prototype.list = async () => ({ files: [], folders: [] });
        const validFolder = await createFolder(app.db, 'Valid S3 mount', rootId, userId);
        const mounted = await app.json('/api/admin/mount', { folderId: validFolder.id, sourceId: 's3', path: '/prefix' });
        assert.equal(mounted.status, 200, await mounted.clone().text());
        assert.equal((await mounted.json()).path, '/prefix');
    } finally {
        S3Storage.prototype.list = originalList;
    }
});

test('storage admin endpoints cover default selection, adapter probing fallbacks, and reconciliation guards', async t => {
    const remote = await startFakeWebDAV();
    remote.directories.add('/library');
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: {
            defaultStorageId: 'remote',
            webdav: { endpoint: remote.endpoint, password: 'legacy-secret' },
            storages: [
                { id: 'remote', type: 'webdav', name: 'Remote', enabled: true, config: { endpoint: remote.endpoint, password: 'saved-secret' } },
                { id: 'disabled', type: 'webdav', name: 'Disabled', enabled: false, config: {} }
            ]
        },
        env: { TG_BOT_TOKEN: '123456:token', TG_CHAT_ID: '-100001' }
    });
    t.after(() => app.d1.close());

    assert.equal((await app.json('/api/admin/storages/update', { setDefault: 'missing' })).status, 404);
    assert.equal((await app.json('/api/admin/storages/update', { setDefault: 'disabled' })).status, 409);
    assert.equal((await app.json('/api/admin/storages/update', { setDefault: 'remote' })).status, 200);

    assert.equal((await app.json('/api/admin/storage-test', {})).status, 400);
    assert.equal((await app.json('/api/admin/storage-test', { id: 'missing' })).status, 400);
    const missingType = await app.json('/api/admin/storage-test', { id: 'missing', config: {} });
    assert.equal(missingType.status, 400);
    assert.match((await missingType.json()).message, /未知的存储类型/);

    const originalDavTest = WebDAVStorage.prototype.test;
    const originalTelegramTest = TelegramStorage.prototype.test;
    try {
        const saved = await app.json('/api/admin/storage-test', { id: 'remote' });
        assert.equal(saved.status, 200, await saved.clone().text());
        const keepSecret = await app.json('/api/admin/storage-test', { id: 'remote', config: { password: '' } });
        assert.equal(keepSecret.status, 200, await keepSecret.clone().text());
        const legacyForm = await app.json('/api/admin/storage-test', { mode: 'webdav', webdav: { endpoint: remote.endpoint } });
        assert.equal(legacyForm.status, 200, await legacyForm.clone().text());

        TelegramStorage.prototype.test = async () => ({ message: 'Telegram OK' });
        const telegram = await app.json('/api/admin/storage-test', { type: 'telegram', config: {} });
        assert.equal(telegram.status, 200);
        assert.equal((await telegram.json()).message, 'Telegram OK');

        WebDAVStorage.prototype.test = undefined;
        const unsupported = await app.json('/api/admin/storage-test', { type: 'webdav', config: { endpoint: remote.endpoint } });
        assert.equal(unsupported.status, 400);
        assert.match((await unsupported.json()).message, /不支持连接测试/);

        WebDAVStorage.prototype.test = async () => { throw new Error(''); };
        const blankError = await app.json('/api/admin/storage-test', { type: 'webdav', config: { endpoint: remote.endpoint } });
        assert.equal(blankError.status, 400);
        assert.equal((await blankError.json()).message, '连接失败');

        assert.equal((await app.json('/api/admin/storage-mode', { mode: 'ftp' })).status, 400);
        const noR2 = await app.json('/api/admin/storage-mode', { mode: 'r2' });
        assert.equal(noR2.status, 400);
        assert.equal((await app.json('/api/admin/storage-mode', { mode: '' })).status, 200);
    } finally {
        WebDAVStorage.prototype.test = originalDavTest;
        TelegramStorage.prototype.test = originalTelegramTest;
    }

    const unconfigured = await createTestApp({ config: {} });
    t.after(() => unconfigured.d1.close());
    const noBackend = await unconfigured.json('/api/admin/reconcile', {});
    assert.equal(noBackend.status, 400);

    const validId = app.accounts.tester.id;
    assert.equal((await app.json('/api/admin/reconcile', { userId: 'not-an-id' })).status, 400);
    assert.equal((await app.json('/api/admin/reconcile', { userId: 999999 })).status, 404);
    const reconcile = await app.json('/api/admin/reconcile', {});
    assert.equal(reconcile.status, 200, await reconcile.clone().text());
    assert.equal((await reconcile.json()).success, true);
    assert.ok(validId > 0);

    const originalAll = Database.prototype.all;
    Database.prototype.all = async () => { throw new Error('reconcile query failed'); };
    try {
        const failed = await app.json('/api/admin/reconcile', {});
        assert.equal(failed.status, 500);
        assert.equal((await failed.json()).message, 'reconcile query failed');
    } finally {
        Database.prototype.all = originalAll;
    }
});

test('setup reset denial rate limit is exercised independently of the broader setup limiter', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    // The route has both a broad POST limiter and a reset-denial limiter. Keep the
    // former fresh for each call so this test reaches the latter's 429 response.
    const originalGet = Map.prototype.get;
    Map.prototype.get = function (key) {
        if (typeof key === 'string' && key.startsWith('setup:')) return undefined;
        return originalGet.call(this, key);
    };
    try {
        for (let attempt = 0; attempt < 10; attempt++) {
            const denied = await rawPost(app, '/setup', '{}');
            assert.equal(denied.status, 403);
        }
        const limited = await rawPost(app, '/setup', '{}');
        assert.equal(limited.status, 429);
        assert.equal(await limited.text(), '尝试次数过多，请稍后再试');
    } finally {
        Map.prototype.get = originalGet;
    }
});
