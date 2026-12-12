import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('expired and disabled auth tokens are deleted and get route-appropriate responses', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;

    const protectedPage = await app.anonymous('/admin', { redirect: 'manual' });
    assert.equal(protectedPage.status, 302);
    assert.equal(protectedPage.headers.get('location'), '/login');
    const publicLogin = await app.anonymous('/login');
    assert.equal(publicLogin.status, 200);

    await app.db.run('UPDATE auth_tokens SET expires_at = ? WHERE token = ?', [Date.now() - 1, 'test-token']);
    const expired = await app.request('/api/user/me');
    assert.equal(expired.status, 401);
    assert.deepEqual(await expired.json(), { success: false, message: '会话已过期' });
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM auth_tokens WHERE token = ?', ['test-token'])[0].n, 0);
    assert.match(expired.headers.get('set-cookie') || '', /remember_me=.*Max-Age=0/i);

    await app.db.run(
        'INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, 'disabled-session', Date.now() + 60_000, Date.now(), 'test', '127.0.0.1']
    );
    await app.db.run('UPDATE users SET is_disabled = 1 WHERE id = ?', [userId]);
    const disabled = await app.request('/api/user/me', { headers: { Cookie: 'remember_me=disabled-session' } });
    assert.equal(disabled.status, 403);
    assert.deepEqual(await disabled.json(), { success: false, message: '账号已停用' });
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM auth_tokens WHERE token = ?', ['disabled-session'])[0].n, 0);
    assert.match(disabled.headers.get('set-cookie') || '', /remember_me=.*Max-Age=0/i);

    await app.db.run(
        'INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, 'disabled-page-session', Date.now() + 60_000, Date.now(), 'test', '127.0.0.1']
    );
    const disabledPage = await app.request('/', { headers: { Cookie: 'remember_me=disabled-page-session' } });
    assert.equal(disabledPage.status, 403);
    assert.equal(await disabledPage.text(), '账号已停用，请联系管理员。');
    assert.match(disabledPage.headers.get('set-cookie') || '', /remember_me=.*Max-Age=0/i);

    await app.db.run('UPDATE users SET is_disabled = 0 WHERE id = ?', [userId]);
    await app.db.run(
        'INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, 'logout-session', Date.now() + 60_000, Date.now(), 'test', '127.0.0.1']
    );
    const getLogout = await app.request('/logout', { headers: { Cookie: 'remember_me=logout-session' }, redirect: 'manual' });
    assert.equal(getLogout.status, 302);
    assert.equal(getLogout.headers.get('location'), '/login');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM auth_tokens WHERE token = ?', ['logout-session'])[0].n, 1,
        'a cross-site GET must not revoke an authenticated session');

    const logout = await app.request('/logout', {
        method: 'POST', headers: { Cookie: 'remember_me=logout-session' }, redirect: 'manual'
    });
    assert.equal(logout.status, 302);
    assert.equal(logout.headers.get('location'), '/login');
    assert.equal(app.d1.query('SELECT COUNT(*) AS n FROM auth_tokens WHERE token = ?', ['logout-session'])[0].n, 0);
    const emptyLogout = await app.anonymous('/logout', { method: 'POST', redirect: 'manual' });
    assert.equal(emptyLogout.status, 302);
    assert.equal(emptyLogout.headers.get('location'), '/login');
    assert.match(emptyLogout.headers.get('set-cookie') || '', /remember_me=.*Max-Age=0/i);
    await app.db.run(
        'INSERT INTO auth_tokens (user_id, token, expires_at, created_at, user_agent, ip) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, 'expired-page-session', Date.now() - 1, Date.now(), 'test', '127.0.0.1']
    );
    const page = await app.request('/', { headers: { Cookie: 'remember_me=expired-page-session' }, redirect: 'manual' });
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/login');
    assert.match(page.headers.get('set-cookie') || '', /remember_me=.*Max-Age=0/i);
});
