import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp } from './helpers/test-app.mjs';

const SOURCE_A = 'source-a';
const SOURCE_B = 'source-b';

test('存储栏汇总所有用户的存储源用量与容量，不重复计算共享挂载对象', async (t) => {
    const app = await createTestApp({
        config: {
            storages: [
                { id: SOURCE_A, type: 'webdav', name: '源A', config: { endpoint: 'http://127.0.0.1:12345' }, enabled: true, quotaBytes: 100 },
                { id: SOURCE_B, type: 'webdav', name: '源B', config: { endpoint: 'http://127.0.0.1:12346' }, enabled: true, quotaBytes: 200 }
            ],
            defaultStorageId: SOURCE_A
        },
        users: [
            { username: 'alice', password: 'password123', isAdmin: true, session: 'test-token', quota: 1 },
            { username: 'bob', password: 'password123', session: 'bob-token', quota: 2 }
        ]
    });
    t.after(() => app.d1.close());

    const alice = app.accounts.alice;
    const bob = app.accounts.bob;

    const addMount = async (username, rootId) => {
        const userId = app.accounts[username].id;
        await app.db.run(
            `INSERT INTO folders (name, parent_id, user_id, mount_source_id, mount_path, is_deleted)
             VALUES (?, ?, ?, ?, '/', 0)`,
            [`shared-${username}`, rootId, userId, SOURCE_B]
        );
        return (await app.db.get(
            'SELECT id FROM folders WHERE user_id = ? AND parent_id = ? AND name = ?',
            [userId, rootId, `shared-${username}`]
        )).id;
    };
    const aliceMount = await addMount('alice', alice.rootId);
    const bobMount = await addMount('bob', bob.rootId);

    const addFile = (messageId, fileId, size, folderId, userId, storageId = null) => app.db.run(
        `INSERT INTO files (message_id, fileName, file_id, size, folder_id, user_id, storage_id, is_deleted, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
        [messageId, `${messageId}.bin`, fileId, size, folderId, userId, storageId]
    );

    await addFile('alice-private', 'alice-private-object', 120, alice.rootId, alice.id);
    await addFile('bob-private', 'bob-private-object', 20, bob.rootId, bob.id, SOURCE_A);
    // 两个用户的挂载别名指向同一 WebDAV 对象；存储源总用量只计一次。
    await addFile('alice-shared', 'shared/path.bin', 80, aliceMount, alice.id, SOURCE_B);
    await addFile('bob-shared', 'shared/path.bin', 80, bobMount, bob.id, SOURCE_B);

    const aliceResponse = await app.request('/api/storage/usage');
    assert.equal(aliceResponse.status, 200, await aliceResponse.clone().text());
    assert.deepEqual(await aliceResponse.json(), { max: 300, used: 220 });

    const bobResponse = await app.request('/api/storage/usage', {
        headers: { cookie: 'remember_me=bob-token' }
    });
    assert.equal(bobResponse.status, 200, await bobResponse.clone().text());
    assert.deepEqual(await bobResponse.json(), { max: 300, used: 220 }, '任何用户看到相同的存储源总用量');

    const alicePersonalQuota = await app.request('/api/user/quota');
    assert.deepEqual(await alicePersonalQuota.json(), { max: 1, used: 200 }, '个人配额包含该用户的挂载内容');
    const bobPersonalQuota = await app.request('/api/user/quota', {
        headers: { cookie: 'remember_me=bob-token' }
    });
    assert.deepEqual(await bobPersonalQuota.json(), { max: 2, used: 100 }, '共享挂载用量计入每个用户的个人配额');

    const userList = await (await app.request('/api/admin/users-with-quota')).json();
    assert.equal(userList.users.find(user => user.username === 'alice').used_storage_bytes, 200);
    assert.equal(userList.users.find(user => user.username === 'bob').used_storage_bytes, 100);
});
