import test from 'node:test';
import assert from 'node:assert/strict';
import { createFolder } from '../src/data.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t) {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: remote.endpoint } }]
    } });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const mount = await createFolder(app.db, 'Mount', rootId, userId, 'remote');
    await app.db.run(
        'UPDATE folders SET mount_source_id = ?, mount_path = ?, storage_id = ? WHERE id = ?',
        ['remote', '/library', 'remote', mount.id]
    );
    await app.db.run(
        `INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        [mount.id, userId, userId, mount.id, Date.now()]
    );
    return { app, mount };
}

const listMounted = (app, folderId) => app.request(`/api/folder/${encodeURIComponent(app.encryptId(folderId))}?syncNow=1`);

test('worker mount sync tolerates absent/malformed listing fields and normalizes invalid metadata safely', async t => {
    const { app, mount } = await setup(t);
    const originalList = WebDAVStorage.prototype.listDirectory;
    try {
        WebDAVStorage.prototype.listDirectory = async () => ({ folders: null, files: null });
        const empty = await listMounted(app, mount.id);
        assert.equal(empty.status, 200);

        WebDAVStorage.prototype.listDirectory = async () => ({
            folders: [
                { path: '/library/../escape', name: 'unsafe' },
                { name: 'derived-path' },
                { path: '/library/no-name', name: '' }
            ],
            files: [
                { fileId: '../../escape.txt', name: 'unsafe.txt', size: 9 },
                { fileId: 'library/no-name.txt', name: '', size: 9 },
                { fileId: 'library/invalid-meta.bin', name: 'meta.bin', size: 'not-a-number', updatedAt: 'invalid-date', contentType: '' }
            ]
        });
        const response = await listMounted(app, mount.id);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.ok(body.contents.folders.some(folder => folder.name === 'derived-path'));
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM folders WHERE name = ?', ['unsafe'])).n, 0);
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', ['unsafe.txt'])).n, 0);
        assert.equal((await app.db.get('SELECT COUNT(*) AS n FROM files WHERE fileName = ?', [''])).n, 0);
        const normalized = await app.db.get('SELECT size, mimetype, date FROM files WHERE fileName = ?', ['meta.bin']);
        assert.deepEqual({ size: normalized.size, mimetype: normalized.mimetype }, { size: 0, mimetype: 'application/octet-stream' });
        assert.ok(normalized.date > 0);
    } finally {
        WebDAVStorage.prototype.listDirectory = originalList;
    }
});

test('mounted listing without a listDirectory adapter and ordinary folders both skip remote enumeration', async t => {
    const { app, mount } = await setup(t);
    const ordinary = await createFolder(app.db, 'Ordinary', app.accounts.tester.rootId, app.accounts.tester.id);
    const originalList = WebDAVStorage.prototype.listDirectory;
    try {
        WebDAVStorage.prototype.listDirectory = undefined;
        assert.equal((await listMounted(app, mount.id)).status, 200);
        assert.equal((await listMounted(app, ordinary.id)).status, 200);
    } finally {
        WebDAVStorage.prototype.listDirectory = originalList;
    }
});

test('mounted listing failures return a clear upstream error without leaking remote credentials', async t => {
    const { app, mount } = await setup(t);
    const originalList = WebDAVStorage.prototype.listDirectory;
    const originalError = console.error;
    console.error = () => {};
    WebDAVStorage.prototype.listDirectory = async () => { throw new Error('remote outage'); };
    try {
        const response = await listMounted(app, mount.id);
        assert.equal(response.status, 502);
        assert.equal((await response.json()).message, '读取 WebDAV 挂载目录失败：remote outage');
    } finally {
        WebDAVStorage.prototype.listDirectory = originalList;
        console.error = originalError;
    }
});
