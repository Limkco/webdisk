import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

function rawJson(app, path, body) {
    return app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

async function readJson(response) {
    return { status: response.status, body: await response.json() };
}

test('admin user permission and promotion routes reject malformed, stale, and incompatible updates', async t => {
    const app = await createTestApp({ users: [
        { username: 'admin', password: 'password123', isAdmin: true, session: 'test-token' },
        { username: 'member', password: 'password123', isAdmin: false }
    ] });
    t.after(() => app.d1.close());

    const memberId = app.accounts.member.id;
    const adminId = app.accounts.admin.id;
    for (const body of ['{', JSON.stringify({ userId: 'invalid', permissions: {}, isDisabled: false }),
        JSON.stringify({ userId: 999999, permissions: {}, isDisabled: false }),
        JSON.stringify({ userId: adminId, permissions: {}, isDisabled: false }),
        JSON.stringify({ userId: memberId, permissions: null, isDisabled: false }),
        JSON.stringify({ userId: memberId, permissions: [], isDisabled: false }),
        JSON.stringify({ userId: memberId, permissions: { unexpected: true }, isDisabled: false }),
        JSON.stringify({ userId: memberId, permissions: { write: 'yes' }, isDisabled: false }),
        JSON.stringify({ userId: memberId, permissions: {}, isDisabled: 'false' })]) {
        const result = await readJson(await rawJson(app, '/api/admin/user-permissions', body));
        assert.ok(result.status === 400 || result.status === 404, JSON.stringify(result));
    }

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    app.env.DB.prepare = sql => {
        if (/UPDATE users SET permissions = \?, is_disabled = \? WHERE id = \?/i.test(String(sql))) {
            return { bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }) };
        }
        return originalPrepare(sql);
    };
    try {
        const racedUpdate = await app.json('/api/admin/user-permissions', {
            userId: memberId, permissions: { write: false }, isDisabled: false
        });
        assert.equal(racedUpdate.status, 404);
        assert.equal((await racedUpdate.json()).message, '用户不存在');
    } finally {
        app.env.DB.prepare = originalPrepare;
    }

    for (const body of ['{', JSON.stringify({ userId: 'invalid' }), JSON.stringify({ userId: 999999 })]) {
        const result = await readJson(await rawJson(app, '/api/admin/promote-user', body));
        assert.ok(result.status === 400 || result.status === 404, JSON.stringify(result));
    }
    const alreadyAdmin = await app.json('/api/admin/promote-user', { userId: adminId });
    assert.equal(alreadyAdmin.status, 200);
    assert.deepEqual(await alreadyAdmin.json(), { success: true, alreadyAdmin: true });

    const setShortPassword = await app.json('/api/admin/change-password', { userId: memberId, newPassword: 'short' });
    assert.equal(setShortPassword.status, 200, '管理员可以为普通用户设置短密码');
    const cannotPromote = await app.json('/api/admin/promote-user', { userId: memberId });
    assert.equal(cannotPromote.status, 400);
    assert.equal((await cannotPromote.json()).message,
        '管理员密码至少需要 6 个字符，请先为该用户设置至少 6 位密码');
    const setAdminPassword = await app.json('/api/admin/change-password', {
        userId: memberId, newPassword: 'member-admin-password'
    });
    assert.equal(setAdminPassword.status, 200);

    const promoted = await app.json('/api/admin/promote-user', { userId: memberId });
    assert.equal(promoted.status, 200);
    assert.deepEqual(await promoted.json(), { success: true, userId: memberId, isAdmin: true });
});

test('admin user listings contain the manager-only failure boundary', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    console.error = () => {};
    app.env.DB.prepare = sql => {
        if (/SELECT id, username, is_admin, max_storage_bytes, permissions, is_disabled FROM users/i.test(String(sql))) {
            return { bind: () => ({ all: async () => { throw new Error('simulated user-list outage'); } }) };
        }
        return originalPrepare(sql);
    };
    try {
        const response = await app.request('/api/admin/users-with-quota');
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { success: false, message: 'simulated user-list outage' });
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
});

test('storage listing reports independently failed usage, mount, and content queries', async t => {
    const app = await createTestApp({ config: {
        defaultStorageId: 'remote',
        storages: [{ id: 'remote', type: 'webdav', name: 'Remote', enabled: true,
            config: { endpoint: 'https://remote.invalid' } }]
    } });
    t.after(() => app.d1.close());
    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    const originalWarn = console.warn;
    const warnings = [];
    console.error = () => {};
    console.warn = (...args) => warnings.push(args);
    app.env.DB.prepare = sql => {
        const text = String(sql);
        const message = text.includes('SELECT source_id, COUNT(*) AS files')
            ? 'usage query unavailable'
            : text.includes('SELECT f.id, f.user_id, f.name, f.mount_source_id')
                ? 'mount query unavailable'
                : text.includes('SELECT COUNT(*) AS n FROM files file')
                    ? 'content query unavailable'
                    : null;
        if (message) {
            return { bind: () => ({
                all: async () => { throw new Error(message); },
                first: async () => { throw new Error(message); }
            }) };
        }
        return originalPrepare(sql);
    };
    try {
        const response = await app.request('/api/admin/storages');
        assert.equal(response.status, 200, await response.clone().text());
        const body = await response.json();
        assert.equal(body.storages[0].usage.bytes, 0);
        assert.equal(body.storages[0].contents.files, 0);
        assert.ok(warnings.some(args => args[0] === '源用量统计失败:'));
        assert.ok(warnings.some(args => args[0] === '挂载目录查询失败:'));
        assert.ok(warnings.some(args => String(args[0]).includes('内容检查失败:')));
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
        console.warn = originalWarn;
    }
});
