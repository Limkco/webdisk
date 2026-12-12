import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { createTestApp } from './helpers/test-app.mjs';
import { startFakeS3 } from './helpers/fake-s3.mjs';

async function scan(app, body) {
    const response = await app.json('/api/admin/scan', body);
    const text = await response.text();
    await app.settle();
    return { response, text };
}

test('admin storage scan validates target and storage before streaming an import', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;

    const missingUser = await scan(app, {});
    assert.equal(missingUser.response.status, 400);
    assert.equal(missingUser.text, JSON.stringify({ success: false, message: 'User ID is required' }));

    const missingType = await scan(app, { userId });
    assert.equal(missingType.response.status, 400);
    assert.equal(missingType.text, JSON.stringify({ success: false, message: '未指定存储类型且系统未配置默认存储' }));

    const absentUser = await scan(app, { userId: 999999, storageType: 'r2' });
    assert.equal(absentUser.response.status, 404);
    assert.equal(absentUser.text, JSON.stringify({ success: false, message: '用户不存在' }));

    const invalidStorage = await scan(app, { userId, storageType: 'unknown' });
    assert.equal(invalidStorage.response.status, 400);
    assert.match(invalidStorage.text, /未知的存储类型/);
});

test('admin R2 scan streams imported, skipped, and ignored remote objects', async t => {
    const userId = 1;
    const listed = [];
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: {
            R2: {
                async list(options) {
                    listed.push(options);
                    return {
                        objects: [
                            { key: `${userId}/existing.txt`, size: 4, uploaded: new Date(1000) },
                            { key: `${userId}/new-file.bin`, size: 1024, uploaded: new Date(2000) },
                            { key: `${userId}/.hidden`, size: 1 },
                            { key: `${userId}/`, size: 1 }
                        ],
                        truncated: false
                    };
                }
            }
        }
    });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    await app.db.run(
        `INSERT INTO files (message_id, fileName, mimetype, file_id, date, size, folder_id, user_id, storage_type, is_deleted)
         VALUES ('existing-row', 'existing.txt', 'text/plain', ?, ?, 4, ?, ?, 'r2', 0)`,
        [`${userId}/existing.txt`, Date.now(), rootId, userId]
    );

    const result = await scan(app, { userId, storageType: 'r2' });
    assert.equal(result.response.status, 200);
    assert.match(result.response.headers.get('content-type'), /^text\/plain/);
    assert.match(result.text, /远程存储中发现 4 个文件/);
    assert.match(result.text, /\[导入\] new-file\.bin \(1 KB\)/);
    assert.match(result.text, /扫描完成！新增: 1, 跳过: 3/);
    assert.deepEqual(listed, [{ prefix: `${userId}/`, limit: 1000, cursor: undefined }]);

    const imported = await app.db.get(
        `SELECT fileName, file_id, storage_type, storage_id, size, folder_id FROM files WHERE message_id != 'existing-row' AND fileName = 'new-file.bin'`
    );
    assert.deepEqual(imported, {
        fileName: 'new-file.bin', file_id: `${userId}/new-file.bin`, storage_type: 'r2', storage_id: 'r2', size: 1024, folder_id: rootId
    });
});

test('admin scan restores remote directory paths and maps generated object keys back to existing folder IDs', async t => {
    let app;
    const listed = [];
    app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: {
            async list(options) {
                listed.push(options);
                const userId = app.accounts.tester.id;
                return {
                    objects: [
                        { key: `${userId}/projects/2025/report.pdf`, size: 12 },
                        { key: `${userId}/projects/2025/summary.pdf`, size: 14 },
                        { key: `${userId}/${knownFolderId}/legacy-random-key.bin`, size: 7 },
                        { key: `${userId}/archive/deep/random-key.dat`, size: 9 },
                        { key: `${userId}/.private/secret.txt`, size: 1 },
                        { key: `${userId}/visible/.private/secret.txt`, size: 1 },
                        { key: `${userId}/empty-directory/`, size: 0 },
                        { key: `${userId}/other-source/conflict.txt`, size: 5 }
                    ],
                    truncated: false
                };
            }
        } }
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const knownFolder = await createFolder(app.db, 'Known Folder', rootId, userId, 'r2');
    const knownFolderId = knownFolder.id;
    await createFolder(app.db, 'other-source', rootId, userId, 'not-the-selected-source');

    const result = await scan(app, { userId, storageType: 'r2' });
    assert.equal(result.response.status, 200, result.text);
    assert.match(result.text, /Known Folder\/legacy-random-key\.bin/,
        'the userId/folderId/object convention maps to the original local directory');
    assert.match(result.text, /projects\/2025\/report\.pdf/);
    assert.match(result.text, /扫描完成！新增: 4, 跳过: 4/);
    assert.deepEqual(listed, [{ prefix: `${userId}/`, limit: 1000, cursor: undefined }]);

    const projects = await app.db.get(
        'SELECT id, parent_id, storage_id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, 'projects', rootId]
    );
    const archive = await app.db.get(
        'SELECT id, parent_id, storage_id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, 'archive', rootId]
    );
    const deep = await app.db.get(
        'SELECT id, parent_id, storage_id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, 'deep', archive.id]
    );
    const year = await app.db.get(
        'SELECT id, parent_id, storage_id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, '2025', projects.id]
    );
    assert.deepEqual(projects, { id: projects.id, parent_id: rootId, storage_id: 'r2' });
    assert.deepEqual(archive, { id: archive.id, parent_id: rootId, storage_id: 'r2' });
    assert.deepEqual(deep, { id: deep.id, parent_id: archive.id, storage_id: 'r2' });
    assert.deepEqual(year, { id: year.id, parent_id: projects.id, storage_id: 'r2' });
    const files = await app.db.all(
        'SELECT fileName, file_id, folder_id, storage_id FROM files WHERE user_id = ? ORDER BY fileName',
        [userId]
    );
    assert.deepEqual(files.map(file => [file.fileName, file.file_id, file.folder_id, file.storage_id]), [
        ['legacy-random-key.bin', `${userId}/${knownFolderId}/legacy-random-key.bin`, knownFolderId, 'r2'],
        ['random-key.dat', `${userId}/archive/deep/random-key.dat`, deep.id, 'r2'],
        ['report.pdf', `${userId}/projects/2025/report.pdf`, year.id, 'r2'],
        ['summary.pdf', `${userId}/projects/2025/summary.pdf`, year.id, 'r2']
    ]);
    assert.equal(await app.db.get('SELECT id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, String(knownFolderId), rootId]), null, 'folder IDs are not recreated as visible directory names');
    assert.equal(await app.db.get('SELECT id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, 'visible', rootId]), null, 'a hidden nested directory is rejected before creating partial folders');
    assert.equal(await app.db.get('SELECT id FROM folders WHERE user_id = ? AND name = ? AND parent_id = ?',
        [userId, 'empty-directory', rootId]), null, 'directory markers do not create local folders');

    const repeated = await scan(app, { userId, storageType: 'r2' });
    assert.equal(repeated.response.status, 200, repeated.text);
    assert.match(repeated.text, /新增: 0, 跳过: 8/,
        'repeated scans reuse the same mapped folders and do not duplicate file indexes');
    assert.equal(await app.db.get('SELECT COUNT(*) AS count FROM files WHERE user_id = ?', [userId]).then(row => row.count), 4);
});

test('multi-source scan selects the exact same-type adapter and records its source identity', async t => {
    const first = await startFakeS3();
    const second = await startFakeS3();
    t.after(() => { first.server.close(); second.server.close(); });
    const app = await createTestApp({ config: {
        defaultStorageId: 's3-first',
        storages: [
            { id: 's3-first', type: 's3', name: 'First S3', enabled: true,
                config: { endpoint: first.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } },
            { id: 's3-second', type: 's3', name: 'Second S3', enabled: true,
                config: { endpoint: second.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }
        ]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const key = `${userId}/${rootId}/same-key.bin`;
    first.objects.set(key, { body: Buffer.from('first'), type: 'application/octet-stream' });
    second.objects.set(key, { body: Buffer.from('second'), type: 'application/octet-stream' });

    const ambiguous = await scan(app, { userId, storageType: 's3' });
    assert.equal(ambiguous.response.status, 400);
    assert.match(ambiguous.text, /多个存储源.*storageId/);

    const importedSecond = await scan(app, { userId, storageId: 's3-second' });
    assert.equal(importedSecond.response.status, 200);
    assert.match(importedSecond.text, /扫描完成！新增: 1/);
    const secondRow = await app.db.get(
        'SELECT fileName, file_id, storage_type, storage_id FROM files WHERE storage_id = ?', ['s3-second']
    );
    assert.deepEqual(secondRow, {
        fileName: 'same-key.bin', file_id: key, storage_type: 's3', storage_id: 's3-second'
    });

    const importedFirst = await scan(app, { userId, storageId: 's3-first' });
    assert.equal(importedFirst.response.status, 200);
    assert.match(importedFirst.text, /扫描完成！新增: 1/,
        'an identical key on another configured source is not treated as already imported');
    const rows = await app.db.all('SELECT storage_id, file_id FROM files ORDER BY storage_id');
    assert.deepEqual(rows, [
        { storage_id: 's3-first', file_id: key },
        { storage_id: 's3-second', file_id: key }
    ]);
});

test('multi-source reconciliation scopes missing references, versions, and orphan deletion to one source', async t => {
    const first = await startFakeS3();
    const second = await startFakeS3();
    t.after(() => { first.server.close(); second.server.close(); });
    const app = await createTestApp({ config: {
        defaultStorageId: 's3-first',
        storages: [
            { id: 's3-first', type: 's3', name: 'First S3', enabled: true,
                config: { endpoint: first.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } },
            { id: 's3-second', type: 's3', name: 'Second S3', enabled: true,
                config: { endpoint: second.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }
        ]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const firstKey = `${userId}/${rootId}/first-live.bin`;
    const secondKey = `${userId}/${rootId}/second-live.bin`;
    const secondVersionKey = `${userId}/${rootId}/second-version.bin`;
    first.objects.set(firstKey, { body: Buffer.from('first'), type: 'application/octet-stream' });
    first.objects.set(secondKey, { body: Buffer.from('orphan in first'), type: 'application/octet-stream' });
    first.objects.set(secondVersionKey, { body: Buffer.from('orphan version in first'), type: 'application/octet-stream' });
    second.objects.set(secondKey, { body: Buffer.from('second'), type: 'application/octet-stream' });
    second.objects.set(secondVersionKey, { body: Buffer.from('second version'), type: 'application/octet-stream' });

    await addFile(app.db, {
        message_id: 'first-live', fileName: 'first-live.bin', mimetype: 'application/octet-stream',
        file_id: firstKey, date: Date.now(), size: 5
    }, rootId, userId, 's3', 's3-first');
    await addFile(app.db, {
        message_id: 'second-live', fileName: 'second-live.bin', mimetype: 'application/octet-stream',
        file_id: secondKey, date: Date.now(), size: 6
    }, rootId, userId, 's3', 's3-second');
    await app.db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, storage_type, storage_id, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['second-live', userId, secondVersionKey, 's3', 's3-second', 14, Date.now()]
    );

    const ignoredTruthyString = await app.json('/api/admin/reconcile', {
        userId, storageId: 's3-first', deleteOrphans: 'false'
    });
    assert.equal(ignoredTruthyString.status, 200, await ignoredTruthyString.clone().text());
    const firstReport = await ignoredTruthyString.json();
    assert.equal(firstReport.report.checked, 1, 'other same-type source files do not get HEADed here');
    assert.deepEqual(firstReport.report.missing, []);
    assert.equal(firstReport.report.storageId, 's3-first');
    assert.equal(firstReport.report.storageName, 'First S3');
    assert.deepEqual(firstReport.report.orphans.map(item => item.fileId), [secondKey, secondVersionKey],
        'references from another source do not mask source-local orphans');
    assert.equal(firstReport.removedOrphans, 0);
    assert.equal(first.objects.has(secondKey), true, 'a truthy string must not trigger destructive cleanup');

    const scanWithLegacyFlag = await app.json('/api/admin/reconcile', {
        userId, storageId: 's3-first', deleteOrphans: true
    });
    assert.equal(scanWithLegacyFlag.status, 200, await scanWithLegacyFlag.clone().text());
    assert.equal((await scanWithLegacyFlag.json()).removedOrphans, 0);
    assert.equal(first.objects.has(secondKey), true, 'the scan endpoint is read-only even when given the legacy deletion flag');
    assert.equal(first.objects.has(secondVersionKey), true);
    const lateOrphanKey = `${userId}/${rootId}/appeared-after-scan.bin`;
    first.objects.set(lateOrphanKey, { body: Buffer.from('late orphan'), type: 'application/octet-stream' });

    const deleted = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 's3-first', action: 'deleteOrphans', orphans: [secondKey, secondVersionKey]
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    const deletedResult = await deleted.json();
    assert.equal(deletedResult.removedOrphans, 2);
    assert.equal(deletedResult.skippedOrphans, 0, 'all approved objects remained orphans; the new object was not part of the approved set');
    assert.equal(first.objects.has(secondKey), false);
    assert.equal(first.objects.has(secondVersionKey), false);
    assert.equal(first.objects.has(lateOrphanKey), true, 'new objects not in the reviewed scan are not deleted');
    assert.equal(second.objects.has(secondKey), true, 'deleting source-local orphans leaves the other source untouched');
    assert.equal(second.objects.has(secondVersionKey), true);
});

test('missing-record cleanup is source-scoped, removes local metadata, and leaves remote version objects for explicit orphan cleanup', async t => {
    const first = await startFakeS3();
    const second = await startFakeS3();
    t.after(() => { first.server.close(); second.server.close(); });
    const app = await createTestApp({ config: {
        defaultStorageId: 's3-first',
        storages: [
            { id: 's3-first', type: 's3', name: 'First S3', enabled: true,
                config: { endpoint: first.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } },
            { id: 's3-second', type: 's3', name: 'Second S3', enabled: true,
                config: { endpoint: second.endpoint, bucketName: 'bucket', accessKeyId: 'key', secretAccessKey: 'secret' } }
        ]
    } });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const missingKey = `${userId}/${rootId}/missing.bin`;
    const liveOtherSourceKey = `${userId}/${rootId}/other-source.bin`;
    const otherSourceVersionKey = `${userId}/${rootId}/other-source-version.bin`;
    const versionKey = `${userId}/${rootId}/historical-version.bin`;
    const messageId = 'missing-file-row';
    const otherMessageId = 'other-source-row';
    first.objects.set(versionKey, { body: Buffer.from('old version'), type: 'application/octet-stream' });
    second.objects.set(liveOtherSourceKey, { body: Buffer.from('other source'), type: 'application/octet-stream' });
    second.objects.set(otherSourceVersionKey, { body: Buffer.from('other source version'), type: 'application/octet-stream' });
    await addFile(app.db, {
        message_id: messageId, fileName: 'missing.bin', mimetype: 'application/octet-stream',
        file_id: missingKey, date: Date.now(), size: 7
    }, rootId, userId, 's3', 's3-first');
    await addFile(app.db, {
        message_id: otherMessageId, fileName: 'other-source.bin', mimetype: 'application/octet-stream',
        file_id: liveOtherSourceKey, date: Date.now(), size: 12
    }, rootId, userId, 's3', 's3-second');
    await app.db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, storage_type, storage_id, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [messageId, userId, versionKey, 's3', 's3-first', 11, Date.now()]
    );
    await app.db.run(
        `INSERT INTO file_versions (message_id, user_id, file_id, storage_type, storage_id, size, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [messageId, userId, otherSourceVersionKey, 's3', 's3-second', 21, Date.now()]
    );
    await app.db.run(
        `INSERT INTO shares (token, item_type, item_id, user_id, created_at)
         VALUES (?, 'file', ?, ?, ?)`,
        ['share-missing-file-row', messageId, userId, Date.now()]
    );

    const scanResponse = await app.json('/api/admin/reconcile', { userId, storageId: 's3-first' });
    assert.equal(scanResponse.status, 200, await scanResponse.clone().text());
    const report = (await scanResponse.json()).report;
    assert.deepEqual(report.missing.map(item => item.messageId), [messageId]);
    assert.deepEqual(report.orphans, [], 'a referenced historical version is not initially an orphan');

    const cleanup = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 's3-first', action: 'cleanupMissing',
        missing: report.missing.map(item => ({ messageId: item.messageId, fileId: item.fileId }))
    });
    assert.equal(cleanup.status, 200, await cleanup.clone().text());
    assert.deepEqual((await cleanup.json()).removedMissing, 1);
    assert.equal(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', [messageId]), null);
    assert.ok(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', [otherMessageId]),
        'a file record on another source must remain untouched');
    assert.equal(await app.db.get('SELECT token FROM shares WHERE token = ?', ['share-missing-file-row']), null);
    assert.equal(await app.db.get('SELECT file_id FROM file_versions WHERE message_id = ? AND storage_id = ?', [messageId, 's3-first']), null);
    assert.deepEqual(await app.db.get('SELECT file_id FROM file_versions WHERE message_id = ? AND storage_id = ?', [messageId, 's3-second']), {
        file_id: otherSourceVersionKey
    }, 'versions belonging to another source must remain even when they share a message ID');
    assert.equal(first.objects.has(versionKey), true, 'record cleanup must not delete a historical object from remote storage');
    assert.equal(second.objects.has(liveOtherSourceKey), true);
    assert.equal(second.objects.has(otherSourceVersionKey), true);

    const afterCleanup = await app.json('/api/admin/reconcile', { userId, storageId: 's3-first' });
    assert.equal(afterCleanup.status, 200, await afterCleanup.clone().text());
    const afterCleanupReport = (await afterCleanup.json()).report;
    assert.deepEqual(afterCleanupReport.orphans.map(item => item.fileId), [versionKey],
        'the retained historical object becomes an orphan only after its local version metadata is removed');
    const deleteVersionObject = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 's3-first', action: 'deleteOrphans',
        orphans: afterCleanupReport.orphans.map(item => item.fileId)
    });
    assert.equal(deleteVersionObject.status, 200, await deleteVersionObject.clone().text());
    assert.equal((await deleteVersionObject.json()).removedOrphans, 1);
    assert.equal(first.objects.has(versionKey), false);
    assert.equal(second.objects.has(liveOtherSourceKey), true);
});

test('missing-record cleanup skips permission and network errors, including errors during the final HEAD recheck', async t => {
    const headCounts = new Map();
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: {
            async head(key) {
                const count = (headCounts.get(key) || 0) + 1;
                headCounts.set(key, count);
                if (key.endsWith('/access-denied.bin')) throw new Error('403 AccessDenied');
                if (key.endsWith('/empty-error.bin')) throw new Error('');
                if (key.endsWith('/flaky.bin') && count >= 3) throw new Error('network timeout');
                return null;
            },
            async list() { return { objects: [], truncated: false }; }
        } }
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const deniedId = 'access-denied-record';
    const emptyErrorId = 'empty-error-record';
    const flakyId = 'flaky-record';
    const deniedKey = `${userId}/${rootId}/access-denied.bin`;
    const emptyErrorKey = `${userId}/${rootId}/empty-error.bin`;
    const flakyKey = `${userId}/${rootId}/flaky.bin`;
    await addFile(app.db, {
        message_id: deniedId, fileName: 'access-denied.bin', mimetype: 'application/octet-stream',
        file_id: deniedKey, date: Date.now(), size: 4
    }, rootId, userId, 'r2', 'r2');
    await addFile(app.db, {
        message_id: emptyErrorId, fileName: 'empty-error.bin', mimetype: 'application/octet-stream',
        file_id: emptyErrorKey, date: Date.now(), size: 5
    }, rootId, userId, 'r2', 'r2');
    await addFile(app.db, {
        message_id: flakyId, fileName: 'flaky.bin', mimetype: 'application/octet-stream',
        file_id: flakyKey, date: Date.now(), size: 5
    }, rootId, userId, 'r2', 'r2');

    const scanResponse = await app.json('/api/admin/reconcile', { userId, storageId: 'r2' });
    assert.equal(scanResponse.status, 200, await scanResponse.clone().text());
    const missing = (await scanResponse.json()).report.missing;
    assert.equal(missing.length, 3);
    assert.match(missing.find(item => item.messageId === deniedId).error, /AccessDenied/);
    assert.equal(missing.find(item => item.messageId === emptyErrorId).error, '对象状态检查失败',
        'an exception with an empty message must remain an error rather than become a confirmed absence');
    assert.equal(missing.find(item => item.messageId === flakyId).error, null);

    const cleanup = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 'r2', action: 'cleanupMissing',
        missing: missing.filter(item => item.error == null).map(item => ({ messageId: item.messageId, fileId: item.fileId }))
    });
    assert.equal(cleanup.status, 200, await cleanup.clone().text());
    const result = await cleanup.json();
    assert.equal(result.removedMissing, 0);
    assert.equal(result.skippedMissing, 1);
    assert.ok(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', [deniedId]));
    assert.ok(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', [emptyErrorId]));
    assert.ok(await app.db.get('SELECT message_id FROM files WHERE message_id = ?', [flakyId]));
    assert.equal(headCounts.get(deniedKey), 2, 'permission failures are not retried as if the object were absent');
    assert.equal(headCounts.get(emptyErrorKey), 2, 'empty error messages are preserved as failed checks');
    assert.equal(headCounts.get(flakyKey), 3, 'a transient error during the final verification does not trigger deletion');
});

test('reconciliation refuses to expose or delete foreign-user, unsafe, hidden, and directory-marker keys', async t => {
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: {
            async list(options) {
                assert.equal(options.prefix, `${app.accounts.tester.id}/`);
                return { objects: [
                    { key: `${app.accounts.tester.id}/orphan.bin`, size: 4 },
                    { key: `${app.accounts.tester.id + 1}/other-user.bin`, size: 5 },
                    { key: `${app.accounts.tester.id}/../${app.accounts.tester.id + 1}/escape.bin`, size: 6 },
                    { key: `${app.accounts.tester.id}/.hidden`, size: 7 },
                    { key: `${app.accounts.tester.id}/private/.hidden/nested.bin`, size: 8 },
                    { key: `${app.accounts.tester.id}/directory/`, size: 0 }
                ], truncated: false };
            },
            async delete(keys) { deleted.push(keys); }
        } }
    });
    t.after(() => app.d1.close());
    const deleted = [];
    const userId = app.accounts.tester.id;
    const submittedCandidates = [
        `${userId}/orphan.bin`, `${userId + 1}/other-user.bin`,
        `${userId}/../${userId + 1}/escape.bin`, `${userId}/.hidden`,
        `${userId}/private/.hidden/nested.bin`, `${userId}/directory/`
    ];

    const response = await app.json('/api/admin/reconcile', {
        userId, storageId: 'r2', deleteOrphans: true
    });
    assert.equal(response.status, 200, await response.clone().text());
    const body = await response.json();
    assert.deepEqual(body.report.orphans.map(orphan => orphan.fileId), [`${userId}/orphan.bin`]);
    assert.equal(body.removedOrphans, 0, 'scanning must not delete any object');
    assert.deepEqual(deleted, [], 'the read-only scan never calls the storage deletion API');

    const cleanup = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 'r2', action: 'deleteOrphans', orphans: submittedCandidates
    });
    assert.equal(cleanup.status, 200, await cleanup.clone().text());
    assert.equal((await cleanup.json()).removedOrphans, 1);
    assert.deepEqual(deleted, [[`${userId}/orphan.bin`]], 'deletion is locally constrained to safe objects in the selected user namespace');
});

test('orphan deletion refuses to proceed when the server-side re-scan cannot list storage', async t => {
    const deleted = [];
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: {
            async list() { throw new Error('bucket permission denied'); },
            async delete(keys) { deleted.push(keys); }
        } }
    });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const response = await app.json('/api/admin/reconcile/action', {
        userId, storageId: 'r2', action: 'deleteOrphans', orphans: [`${userId}/1/old-orphan.bin`]
    });
    assert.equal(response.status, 409, await response.clone().text());
    assert.match((await response.json()).message, /未完成，未删除任何对象/);
    assert.deepEqual(deleted, [], 'a failed re-scan never reaches the deletion API');
});

test('admin scan reports asynchronous listing failures in the stream and service log', async t => {
    const app = await createTestApp({
        config: { storageMode: 'r2' },
        env: { R2: { async list() { throw new Error('bucket temporarily unavailable'); } } }
    });
    t.after(() => app.d1.close());
    const originalError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    let result;
    try {
        result = await scan(app, { userId: app.accounts.tester.id });
    } finally {
        console.error = originalError;
    }

    assert.equal(result.response.status, 200);
    assert.match(result.text, /正在连接 r2 存储/);
    assert.match(result.text, /扫描失败，请查看服务端日志/);
    assert.ok(errors.some(args => args[0] === 'Scan import failed:'
        && /bucket temporarily unavailable/.test(args[1]?.message)));
});
