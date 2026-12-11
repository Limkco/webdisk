import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp } from './helpers/test-app.mjs';
import { generateTotp } from '../src/twofa.js';

// 第二梯队 ⑥：邀请码注册、登录两步验证 (TOTP)、会话管理

const form = (app, path, data, ip) => app.anonymous(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': ip },
    body: new URLSearchParams(data).toString()
});

const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const challengeOf = (html) => /name="challenge" value="([^"]+)"/.exec(html)[1];

test('邀请码注册：关闭自由注册时必须提供有效邀请码', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());
    const ip = '10.1.0.1';

    const closed = await form(app, '/register', { username: 'newbie', password: 'password123' }, ip);
    assert.equal(closed.status, 403);
    assert.match(await closed.text(), /邀请码/);

    const bad = await form(app, '/register', { username: 'newbie', password: 'password123', inviteCode: 'XXXX-XXXX-XXXX' }, ip);
    assert.equal(bad.status, 403);

    const created = await app.json('/api/admin/invites', { maxUses: 1, expiresInDays: 7 });
    assert.equal(created.status, 200);
    const { invite } = await created.json();
    assert.match(invite.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    // 邀请码不区分大小写
    const ok = await form(app, '/register', { username: 'newbie', password: 'password123', inviteCode: invite.code.toLowerCase() }, ip);
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), '/login?registered=true');
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM users WHERE username = 'newbie'`)[0].n, 1);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM folders WHERE user_id = (SELECT id FROM users WHERE username = 'newbie') AND parent_id IS NULL`)[0].n, 1);

    const list = await (await app.request('/api/admin/invites')).json();
    assert.equal(list.invites.length, 1);
    assert.equal(list.invites[0].usedCount, 1);
    assert.equal(list.invites[0].exhausted, true);
    assert.equal(list.invites[0].createdBy, 'tester');

    const again = await form(app, '/register', { username: 'other', password: 'password123', inviteCode: invite.code }, ip);
    assert.equal(again.status, 403);

    // 撤销邀请码
    const revoked = await app.request(`/api/admin/invites/${invite.code}`, { method: 'DELETE' });
    assert.equal(revoked.status, 200);
    assert.equal((await (await app.request('/api/admin/invites')).json()).invites.length, 0);

    // 新用户可以登录
    const login = await form(app, '/login', { username: 'newbie', password: 'password123' }, ip);
    assert.equal(login.status, 302);
});

test('开放注册（ALLOW_REGISTRATION=true）时无需邀请码', async (t) => {
    const app = await createTestApp({ env: { ALLOW_REGISTRATION: 'true' } });
    t.after(() => app.d1.close());

    const ok = await form(app, '/register', { username: 'free', password: 'password123' }, '10.1.0.2');
    assert.equal(ok.status, 302);
    assert.equal(app.d1.query(`SELECT COUNT(*) AS n FROM users WHERE username = 'free'`)[0].n, 1);

    const weak = await form(app, '/register', { username: 'weak', password: '123' }, '10.1.0.2');
    assert.equal(weak.status, 302, '普通用户可以设置短密码');
    const blank = await form(app, '/register', { username: 'blank', password: '' }, '10.1.0.2');
    assert.equal(blank.status, 302, '普通用户可以使用空密码');
    const blankLogin = await form(app, '/login', { username: 'blank', password: '' }, '10.1.0.3');
    assert.equal(blankLogin.status, 302, '空密码账号可以正常登录');
});

test('passwordless regular users can verify an empty password for two-factor setup', async t => {
    const app = await createTestApp({ users: [
        { username: 'blank-user', password: '', isAdmin: false, session: 'blank-token' }
    ] });
    t.after(() => app.d1.close());

    const response = await app.request('/api/2fa/setup', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Cookie: 'remember_me=blank-token'
        },
        body: JSON.stringify({ password: '' })
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal((await response.json()).success, true);
});

test('两步验证：设置 → 启用 → 登录需要验证码 → 防重放 → 恢复码 → 关闭', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());
    const ip = '10.2.0.1';

    // 未开启时直接登录
    const direct = await form(app, '/login', { username: 'tester', password: 'password123' }, ip);
    assert.equal(direct.status, 302);
    assert.match(cookieOf(direct), /^remember_me=/);

    const wrongPwd = await app.json('/api/2fa/setup', { password: 'nope' });
    assert.equal(wrongPwd.status, 403);

    const setup = await (await app.json('/api/2fa/setup', { password: 'password123' })).json();
    assert.match(setup.secret, /^[A-Z2-7]{32}$/);
    assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
    assert.match(setup.otpauthUri, /issuer=WebDisk/);

    const badCode = await app.json('/api/2fa/enable', { code: 'abcdef' });
    assert.equal(badCode.status, 400);

    const code = await generateTotp(setup.secret);
    const enabled = await app.json('/api/2fa/enable', { code });
    assert.equal(enabled.status, 200);
    const { backupCodes } = await enabled.json();
    assert.equal(backupCodes.length, 8);
    assert.ok(backupCodes.every(c => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(c)));

    const status = await (await app.request('/api/2fa/status')).json();
    assert.equal(status.enabled, true);
    assert.equal(status.backupCodesLeft, 8);

    // 登录：只通过密码不会建立会话
    const challengeRes = await form(app, '/login', { username: 'tester', password: 'password123' }, ip);
    assert.equal(challengeRes.status, 200);
    const html = await challengeRes.text();
    assert.match(html, /两步验证/);
    assert.equal(challengeRes.headers.get('set-cookie'), null);
    const challenge = challengeOf(html);

    const wrong = await form(app, '/login/2fa', { challenge, code: '111111' }, ip);
    assert.equal(wrong.status, 401);

    const code2 = await generateTotp(setup.secret);
    const ok = await form(app, '/login/2fa', { challenge, code: code2 }, ip);
    assert.equal(ok.status, 302);
    const cookie = cookieOf(ok);
    assert.match(cookie, /^remember_me=/);

    // 同一个验证码不能重放
    const replay = await form(app, '/login/2fa', { challenge, code: code2 }, ip);
    assert.equal(replay.status, 401);

    // 恢复码：一次性
    const challenge2 = challengeOf(await (await form(app, '/login', { username: 'tester', password: 'password123' }, ip)).text());
    const withBackup = await form(app, '/login/2fa', { challenge: challenge2, code: backupCodes[0] }, ip);
    assert.equal(withBackup.status, 302);
    const reuse = await form(app, '/login/2fa', { challenge: challenge2, code: backupCodes[0] }, ip);
    assert.equal(reuse.status, 401);

    const status2 = await (await app.request('/api/2fa/status', { headers: { Cookie: cookie } })).json();
    assert.equal(status2.backupCodesLeft, 7);

    // 关闭：需要密码 + 验证码/恢复码
    const disableWrong = await app.json('/api/2fa/disable', { password: 'password123', code: '000000' });
    assert.equal(disableWrong.status, 403);
    const disableNoCode = await app.json('/api/2fa/disable', { password: 'password123' });
    assert.equal(disableNoCode.status, 403);
    const disable = await app.json('/api/2fa/disable', { password: 'password123', code: backupCodes[1] });
    assert.equal(disable.status, 200);

    const directAgain = await form(app, '/login', { username: 'tester', password: 'password123' }, ip);
    assert.equal(directAgain.status, 302);
});

test('会话管理：列出、撤销其他会话、撤销当前会话', async (t) => {
    const app = await createTestApp({});
    t.after(() => app.d1.close());
    const ip = '10.3.0.1';

    let body = await (await app.request('/api/sessions')).json();
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0].current, true);
    assert.equal(body.sessions[0].userAgent, 'node-test');
    assert.equal(body.sessions[0].ip, '127.0.0.1');

    const login = await form(app, '/login', { username: 'tester', password: 'password123', remember: 'on' }, ip);
    assert.equal(login.status, 302);
    assert.match(login.headers.get('set-cookie') || '', /Max-Age=2592000/);
    const cookie = cookieOf(login);

    body = await (await app.request('/api/sessions', { headers: { Cookie: cookie } })).json();
    assert.equal(body.sessions.length, 2);
    assert.equal(body.sessions.filter(s => s.current).length, 1);

    const revokeOthers = await app.request('/api/sessions/revoke-others', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(revokeOthers.status, 200);
    assert.equal((await app.request('/api/user/me')).status, 401, '旧会话应失效');
    assert.equal((await app.request('/api/user/me', { headers: { Cookie: cookie } })).status, 200);

    body = await (await app.request('/api/sessions', { headers: { Cookie: cookie } })).json();
    assert.equal(body.sessions.length, 1);
    const current = body.sessions[0];

    const revoke = await app.request(`/api/sessions/${current.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
    assert.equal(revoke.status, 200);
    assert.match(revoke.headers.get('set-cookie') || '', /remember_me=;/);
    assert.equal((await app.request('/api/user/me', { headers: { Cookie: cookie } })).status, 401);
});
