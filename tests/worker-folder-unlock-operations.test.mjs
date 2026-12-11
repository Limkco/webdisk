import test from 'node:test';
import assert from 'node:assert/strict';
import { addFile, createFolder } from '../src/data.js';
import { DEFAULT_USER_PERMISSIONS } from '../src/permissions.js';
import { createTestApp } from './helpers/test-app.mjs';

async function addEmptyFile(app, id, name, folderId) {
    await addFile(app.db, {
        message_id: id,
        fileName: name,
        mimetype: 'text/plain',
        file_id: '',
        size: 0,
        date: Date.now()
    }, folderId, app.accounts.tester.id, null);
}

async function lockFolder(app, folderId, password) {
    const response = await app.json('/api/folder/lock', {
        folderId: app.encryptId(folderId), password
    });
    assert.equal(response.status, 200, await response.clone().text());
}

async function unlockFolder(app, folderId, password) {
    const response = await app.json('/api/folder/auth', {
        folderId: app.encryptId(folderId), password
    });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = (response.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^folder_auth_\d+=/);
    return cookie;
}

const cookieHeader = (...cookies) => `remember_me=test-token; ${cookies.filter(Boolean).join('; ')}`;
const jsonWithCookies = (app, path, body, ...cookies) => app.json(path, body, {
    headers: { Cookie: cookieHeader(...cookies) }
});

test('rename, metadata, and move accept a valid folder unlock but still reject locked sources without it', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const protectedFolder = await createFolder(app.db, 'Protected source', rootId, userId);
    const target = await createFolder(app.db, 'Move destination', rootId, userId);
    await lockFolder(app, protectedFolder.id, 'source-secret');
    await addEmptyFile(app, 'unlocked-operation-file', 'before.txt', protectedFolder.id);

    const deniedRename = await app.json('/api/rename', {
        type: 'file', id: 'unlocked-operation-file', name: 'denied.txt'
    });
    assert.equal(deniedRename.status, 403);
    const deniedMeta = await app.json('/api/item/meta', {
        itemType: 'file', itemId: 'unlocked-operation-file', starred: true
    });
    assert.equal(deniedMeta.status, 403);
    const deniedMove = await app.json('/api/move', {
        files: ['unlocked-operation-file'], folders: [], targetFolderId: app.encryptId(target.id)
    });
    assert.equal(deniedMove.status, 403);

    const sourceCookie = await unlockFolder(app, protectedFolder.id, 'source-secret');
    const rename = await jsonWithCookies(app, '/api/rename', {
        type: 'file', id: 'unlocked-operation-file', name: 'renamed.txt'
    }, sourceCookie);
    assert.equal(rename.status, 200, await rename.clone().text());
    const batchRename = await jsonWithCookies(app, '/api/rename/batch', {
        items: [{ type: 'file', id: 'unlocked-operation-file', name: 'batch-renamed.txt' }]
    }, sourceCookie);
    assert.equal(batchRename.status, 200, await batchRename.clone().text());
    assert.equal((await batchRename.json()).results[0].success, true);
    const folderRename = await jsonWithCookies(app, '/api/rename', {
        type: 'folder', id: protectedFolder.id, name: 'Renamed protected source'
    }, sourceCookie);
    assert.equal(folderRename.status, 200, await folderRename.clone().text());
    const meta = await jsonWithCookies(app, '/api/item/meta', {
        itemType: 'file', itemId: 'unlocked-operation-file', starred: true
    }, sourceCookie);
    assert.equal(meta.status, 200, await meta.clone().text());
    assert.equal((await app.db.get(
        'SELECT starred FROM files WHERE message_id = ?', ['unlocked-operation-file']
    )).starred, 1);

    const move = await jsonWithCookies(app, '/api/move', {
        files: ['unlocked-operation-file'], folders: [], targetFolderId: app.encryptId(target.id)
    }, sourceCookie);
    assert.equal(move.status, 200, await move.clone().text());
    assert.equal((await app.db.get(
        'SELECT folder_id FROM files WHERE message_id = ?', ['unlocked-operation-file']
    )).folder_id, target.id);

    const moveFolder = await jsonWithCookies(app, '/api/move', {
        files: [], folders: [protectedFolder.id], targetFolderId: app.encryptId(target.id)
    }, sourceCookie);
    assert.equal(moveFolder.status, 200, await moveFolder.clone().text());
    assert.equal((await app.db.get(
        'SELECT parent_id FROM folders WHERE id = ?', [protectedFolder.id]
    )).parent_id, target.id);
});

test('an unlocked encrypted folder is available as a move destination, and unlocked nested folders can move', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;

    const lockedTarget = await createFolder(app.db, 'Protected destination', rootId, userId);
    await lockFolder(app, lockedTarget.id, 'target-secret');
    const targetCookie = await unlockFolder(app, lockedTarget.id, 'target-secret');
    const folderTree = await app.request('/api/folders', {
        headers: { Cookie: cookieHeader(targetCookie) }
    });
    assert.equal(folderTree.status, 200);
    assert.ok((await folderTree.json()).some(folder => Number(folder.id) === Number(lockedTarget.id)));

    await addEmptyFile(app, 'move-into-unlocked-folder', 'move-in.txt', rootId);
    const moveIn = await jsonWithCookies(app, '/api/move', {
        files: ['move-into-unlocked-folder'], folders: [], targetFolderId: app.encryptId(lockedTarget.id)
    }, targetCookie);
    assert.equal(moveIn.status, 200, await moveIn.clone().text());
    assert.equal((await app.db.get(
        'SELECT folder_id FROM files WHERE message_id = ?', ['move-into-unlocked-folder']
    )).folder_id, lockedTarget.id);

    const parent = await createFolder(app.db, 'Parent with protected child', rootId, userId);
    const child = await createFolder(app.db, 'Protected child', parent.id, userId);
    await lockFolder(app, child.id, 'child-secret');
    const childCookie = await unlockFolder(app, child.id, 'child-secret');
    const normalTarget = await createFolder(app.db, 'Other destination', rootId, userId);

    const denied = await app.json('/api/move', {
        files: [], folders: [parent.id], targetFolderId: app.encryptId(normalTarget.id)
    });
    assert.equal(denied.status, 403);
    const moveTree = await jsonWithCookies(app, '/api/move', {
        files: [], folders: [parent.id], targetFolderId: app.encryptId(normalTarget.id)
    }, childCookie);
    assert.equal(moveTree.status, 200, await moveTree.clone().text());
    assert.equal((await app.db.get('SELECT parent_id FROM folders WHERE id = ?', [parent.id])).parent_id, normalTarget.id);

    const mergeSource = await createFolder(app.db, 'Merge source', rootId, userId);
    const mergeSourceChild = await createFolder(app.db, 'Nested', mergeSource.id, userId);
    const mergeTarget = await createFolder(app.db, 'Merge source', normalTarget.id, userId);
    const mergeTargetChild = await createFolder(app.db, 'Nested', mergeTarget.id, userId);
    await addEmptyFile(app, 'merge-unlocked-file', 'merge.txt', mergeSourceChild.id);
    await lockFolder(app, mergeTargetChild.id, 'merge-secret');
    const mergeCookie = await unlockFolder(app, mergeTargetChild.id, 'merge-secret');

    const deniedMerge = await app.json('/api/move', {
        files: [], folders: [mergeSource.id], targetFolderId: app.encryptId(normalTarget.id), conflictMode: 'overwrite'
    });
    assert.equal(deniedMerge.status, 403, 'a locked nested merge target still requires its own unlock');
    const allowedMerge = await jsonWithCookies(app, '/api/move', {
        files: [], folders: [mergeSource.id], targetFolderId: app.encryptId(normalTarget.id), conflictMode: 'overwrite'
    }, mergeCookie);
    assert.equal(allowedMerge.status, 200, await allowedMerge.clone().text());
    assert.equal((await app.db.get(
        'SELECT folder_id FROM files WHERE message_id = ?', ['merge-unlocked-file']
    )).folder_id, mergeTargetChild.id);
});

test('trash listing, conflict checks, and restore honor folder unlock cookies, including nested locked folders', async t => {
    const app = await createTestApp({ config: {}, users: [{
        username: 'tester', password: 'password123', isAdmin: false, session: 'test-token',
        permissions: { ...DEFAULT_USER_PERMISSIONS, passwordBypass: false, storageManage: true }
    }] });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    const rootId = app.accounts.tester.rootId;
    const locked = await createFolder(app.db, 'Protected trash parent', rootId, userId);
    await lockFolder(app, locked.id, 'trash-secret');
    await addEmptyFile(app, 'trash-unlock-file', 'restore.txt', locked.id);
    await addEmptyFile(app, 'trash-unlock-conflict', 'restore.txt', locked.id);
    await app.db.run('UPDATE files SET is_deleted = 1, deleted_at = ? WHERE message_id = ?', [Date.now(), 'trash-unlock-file']);

    const hiddenTrash = await app.request('/api/trash');
    assert.equal((await hiddenTrash.json()).files.some(file => file.message_id === 'trash-unlock-file'), false);
    const deniedRestore = await app.json('/api/trash/restore', {
        files: ['trash-unlock-file'], folders: [], conflictMode: 'rename'
    });
    assert.equal(deniedRestore.status, 403);

    const trashCookie = await unlockFolder(app, locked.id, 'trash-secret');
    const visibleTrash = await app.request('/api/trash', {
        headers: { Cookie: cookieHeader(trashCookie) }
    });
    assert.ok((await visibleTrash.json()).files.some(file => file.message_id === 'trash-unlock-file'));
    const check = await jsonWithCookies(app, '/api/trash/check', {
        files: ['trash-unlock-file'], folders: []
    }, trashCookie);
    assert.deepEqual((await check.json()).conflicts, ['restore.txt']);
    const restore = await jsonWithCookies(app, '/api/trash/restore', {
        files: ['trash-unlock-file'], folders: [], conflictMode: 'rename'
    }, trashCookie);
    assert.equal(restore.status, 200, await restore.clone().text());
    assert.equal((await app.db.get(
        'SELECT is_deleted FROM files WHERE message_id = ?', ['trash-unlock-file']
    )).is_deleted, 0);

    const parent = await createFolder(app.db, 'Trashed parent', rootId, userId);
    const child = await createFolder(app.db, 'Locked nested trash folder', parent.id, userId);
    await lockFolder(app, child.id, 'nested-secret');
    const nestedCookie = await unlockFolder(app, child.id, 'nested-secret');
    await app.db.run('UPDATE folders SET is_deleted = 1, deleted_at = ? WHERE id IN (?, ?)', [Date.now(), parent.id, child.id]);
    const deniedTreeRestore = await app.json('/api/trash/restore', {
        files: [], folders: [parent.id], conflictMode: 'rename'
    });
    assert.equal(deniedTreeRestore.status, 403);
    const treeRestore = await jsonWithCookies(app, '/api/trash/restore', {
        files: [], folders: [parent.id], conflictMode: 'rename'
    }, nestedCookie);
    assert.equal(treeRestore.status, 200, await treeRestore.clone().text());
});
