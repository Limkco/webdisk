import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';
import {
    addVersion,
    deleteVersion,
    deleteVersionsForUser,
    getVersion,
    getVersionsForFile,
    getVersionsForFiles,
    listVersions,
    pruneVersions
} from '../src/versions.js';

test('version helper no-op and lookup branches do not delete or return unrelated rows', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    assert.deepEqual(await addVersion({ async run() { return { meta: {} }; } }, {
        messageId: 'missing-row-id', userId, fileId: 'key'
    }), { id: 0 });

    assert.deepEqual(await getVersionsForFiles(app.db, [], userId), []);
    assert.deepEqual(await getVersionsForFile(app.db, 'missing', userId), []);
    assert.deepEqual(await listVersions(app.db, 'missing', userId), []);
    assert.equal(await getVersion(app.db, 999, 'missing', userId), null);
    assert.equal(await deleteVersion(app.db, 999, userId), false);
    assert.deepEqual(await pruneVersions(app.db, 'missing', userId), []);

    const first = await addVersion(app.db, {
        messageId: 'versioned', userId, fileId: 'old-a', size: 1
    });
    const second = await addVersion(app.db, {
        messageId: 'versioned', userId, fileId: 'old-b', size: 2
    });
    assert.ok(first.id > 0 && second.id > first.id);
    assert.equal((await getVersion(app.db, first.id, 'versioned', userId)).file_id, 'old-a');
    assert.equal((await getVersionsForFile(app.db, 'versioned', userId)).length, 2);
    assert.equal((await getVersionsForFiles(app.db, ['versioned'], userId)).length, 2);
    assert.deepEqual((await pruneVersions(app.db, 'versioned', userId, 1)).map(row => row.file_id), ['old-a']);
    assert.equal((await getVersionsForFile(app.db, 'versioned', userId)).length, 1);
    assert.equal(await deleteVersion(app.db, second.id, userId), true);
    assert.equal(await deleteVersion(app.db, second.id, userId), false);

    const otherUserId = (await app.db.run(
        `INSERT INTO users (username, password, is_admin, max_storage_bytes, permissions) VALUES (?, ?, 0, ?, ?)`,
        ['versions-other-user', 'not-a-login-hash', 1073741824, JSON.stringify({})]
    )).meta.last_row_id;
    const other = await addVersion(app.db, {
        messageId: 'other-file', userId: otherUserId, fileId: 'preserved'
    });
    await deleteVersionsForUser(app.db, userId);
    assert.equal((await getVersion(app.db, other.id, 'other-file', otherUserId)).file_id, 'preserved');
    assert.deepEqual(await getVersionsForFile(app.db, 'versioned', userId), []);
});
