import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import {
    createShare,
    deleteSharesForItems,
    getShare,
    getShareItem,
    incrementShareView,
    listShares,
    normalizeMaxDownloads,
    resolveExpiry,
    revokeAllShares,
    revokeShare,
    revokeSharesForItem
} from '../src/shares.js';
import { createTestApp } from './helpers/test-app.mjs';

test('share helper validation, list/revoke branches, expiry fallbacks, and view-counter failures are explicit', async t => {
    const now = 1_800_000_000_000;
    const day = 24 * 60 * 60 * 1000;
    assert.equal(resolveExpiry('unknown-value', null, now), now + day,
        'unrecognized expiry codes fall back to the standard one-day duration');
    assert.equal(resolveExpiry('30d', null, now), now + 30 * day);
    assert.equal(resolveExpiry('custom', now + 1234.9, now), now + 1234);
    assert.throws(() => resolveExpiry('custom', now + 365 * day + 1, now), /不能超过 1 年/);

    for (const empty of [null, undefined, '', 0, '0']) assert.equal(normalizeMaxDownloads(empty), null);
    assert.equal(normalizeMaxDownloads('00'), null, 'numeric zero strings normalize through the parsed-value branch');
    assert.equal(normalizeMaxDownloads(1_000_001), 1_000_000);
    assert.throws(() => normalizeMaxDownloads(-1), /非负整数/);
    assert.throws(() => normalizeMaxDownloads('not-a-number'), /非负整数/);

    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const first = await createFolder(app.db, 'first-share-target', rootId, userId);
    const second = await createFolder(app.db, 'second-share-target', rootId, userId);

    await assert.rejects(createShare(app.db, { itemType: 'other', itemId: 1, userId }), /无效的分享类型/);
    await assert.rejects(createShare(app.db, { itemType: 'folder', itemId: 'bad-id', userId }), /无效的文件夹 ID/);
    await assert.rejects(createShare(app.db, { itemType: 'file', itemId: 'missing', userId, password: 'p'.repeat(129) }), /密码过长/);
    assert.deepEqual(await createShare(app.db, { itemType: 'file', itemId: 'missing-file', userId }), {
        success: false, message: '项目未找到或已删除'
    });
    assert.deepEqual(await createShare(app.db, { itemType: 'folder', itemId: 999999, userId }), {
        success: false, message: '项目未找到或已删除'
    });

    const firstShare = await createShare(app.db, {
        itemType: 'folder', itemId: first.id, userId, expiresIn: '30d', maxDownloads: '00'
    });
    const secondShare = await createShare(app.db, { itemType: 'folder', itemId: second.id, userId, expiresIn: 'never' });
    await addFile(app.db, {
        message_id: 'helper-share-file', fileName: 'helper.txt', mimetype: 'text/plain',
        file_id: 'helper-object', date: now, size: 12
    }, rootId, userId, 'webdav');
    const fileShare = await createShare(app.db, {
        itemType: 'file', itemId: 'helper-share-file', userId, maxDownloads: 1, password: 'secret'
    });
    assert.equal(firstShare.maxDownloads, null);
    assert.equal((await getShare(app.db, firstShare.token)).token, firstShare.token);
    assert.equal(await getShare(app.db, null), null);
    assert.equal(await getShare(app.db, 123), null);
    assert.equal(await getShare(app.db, 'missing-token'), null);
    assert.equal(await getShareItem(app.db, null), null);
    assert.equal((await getShareItem(app.db, await getShare(app.db, firstShare.token))).name, 'first-share-target');
    assert.equal((await getShareItem(app.db, await getShare(app.db, fileShare.token))).fileName, 'helper.txt');

    await app.db.run('UPDATE shares SET download_count = 1 WHERE token = ?', [fileShare.token]);
    const listed = await listShares(app.db, userId);
    assert.equal(listed.find(row => row.token === firstShare.token).name, 'first-share-target');
    assert.equal(listed.find(row => row.token === fileShare.token).name, 'helper.txt');
    assert.equal(listed.find(row => row.token === fileShare.token).hasPassword, true);
    assert.equal(listed.find(row => row.token === fileShare.token).exhausted, true);
    assert.equal(listed.find(row => row.token === secondShare.token).expiresAt, null);

    assert.equal(await revokeShare(app.db, 'missing-token', userId), false);
    assert.equal(await revokeSharesForItem(app.db, 'folder', 999999, userId), 0);
    assert.equal(await revokeAllShares(app.db, userId), 3);
    assert.equal(await revokeAllShares(app.db, userId), 0, 'revoking an empty share set is a safe no-op');

    await createShare(app.db, { itemType: 'folder', itemId: first.id, userId });
    await createShare(app.db, { itemType: 'folder', itemId: second.id, userId });
    assert.equal(await deleteSharesForItems(app.db, 'folder', ['', null], userId), 0);
    assert.equal(await deleteSharesForItems(app.db, 'folder', [first.id], userId), 1);
    assert.equal(await deleteSharesForItems(app.db, 'folder', [second.id]), 1,
        'omitting userId deletes matching item shares across owners');
    assert.equal(await deleteSharesForItems(app.db, 'folder', null), 0);
    assert.equal(await deleteSharesForItems(app.db, 'file', Array.from({ length: 110 }, (_, i) => `missing-${i}`)), 0,
        'large item id lists are safely split into parameter-limit chunks');

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        await assert.doesNotReject(incrementShareView({
            async run() { throw new Error('metrics database unavailable'); }
        }, 'missing-token'));
    } finally {
        console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][0], '分享访问计数失败:');
    assert.match(warnings[0][1], /metrics database unavailable/);
});
