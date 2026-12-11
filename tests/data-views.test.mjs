import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';
import {
    addFile,
    createFolder,
    getAllFolders,
    getFolder,
    getFolderContents,
    getItemsByTag,
    getPublicFolderContents,
    getRecentItems,
    getRootFolder,
    getStarredItems,
    listTags,
    markFileOpened,
    searchItems,
    setItemMeta
} from '../src/data.js';

async function insertFile(db, userId, folderId, messageId, fileName, options = {}) {
    await addFile(db, {
        message_id: messageId,
        fileName,
        mimetype: 'text/plain',
        file_id: `objects/${messageId}`,
        date: options.date ?? Date.now(),
        size: options.size ?? 1,
        thumb_file_id: null,
        tg_message_id: null
    }, folderId, userId, 'webdav', options.storageId ?? null);
    if (options.deleted) await db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), messageId]);
    if (options.tags) await setItemMeta(db, 'file', messageId, { tags: options.tags }, userId);
    if (options.starred) await setItemMeta(db, 'file', messageId, { starred: true }, userId);
    if (options.opened) await markFileOpened(db, messageId, userId);
}

test('folder, public, search, and full-folder listings enforce locked and hidden ancestry filters', async (t) => {
    const app = await createTestApp({ users: [
        { username: 'tester', password: 'password123', isAdmin: true, session: 'owner-session' },
        { username: 'alice', password: 'password123', session: 'alice-session' }
    ] });
    t.after(() => app.d1.close());
    const owner = app.accounts.tester;
    const alice = app.accounts.alice;
    const db = app.db;

    const visible = await createFolder(db, 'Visible', alice.rootId, alice.id);
    const locked = await createFolder(db, 'Locked', alice.rootId, alice.id);
    await db.run('UPDATE folders SET password = ? WHERE id = ?', ['secret-hash', locked.id]);
    const nested = await createFolder(db, 'Nested', locked.id, alice.id);
    const remoteMount = await createFolder(db, 'Remote', owner.rootId, owner.id);
    await db.run('UPDATE folders SET mount_source_id = ?, mount_path = ? WHERE id = ?', ['source-a', '/remote', remoteMount.id]);
    const alias = await createFolder(db, 'Shared alias', alice.rootId, alice.id);
    await db.run(
        'INSERT INTO mount_aliases (mount_folder_id, owner_user_id, user_id, alias_folder_id, created_at) VALUES (?, ?, ?, ?, ?)',
        [remoteMount.id, owner.id, alice.id, alias.id, Date.now()]
    );
    await db.run(
        'INSERT INTO mount_folder_hides (mount_folder_id, user_id, hidden_by, created_at) VALUES (?, ?, ?, ?)',
        [remoteMount.id, alice.id, owner.id, Date.now()]
    );

    await insertFile(db, alice.id, alice.rootId, 'root-file', 'root.txt', { tags: 'blue', starred: true, opened: true });
    await insertFile(db, alice.id, visible.id, 'visible-file', 'visible.txt', { tags: 'red,blue,red', starred: true, opened: true });
    await insertFile(db, alice.id, locked.id, 'locked-file', 'locked.txt', { tags: 'secret', starred: true, opened: true });
    await insertFile(db, alice.id, nested.id, 'nested-file', 'nested.txt', { tags: 'secret', opened: true });
    await insertFile(db, alice.id, alias.id, 'hidden-file', 'hidden.txt', { tags: 'hidden', starred: true });
    await insertFile(db, alice.id, visible.id, 'trashed-file', 'trashed.txt', { deleted: true, tags: 'trash' });

    assert.deepEqual(await getRootFolder(db, alice.id), { id: alice.rootId });
    assert.equal(await getFolder(db, alias.id, alice.id), null, 'hidden aliases are not visible by default');
    assert.equal((await getFolder(db, alias.id, alice.id, { allowHiddenMounts: true })).id, alias.id);

    const context = await (await import('../src/data.js')).getMountContext(db, alias.id, alice.id);
    assert.equal(context.isHidden, true);
    assert.equal(context.isOwner, false);
    assert.equal(context.sourceId, 'source-a');
    assert.equal((await (await import('../src/data.js')).getMountContext(db, null, alice.id)), null);

    const defaultContents = await getFolderContents(db, alice.rootId, alice.id);
    assert.deepEqual(defaultContents.folders.map(folder => folder.name), ['Locked', 'Visible']);
    assert.ok(!defaultContents.files.some(file => file.message_id === 'hidden-file'));
    assert.equal(defaultContents.folders.find(folder => folder.id === locked.id).is_locked, 1);
    const withHidden = await getFolderContents(db, alice.rootId, alice.id, { allowHiddenMounts: true });
    assert.ok(withHidden.folders.some(folder => folder.id === alias.id && folder.is_foreign_mount === 1));
    assert.deepEqual((await getFolderContents(db, alias.id, alice.id)).files, []);
    assert.equal((await getFolderContents(db, alias.id, alice.id, { allowHiddenMounts: true })).files[0].message_id, 'hidden-file');

    const publicContents = await getPublicFolderContents(db, alice.rootId, alice.id);
    assert.deepEqual(publicContents.folders.map(folder => folder.name), ['Visible']);
    assert.ok(!publicContents.files.some(file => file.id === 'hidden-file'));
    assert.ok(publicContents.files.every(file => !('file_id' in file) && !('user_id' in file)));

    const ordinaryFolders = await getAllFolders(db, alice.id);
    assert.ok(ordinaryFolders.some(folder => folder.id === visible.id));
    assert.ok(!ordinaryFolders.some(folder => [locked.id, alias.id].includes(folder.id)));
    const privilegedFolders = await getAllFolders(db, alice.id, { allowHiddenMounts: true, allowLocked: true });
    assert.ok(privilegedFolders.some(folder => folder.id === locked.id));
    assert.ok(privilegedFolders.some(folder => folder.id === alias.id));

    const results = await searchItems(db, 'txt', alice.id);
    assert.ok(results.files.some(file => file.message_id === 'visible-file'));
    assert.ok(!results.files.some(file => ['locked-file', 'nested-file', 'hidden-file', 'trashed-file'].includes(file.message_id)));
    const privilegedResults = await searchItems(db, 'txt', alice.id, { allowHiddenMounts: true, allowLocked: true });
    assert.ok(privilegedResults.files.some(file => file.message_id === 'locked-file'));
    assert.ok(privilegedResults.files.some(file => file.message_id === 'hidden-file'));

    const privilegedStarred = await getStarredItems(db, alice.id, { allowHiddenMounts: true, allowLocked: true });
    assert.ok(privilegedStarred.files.some(file => file.message_id === 'hidden-file'));
    const privilegedTags = await listTags(db, alice.id, { allowHiddenMounts: true, allowLocked: true });
    assert.ok(privilegedTags.some(tag => tag.name === 'hidden'));
});

test('starred, recent, and tag views normalize and aggregate results while respecting safe limits', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const { id: userId, rootId } = app.accounts.tester;
    const child = await createFolder(app.db, 'Child', rootId, userId);
    const locked = await createFolder(app.db, 'Locked', rootId, userId);
    await app.db.run('UPDATE folders SET password = ? WHERE id = ?', ['hash', locked.id]);

    await insertFile(app.db, userId, rootId, 'root', 'root.txt', { tags: 'blue,blue', starred: true, opened: true });
    await insertFile(app.db, userId, child.id, 'child', 'child.txt', { tags: 'red,blue', starred: true, opened: true });
    await insertFile(app.db, userId, locked.id, 'locked', 'locked.txt', { tags: 'hidden-tag', starred: true, opened: true });
    await insertFile(app.db, userId, child.id, 'untagged', 'untagged.txt', { opened: true });
    await insertFile(app.db, userId, rootId, 'deleted', 'deleted.txt', { tags: 'gone', starred: true, opened: true, deleted: true });
    await setItemMeta(app.db, 'folder', child.id, { starred: true }, userId);

    const starred = await getStarredItems(app.db, userId);
    assert.deepEqual(starred.files.map(file => file.message_id).sort(), ['child', 'root']);
    assert.ok(starred.folders.some(folder => folder.id === child.id));
    const allStarred = await getStarredItems(app.db, userId, { allowLocked: true });
    assert.ok(allStarred.files.some(file => file.message_id === 'locked'));

    const recent = await getRecentItems(app.db, userId, 10);
    assert.ok(recent.files.some(file => file.message_id === 'child'));
    assert.deepEqual(recent.folders, [], 'recent view never returns folders');
    const byTag = await getItemsByTag(app.db, userId, 'BLUE');
    assert.deepEqual(byTag.files.map(file => file.message_id).sort(), ['child', 'root']);
    assert.deepEqual(await getItemsByTag(app.db, userId, '\u0000  '), { folders: [], files: [] });

    const tags = await listTags(app.db, userId);
    assert.deepEqual(tags, [{ name: 'blue', count: 2 }, { name: 'red', count: 1 }]);
    const unlockedTags = await listTags(app.db, userId, { allowLocked: true });
    assert.ok(unlockedTags.some(tag => tag.name === 'hidden-tag'));

    const limits = [];
    const db = { async all(_sql, params) { limits.push(params.at(-1)); return []; } };
    await getRecentItems(db, userId, 0);
    await getRecentItems(db, userId, -50);
    await getRecentItems(db, userId, 999999);
    await getRecentItems(db, userId, 'not-number');
    assert.deepEqual(limits.filter((_, index) => index % 2 === 0), [200, 1, 500, 200]);
    assert.equal(limits.length, 8, 'file and folder view queries both receive the clamped limit');
});
