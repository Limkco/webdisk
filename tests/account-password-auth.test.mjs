import test from 'node:test';
import assert from 'node:assert/strict';

import { verifyAccountPassword } from '../src/passwords.js';
import { createTestApp } from './helpers/test-app.mjs';

let ip = 0;
function login(app, username, password) {
    return app.anonymous('/login', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'CF-Connecting-IP': `203.0.113.${++ip}`
        },
        body: new URLSearchParams({ username, password })
    });
}

test('login accepts blank, short, and unlimited regular-user passwords but requires six characters for admins', async t => {
    const app = await createTestApp({ users: [
        { username: 'admin', password: 'admin-password', isAdmin: true },
        { username: 'short-admin', password: 'short', isAdmin: true },
        { username: 'blank-user', password: '', isAdmin: false },
        { username: 'short-user', password: 'x', isAdmin: false },
        { username: 'long-user', password: 'p'.repeat(300), isAdmin: false }
    ] });
    t.after(() => app.d1.close());

    assert.equal((await login(app, 'blank-user', '')).status, 302);
    assert.equal((await login(app, 'short-user', 'x')).status, 302);
    assert.equal((await login(app, 'long-user', 'p'.repeat(300))).status, 302);
    assert.equal((await login(app, 'long-user', `${'p'.repeat(300)}tail`)).status, 401,
        'the full long password, including its suffix, is checked');
    assert.equal((await login(app, 'admin', '')).status, 401);
    assert.equal((await login(app, 'short-admin', 'short')).status, 401);
    assert.equal((await login(app, 'admin', 'admin-password')).status, 302);
});

test('administrator self-service password change rejects fewer than six characters but has no maximum', async t => {
    const app = await createTestApp({ users: [
        { username: 'admin', password: 'admin-password', isAdmin: true, session: 'admin-token' }
    ] });
    t.after(() => app.d1.close());

    const changePassword = (newPassword) => app.request('/api/user/change-password', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: 'remember_me=admin-token'
        },
        body: JSON.stringify({ oldPassword: 'admin-password', newPassword })
    });

    const tooShort = await changePassword('12345');
    assert.equal(tooShort.status, 400);
    assert.equal((await tooShort.json()).message, '管理员密码至少需要 6 个字符');

    const longPassword = 'secure-'.repeat(50);
    const changed = await changePassword(longPassword);
    assert.equal(changed.status, 200, await changed.clone().text());
    const stored = await app.db.get('SELECT password FROM users WHERE username = ?', ['admin']);
    assert.equal(await verifyAccountPassword(longPassword, stored.password), true);
    assert.equal(await verifyAccountPassword(`${longPassword}different`, stored.password), false);
    assert.equal((await login(app, 'admin', longPassword)).status, 302);
});
