import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

async function raw(app, body) {
    return app.request('/api/admin/set-quota', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

test('admin quota updates reject invalid targets/amounts and store floored non-negative limits', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const userId = app.accounts.tester.id;

    const malformed = await raw(app, '{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).message, '无效的用户 ID');

    const invalidId = await app.json('/api/admin/set-quota', { userId: 'not-a-number', maxBytes: 100 });
    assert.equal(invalidId.status, 400);
    assert.equal((await invalidId.json()).message, '无效的用户 ID');

    const missingUser = await app.json('/api/admin/set-quota', { userId: 999999, maxBytes: 100 });
    assert.equal(missingUser.status, 404);
    assert.equal((await missingUser.json()).message, '用户不存在');

    for (const maxBytes of ['not-a-number', -1]) {
        const invalidQuota = await app.json('/api/admin/set-quota', { userId, maxBytes });
        assert.equal(invalidQuota.status, 400);
        assert.equal((await invalidQuota.json()).message, '配额必须是非负数字（0 表示无限制）');
    }

    const limited = await app.json('/api/admin/set-quota', { userId, maxBytes: 1234.9 });
    assert.equal(limited.status, 200);
    assert.deepEqual(await limited.json(), { success: true });
    assert.equal((await app.db.get('SELECT max_storage_bytes FROM users WHERE id = ?', [userId])).max_storage_bytes, 1234);

    const unlimited = await app.json('/api/admin/set-quota', { userId, maxBytes: 0 });
    assert.equal(unlimited.status, 200);
    assert.equal((await app.db.get('SELECT max_storage_bytes FROM users WHERE id = ?', [userId])).max_storage_bytes, 0);
});
