import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

function asUser(app, username, path, init = {}) {
    const token = app.accounts[username].token;
    return app.request(path, {
        ...init,
        headers: { ...(init.headers || {}), Cookie: `remember_me=${token}` }
    });
}

function jsonAs(app, username, path, body) {
    return asUser(app, username, path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
}

async function assertMessage(response, status, message) {
    assert.equal(response.status, status, await response.clone().text());
    assert.equal((await response.json()).message, message);
}

test('admin account-management endpoints validate inputs, target existence, invite errors, and session revocation', async t => {
    const app = await createTestApp({ users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'admin-token' },
        { username: 'operator', password: 'password123', isAdmin: true, session: 'operator-token' },
        { username: 'member', password: 'password123', isAdmin: false, session: 'member-token' }
    ] });
    t.after(() => app.d1.close());
    const adminId = app.accounts.admin.id;
    const memberId = app.accounts.member.id;

    for (const body of [{}, { username: 'x', password: 'valid-password' },
        { username: 'bad name', password: 'valid-password' }, { username: 'bad/name', password: 'valid-password' },
        { username: 'x'.repeat(33), password: 'valid-password' }]) {
        await assertMessage(await jsonAs(app, 'admin', '/api/admin/add-user', body), 400,
            '用户名需为 2-32 个字符，且不能包含空格或斜杠');
    }
    for (const password of ['short', 'x'.repeat(257)]) {
        await assertMessage(await jsonAs(app, 'admin', '/api/admin/add-user', { username: 'valid-name', password }), 400,
            '密码长度需在 6-256 个字符之间');
    }
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/add-user', { username: 'admin', password: 'valid-password' }), 400,
        '用户已存在');

    await assertMessage(await jsonAs(app, 'admin', '/api/admin/change-password', {}), 400, '无效的用户 ID');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/change-password', { userId: memberId, newPassword: 'short' }), 400,
        '密码长度需在 6-256 个字符之间');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/change-password', { userId: 999999, newPassword: 'new-password' }), 404,
        '用户不存在');
    await assertMessage(await jsonAs(app, 'operator', '/api/admin/change-password', { userId: adminId, newPassword: 'new-password' }), 403,
        '非默认管理员不能修改默认管理员密码');

    await assertMessage(await jsonAs(app, 'admin', '/api/admin/delete-user', {}), 400, '无效的用户 ID');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/delete-user', { userId: adminId }), 400, '不能删除当前登录账号');
    await assertMessage(await jsonAs(app, 'operator', '/api/admin/delete-user', { userId: adminId }), 400, '不能删除默认管理员账号');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/delete-user', { userId: 999999 }), 400, '用户不存在');

    await assertMessage(await jsonAs(app, 'admin', '/api/admin/invites', { maxUses: 0 }), 400,
        '可用次数必须是 1-1000 的整数');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/invites', { maxUses: 1, expiresInDays: 366 }), 400,
        '有效期必须是 0-365 天的整数');
    const missingInvite = await asUser(app, 'admin', '/api/admin/invites/not-a-real-code', { method: 'DELETE' });
    await assertMessage(missingInvite, 404, '邀请码不存在');

    await assertMessage(await jsonAs(app, 'admin', '/api/admin/revoke-sessions', {}), 400, '无效的用户 ID');
    await assertMessage(await jsonAs(app, 'admin', '/api/admin/revoke-sessions', { userId: 999999 }), 404, '用户不存在');
    const revoked = await jsonAs(app, 'admin', '/api/admin/revoke-sessions', { userId: memberId });
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { success: true });
    assert.equal(await app.db.get('SELECT token FROM auth_tokens WHERE user_id = ?', [memberId]), null);
});
