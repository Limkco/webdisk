import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const folderUrl = (app, folderId) => `/api/folder/${encodeURIComponent(app.encryptId(folderId))}`;

test('large mounted WebDAV listings sync with bounded database statements and stay current', async t => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    for (let i = 0; i < 120; i++) {
        const name = `item-${String(i).padStart(3, '0')}.txt`;
        dav.objects.set(`/library/${name}`, Buffer.from(`remote content ${i}`));
    }

    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: dav.endpoint } }]
    } });
    t.after(() => app.d1.close());
    t.after(() => dav.server.close());

    const createdResponse = await app.json('/api/folder/create', {
        name: 'Large WebDAV',
        parentId: app.encryptId(app.accounts.tester.rootId)
    });
    const created = await createdResponse.json();
    assert.equal(createdResponse.status, 200);
    assert.equal(created.success, true, JSON.stringify(created));

    const mountedResponse = await app.json('/api/admin/mount', {
        folderId: created.folder.id,
        sourceId: 'remote',
        path: '/library'
    });
    const mounted = await mountedResponse.json();
    assert.equal(mountedResponse.status, 200);
    assert.equal(mounted.success, true, JSON.stringify(mounted));

    const originalPrepare = app.d1.prepare;
    let statementCount = 0;
    app.d1.prepare = (...args) => {
        statementCount++;
        return originalPrepare(...args);
    };
    t.after(() => { app.d1.prepare = originalPrepare; });
    const propfindsBeforeBrowse = dav.requests.filter(request => request.method === 'PROPFIND').length;

    const first = await app.request(`${folderUrl(app, created.folder.id)}?syncNow=1`);
    assert.equal(first.status, 200, await first.clone().text());
    const firstBody = await first.json();
    assert.equal(firstBody.contents.files.length, 120);
    assert.ok(statementCount < 50,
        `initial sync should use chunked reads/writes rather than per-file DB statements (got ${statementCount})`);
    assert.equal(dav.requests.filter(request => request.method === 'PROPFIND').length - propfindsBeforeBrowse, 1,
        'each browse still reads the live remote directory once');

    const updatedName = 'item-001.txt';
    dav.objects.set(`/library/${updatedName}`, Buffer.from('updated remote content'));
    dav.objects.delete('/library/item-000.txt');
    dav.objects.set('/library/new-item.txt', Buffer.from('new remote file'));

    statementCount = 0;
    const second = await app.request(`${folderUrl(app, created.folder.id)}?syncNow=1`);
    assert.equal(second.status, 200, await second.clone().text());
    const secondBody = await second.json();
    assert.equal(secondBody.contents.files.length, 120);
    assert.equal(secondBody.contents.files.some(file => file.name === 'item-000.txt'), false,
        'removed remote entries must disappear from the mounted listing');
    assert.equal(secondBody.contents.files.find(file => file.name === updatedName)?.size,
        Buffer.byteLength('updated remote content'), 'existing mirrors refresh remote metadata');
    assert.ok(secondBody.contents.files.some(file => file.name === 'new-item.txt'),
        'new remote entries must be indexed during browsing');
    assert.ok(statementCount < 50,
        `subsequent sync should also use bounded DB statements (got ${statementCount})`);
    assert.equal(dav.requests.filter(request => request.method === 'PROPFIND').length - propfindsBeforeBrowse, 2,
        'remote contents remain live rather than relying on a stale listing cache');

    const indexes = app.d1.query("SELECT name FROM sqlite_master WHERE type = 'index'").map(row => row.name);
    assert.ok(indexes.includes('idx_files_user_file_key'));
    assert.ok(indexes.includes('idx_files_folder_user_name'));
});
