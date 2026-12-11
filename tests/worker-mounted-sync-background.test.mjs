import test from 'node:test';
import assert from 'node:assert/strict';

import Database from '../src/database.js';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const folderUrl = (app, folderId) => `/api/folder/${encodeURIComponent(app.encryptId(folderId))}`;

test('default mounted WebDAV browse is stale-while-revalidate and publishes complete snapshots atomically', async t => {
    const dav = await startFakeWebDAV();
    dav.directories.add('/library');
    dav.directories.add('/library/subfolder');
    dav.objects.set('/library/readme.txt', Buffer.from('remote file'));

    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: dav.endpoint } }]
    } });
    let hold = null;
    t.after(async () => {
        hold?.release();
        await app.settle();
        dav.server.close();
        app.d1.close();
    });

    const createdResponse = await app.json('/api/folder/create', {
        name: 'Remote library',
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

    const propfindsBeforeBrowse = dav.requests.filter(request => request.method === 'PROPFIND'
        && request.url.replace(/\/+$/, '') === '/library').length;
    hold = dav.holdNext('PROPFIND', '/library');
    const endpoint = folderUrl(app, created.folder.id);
    const timeout = Symbol('timeout');
    const responseOrTimeout = await Promise.race([
        app.request(endpoint),
        new Promise(resolve => setTimeout(() => resolve(timeout), 1000))
    ]);
    if (responseOrTimeout === timeout) {
        hold.release();
        await app.settle();
        assert.fail('folder API waited for the blocked remote PROPFIND instead of returning the D1 mirror');
    }

    assert.equal(responseOrTimeout.status, 200, await responseOrTimeout.clone().text());
    const firstBody = await responseOrTimeout.json();
    assert.deepEqual(firstBody.contents.files, [], 'first access may return an empty local mirror');
    assert.equal(firstBody.sync?.pending, true, 'the default route reports a scheduled refresh');
    assert.equal(Object.hasOwn(firstBody.sync || {}, 'revision'), false,
        'internal sync revisions are not exposed in API responses');
    assert.equal(JSON.stringify(firstBody).includes('remote_sync_token'), false,
        'row-level reconciliation tokens are never exposed');
    const activeSyncToken = (await app.db.get(
        'SELECT active_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
        [app.accounts.tester.id, created.folder.id]
    )).active_token;
    assert.ok(activeSyncToken);
    assert.equal(JSON.stringify(firstBody).includes(activeSyncToken), false,
        'the opaque active token is never exposed in the response body');

    const startedOrTimeout = await Promise.race([
        hold.started.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 1000))
    ]);
    if (!startedOrTimeout) {
        hold.release();
        await app.settle();
        assert.fail('background refresh did not reach the remote WebDAV server');
    }

    const duplicate = await app.request(endpoint);
    assert.equal(duplicate.status, 200);
    assert.equal((await duplicate.json()).sync?.pending, true);
    assert.equal(dav.requests.filter(request => request.method === 'PROPFIND'
        && request.url.replace(/\/+$/, '') === '/library').length - propfindsBeforeBrowse, 1,
        'concurrent folder opens should share one in-flight refresh');

    hold.release();
    await app.settle();

    const refreshedResponse = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    assert.equal(refreshedResponse.status, 200, await refreshedResponse.clone().text());
    const refreshed = await refreshedResponse.json();
    assert.equal(refreshed.sync?.pending, false);
    assert.equal(Object.hasOwn(refreshed.sync || {}, 'revision'), false,
        'the completed response must not expose an internal sync token');
    assert.deepEqual(refreshed.contents.files.map(file => file.name), ['readme.txt']);
    assert.deepEqual(refreshed.contents.folders.map(folder => folder.name), ['subfolder']);
    assert.equal(Object.hasOwn(refreshed.contents.files[0], 'remote_sync_token'), false,
        'internal reconciliation tokens are not exposed in the API response');
    assert.equal(Object.hasOwn(refreshed.contents.folders[0], 'remote_sync_token'), false,
        'folder reconciliation tokens are not exposed in the API response');

    dav.objects.delete('/library/readme.txt');
    dav.directories.delete('/library/subfolder');
    dav.directories.add('/library/new-subfolder');
    dav.objects.set('/library/updated.txt', Buffer.from('updated remote file'));

    // Pause after a new child folder is inserted with its in-progress token. A concurrent
    // reader must still see the previous published listing, not the partially reconciled rows.
    const originalPrepare = app.d1.prepare.bind(app.d1);
    let stagingReached = false;
    let releaseStaging;
    let signalStaging;
    const stagingGate = new Promise(resolve => { releaseStaging = resolve; });
    const staged = new Promise(resolve => { signalStaging = resolve; });
    app.d1.prepare = sql => {
        const statement = originalPrepare(sql);
        return {
            bind(...params) {
                const bound = statement.bind(...params);
                return {
                    first: (...args) => bound.first(...args),
                    all: (...args) => bound.all(...args),
                    async run(...args) {
                        const result = await bound.run(...args);
                        if (!stagingReached && sql.includes('INSERT INTO folders')
                            && params?.[0] === 'new-subfolder' && params?.[5]) {
                            stagingReached = true;
                            signalStaging();
                            await stagingGate;
                        }
                        return result;
                    }
                };
            }
        };
    };
    t.after(() => { releaseStaging(); app.d1.prepare = originalPrepare; });

    const secondRefresh = await app.request(endpoint);
    assert.equal(secondRefresh.status, 200, await secondRefresh.clone().text());
    assert.equal((await secondRefresh.json()).sync?.pending, true);
    const stagingTimeout = Symbol('staging-timeout');
    const reached = await Promise.race([
        staged.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(stagingTimeout), 1000))
    ]);
    if (reached === stagingTimeout) {
        releaseStaging();
        await app.settle();
        assert.fail('background refresh did not reach the staged reconciliation point');
    }
    const concurrentRead = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    assert.equal(concurrentRead.status, 200);
    const duringSync = await concurrentRead.json();
    assert.equal(duringSync.sync?.pending, true);
    assert.deepEqual(duringSync.contents.files.map(file => file.name), ['readme.txt'],
        'a concurrent reader sees the previous complete file snapshot, not staged changes');
    assert.deepEqual(duringSync.contents.folders.map(folder => folder.name), ['subfolder'],
        'a concurrent reader sees the previous complete folder snapshot');
    releaseStaging();
    await app.settle();
    app.d1.prepare = originalPrepare;

    const secondSnapshot = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    const updated = await secondSnapshot.json();
    assert.equal(updated.sync?.pending, false);
    assert.deepEqual(updated.contents.files.map(file => file.name), ['updated.txt']);
    assert.deepEqual(updated.contents.folders.map(folder => folder.name), ['new-subfolder'],
        'removed and added folders become visible only after the completed snapshot is published');

    const publishedToken = (await app.db.get(
        'SELECT completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
        [app.accounts.tester.id, created.folder.id]
    )).completed_token;
    const publishedSnapshot = await app.db.get(
        'SELECT folders_json, files_json FROM mounted_folder_sync_snapshots WHERE user_id = ? AND folder_id = ? AND sync_token = ?',
        [app.accounts.tester.id, created.folder.id, publishedToken]
    );
    assert.ok(publishedSnapshot, 'the completed revision points to a persisted snapshot');
    assert.deepEqual(JSON.parse(publishedSnapshot.files_json).map(file => file.name), ['updated.txt']);
    assert.deepEqual(JSON.parse(publishedSnapshot.folders_json).map(folder => folder.name), ['new-subfolder']);

    // Fail after remote enumeration and row staging have begun. The failed revision must
    // leave the prior pointer and snapshot intact despite the partial local reconciliation.
    dav.objects.delete('/library/updated.txt');
    dav.objects.set('/library/partial-new.txt', Buffer.from('must not publish'));
    dav.directories.delete('/library/new-subfolder');
    dav.directories.add('/library/partial-subfolder');
    const originalDatabaseRun = Database.prototype.run;
    let injectedReconciliationFailure = false;
    Database.prototype.run = async function (sql, params) {
        if (!injectedReconciliationFailure && String(sql).includes('INSERT INTO folders')
            && params?.[0] === 'partial-subfolder') {
            injectedReconciliationFailure = true;
            throw new Error('injected staged reconciliation failure');
        }
        return originalDatabaseRun.call(this, sql, params);
    };
    try {
        const partialFailureResponse = await app.request(endpoint);
        assert.equal(partialFailureResponse.status, 200);
        assert.equal((await partialFailureResponse.json()).sync?.pending, true);
        await app.settle();
    } finally {
        Database.prototype.run = originalDatabaseRun;
    }
    assert.equal(injectedReconciliationFailure, true, 'the failure occurs after snapshot staging starts');
    const afterPartialFailureResponse = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    const afterPartialFailure = await afterPartialFailureResponse.json();
    assert.equal(afterPartialFailure.sync?.failed, true);
    assert.deepEqual(afterPartialFailure.contents.files.map(file => file.name), ['updated.txt']);
    assert.deepEqual(afterPartialFailure.contents.folders.map(folder => folder.name), ['new-subfolder']);
    assert.equal((await app.db.get(
        'SELECT completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
        [app.accounts.tester.id, created.folder.id]
    )).completed_token, publishedToken);

    const completedTokenBeforeFailure = publishedToken;
    dav.objects.delete('/library/updated.txt');
    dav.objects.delete('/library/partial-new.txt');
    dav.objects.set('/library/failed-refresh.txt', Buffer.from('must not publish'));
    dav.failNext('PROPFIND', '/library', 503, 'remote unavailable');
    const failedRefresh = await app.request(endpoint);
    assert.equal(failedRefresh.status, 200, 'a refresh failure does not fail the folder browse');
    await app.settle();
    const afterFailureResponse = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    const afterFailure = await afterFailureResponse.json();
    assert.equal(afterFailure.sync?.pending, false);
    assert.equal(afterFailure.sync?.failed, true);
    assert.deepEqual(afterFailure.contents.files.map(file => file.name), ['updated.txt'],
        'failed reconciliation retains the last published complete snapshot');
    const stateAfterFailure = await app.db.get(
        'SELECT completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
        [app.accounts.tester.id, created.folder.id]
    );
    assert.equal(stateAfterFailure.completed_token, completedTokenBeforeFailure,
        'a failed sync does not replace the published revision');
    const retainedSnapshot = await app.db.get(
        'SELECT sync_token FROM mounted_folder_sync_snapshots WHERE user_id = ? AND folder_id = ? AND sync_token = ?',
        [app.accounts.tester.id, created.folder.id, completedTokenBeforeFailure]
    );
    assert.equal(retainedSnapshot?.sync_token, completedTokenBeforeFailure);

    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id,
                            storage_type, storage_id, is_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'webdav', ?, 0)`,
        ['local-pending', 'local-pending.txt', 'text/plain', 'library/local-pending.txt', Date.now(), 5,
            created.folder.id, app.accounts.tester.id, 'remote']
    );
    const immediateLocal = await app.request(`${folderUrl(app, created.folder.id)}?localOnly=1`);
    assert.deepEqual((await immediateLocal.json()).contents.files.map(file => file.name),
        ['local-pending.txt', 'updated.txt'],
        'unversioned local writes remain visible while the next remote refresh is pending');

    dav.objects.set('/library/legacy-client.txt', Buffer.from('synchronous client'));
    const synchronousResponse = await app.request(`${folderUrl(app, created.folder.id)}?syncNow=1`);
    assert.equal(synchronousResponse.status, 200, await synchronousResponse.clone().text());
    assert.equal((await synchronousResponse.json()).contents.files.length, 2,
        'explicit syncNow callers still receive the remote listing');
    const state = await app.db.get(
        'SELECT status, completed_token FROM mounted_folder_sync_state WHERE user_id = ? AND folder_id = ?',
        [app.accounts.tester.id, created.folder.id]
    );
    assert.equal(state.status, 'idle');
    assert.equal(state.completed_token, null,
        'a synchronous reconciliation invalidates the older background snapshot token');
});
