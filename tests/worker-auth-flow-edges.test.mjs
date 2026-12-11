import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

function postForm(app, path, values, ip, contentType = 'application/x-www-form-urlencoded') {
    const body = contentType === 'application/x-www-form-urlencoded'
        ? new URLSearchParams(values).toString()
        : values;
    return app.anonymous(path, {
        method: 'POST',
        headers: { 'Content-Type': contentType, 'CF-Connecting-IP': ip },
        body
    });
}

test('login validation, disabled-user handling, session cleanup failure, and rate limit', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const invalidForm = await postForm(app, '/login', 'invalid multipart body', 'login-invalid-form', 'multipart/form-data');
    assert.equal(invalidForm.status, 400);
    assert.equal(await invalidForm.text(), '请求格式错误');

    const missingCredentials = await postForm(app, '/login', {}, 'login-missing-fields');
    assert.equal(missingCredentials.status, 401);
    assert.equal(await missingCredentials.text(), '账号或密码错误');

    const unknownUser = await postForm(app, '/login', { username: 'no-such-user', password: 'wrong' }, 'login-unknown-user');
    assert.equal(unknownUser.status, 401);

    await app.db.run('UPDATE users SET is_disabled = 1 WHERE id = ?', [app.accounts.tester.id]);
    const disabled = await postForm(app, '/login', { username: 'tester', password: 'password123' }, 'login-disabled-user');
    assert.equal(disabled.status, 403);
    assert.equal(await disabled.text(), '账号已停用，请联系管理员。');
    await app.db.run('UPDATE users SET is_disabled = 0 WHERE id = ?', [app.accounts.tester.id]);

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalWarn = console.warn;
    const originalError = console.error;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    console.error = () => {};
    app.env.DB.prepare = sql => {
        if (/DELETE FROM auth_tokens WHERE expires_at/i.test(String(sql))) {
            throw new Error('session cleanup unavailable');
        }
        return originalPrepare(sql);
    };
    try {
        const login = await postForm(app, '/login', {
            username: 'tester', password: 'password123', remember: 'on'
        }, 'login-session-cleanup');
        assert.equal(login.status, 302);
        assert.equal(login.headers.get('location'), '/');
        assert.match(login.headers.get('set-cookie') || '', /remember_me=.*Max-Age=2592000/);
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.warn = originalWarn;
        console.error = originalError;
    }
    assert.ok(warnings.some(args => args[0] === '清理过期会话失败:' && /session cleanup unavailable/.test(args[1])));

    let last;
    for (let i = 0; i < 10; i++) {
        last = await postForm(app, '/login', { username: 'unknown', password: 'bad' }, 'login-rate-limit');
        assert.equal(last.status, 401);
    }
    const limited = await postForm(app, '/login', { username: 'unknown', password: 'bad' }, 'login-rate-limit');
    assert.equal(limited.status, 429);
    assert.match(await limited.text(), /登录尝试次数过多/);
});

test('2FA rejects malformed, unknown, expired challenges and rate-limits attempts', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;
    await app.db.run('UPDATE users SET totp_secret = ?, totp_enabled = 1 WHERE id = ?', ['JBSWY3DPEHPK3PXP', userId]);

    const malformed = await postForm(app, '/login/2fa', 'invalid multipart body', '2fa-invalid-form', 'multipart/form-data');
    assert.equal(malformed.status, 400);
    assert.equal(await malformed.text(), '请求格式错误');

    const invalidChallenge = await postForm(app, '/login/2fa', { challenge: 'not-an-id', code: '123456' }, '2fa-invalid-challenge');
    assert.equal(invalidChallenge.status, 401);
    assert.equal(await invalidChallenge.text(), '验证失败');

    const missingUser = await postForm(app, '/login/2fa', { challenge: '999999.bad-signature', code: '123456' }, '2fa-missing-user');
    assert.equal(missingUser.status, 401);
    const expired = await postForm(app, '/login/2fa', { challenge: `${userId}.bad-signature`, code: '123456' }, '2fa-expired-challenge');
    assert.equal(expired.status, 401);
    assert.equal(await expired.text(), '登录挑战已过期，请重新输入账号密码');

    for (let i = 0; i < 10; i++) {
        const response = await postForm(app, '/login/2fa', { challenge: 'bad', code: '123456' }, '2fa-rate-limit');
        assert.equal(response.status, 401);
    }
    const limited = await postForm(app, '/login/2fa', { challenge: 'bad', code: '123456' }, '2fa-rate-limit');
    assert.equal(limited.status, 429);
    assert.match(await limited.text(), /验证尝试次数过多/);
});

test('registration form errors and rate limit are enforced before account creation', async t => {
    const app = await createTestApp({ env: { ALLOW_REGISTRATION: 'true' } });
    t.after(() => app.d1.close());

    const malformed = await postForm(app, '/register', 'invalid multipart body', 'register-invalid-form', 'multipart/form-data');
    assert.equal(malformed.status, 400);
    assert.equal(await malformed.text(), '请求格式错误');

    const badName = await postForm(app, '/register', { username: 'x', password: 'password123' }, 'register-bad-name');
    assert.equal(badName.status, 400);
    assert.match(await badName.text(), /用户名需为/);

    const missingPassword = await postForm(app, '/register', { username: 'new-user' }, 'register-missing-password');
    assert.equal(missingPassword.status, 400);
    assert.equal(await missingPassword.text(), '密码参数无效');

    const shortPassword = await postForm(app, '/register', { username: 'new-user', password: 'short' }, 'register-short-password');
    assert.equal(shortPassword.status, 302, '普通用户密码没有最小长度限制');

    for (let i = 0; i < 5; i++) {
        const response = await postForm(app, '/register', { username: 'x', password: 'password123' }, 'register-rate-limit');
        assert.equal(response.status, 400);
    }
    const limited = await postForm(app, '/register', { username: 'x', password: 'password123' }, 'register-rate-limit');
    assert.equal(limited.status, 429);
    assert.match(await limited.text(), /注册过于频繁/);
});

test('registration failures refund invite uses and report when the refund also fails', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const inviteResponse = await app.json('/api/admin/invites', { maxUses: 1, expiresInDays: 1 });
    assert.equal(inviteResponse.status, 200);
    const { invite } = await inviteResponse.json();

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    const originalWarn = console.warn;
    const errors = [];
    const warnings = [];
    let failRefund = false;
    app.env.DB.prepare = sql => {
        const text = String(sql);
        if (/INSERT INTO users/i.test(text)) throw new Error('simulated account insert failure');
        if (failRefund && /UPDATE invites SET used_count = used_count - 1/i.test(text)) {
            throw new Error('simulated invite refund failure');
        }
        return originalPrepare(sql);
    };
    console.error = (...args) => errors.push(args);
    console.warn = (...args) => warnings.push(args);
    try {
        const first = await postForm(app, '/register', {
            username: 'invite-failure-one', password: 'password123', inviteCode: invite.code
        }, 'register-failure-one');
        assert.equal(first.status, 500);
        assert.equal(await first.text(), '注册失败');
        assert.equal(app.d1.query('SELECT used_count FROM invites WHERE code = ?', [invite.code])[0].used_count, 0,
            'successful refund returns the invite use');

        failRefund = true;
        const second = await postForm(app, '/register', {
            username: 'invite-failure-two', password: 'password123', inviteCode: invite.code
        }, 'register-failure-two');
        assert.equal(second.status, 500);
        assert.equal(app.d1.query('SELECT used_count FROM invites WHERE code = ?', [invite.code])[0].used_count, 1,
            'failed refund is logged without hiding the registration failure');
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
        console.warn = originalWarn;
    }
    assert.equal(errors.filter(args => args[0] === 'Register failed:').length, 2);
    assert.ok(warnings.some(args => args[0] === '归还邀请码次数失败:' && /invite refund failure/.test(args[1])));
});

test('setup token, denied-reset, and successful-reset attempts are independently rate-limited', async t => {
    const protectedApp = await createTestApp({ env: { SETUP_TOKEN: 'setup-secret' } });
    t.after(() => protectedApp.d1.close());
    for (let i = 0; i < 10; i++) {
        const denied = await protectedApp.anonymous('/setup', { headers: { 'CF-Connecting-IP': 'setup-token-limit' } });
        assert.equal(denied.status, 403);
        assert.match(await denied.text(), /需要 SETUP_TOKEN/);
    }
    const tokenLimited = await protectedApp.anonymous('/setup', { headers: { 'CF-Connecting-IP': 'setup-token-limit' } });
    assert.equal(tokenLimited.status, 429);

    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    await app.db.run('UPDATE users SET is_admin = 0 WHERE id = ?', [app.accounts.tester.id]);
    const create = await postForm(app, '/setup', { password: 'initial-admin-password' }, 'setup-create-admin');
    assert.equal(create.status, 200);

    for (let i = 0; i < 10; i++) {
        const denied = await postForm(app, '/setup', {}, 'setup-denied-reset');
        assert.equal(denied.status, 403);
    }
    const deniedLimited = await postForm(app, '/setup', {}, 'setup-denied-reset');
    assert.equal(deniedLimited.status, 429);

    for (let i = 0; i < 5; i++) {
        const reset = await postForm(app, '/setup', {
            currentPassword: 'initial-admin-password', password: 'initial-admin-password'
        }, 'setup-successful-reset');
        assert.equal(reset.status, 200);
    }
    const resetLimited = await postForm(app, '/setup', {
        currentPassword: 'initial-admin-password', password: 'initial-admin-password'
    }, 'setup-successful-reset');
    assert.equal(resetLimited.status, 429);
});

test('missing root folder is recreated when the authenticated user opens the home route', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;
    await app.db.run('DELETE FROM folders WHERE id = ? AND user_id = ?', [rootId, app.accounts.tester.id]);

    const response = await app.request('/', { redirect: 'manual' });
    assert.equal(response.status, 302);
    assert.match(response.headers.get('location') || '', /^\/view\//);
    const root = app.d1.query('SELECT id FROM folders WHERE user_id = ? AND parent_id IS NULL', [app.accounts.tester.id]);
    assert.equal(root.length, 1);
    assert.notEqual(root[0].id, rootId);
});
