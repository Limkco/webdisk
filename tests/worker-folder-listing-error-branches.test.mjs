import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('folder listing handles malformed IDs and maps database query failures to a safe error', async t => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());
    assert.equal((await app.request('/api/user/me')).status, 200);
    await app.settle();

    const invalid = await app.request('/api/folder/not-encrypted');
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).message, '无效的文件夹 ID');

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalError = console.error;
    const errors = [];
    app.env.DB.prepare = sql => {
        if (/FROM folders f/i.test(String(sql))) throw new Error('folder table temporarily unavailable');
        return originalPrepare(sql);
    };
    console.error = (...args) => errors.push(args);
    try {
        const response = await app.request(`/api/folder/${encodeURIComponent(app.encryptId(app.accounts.tester.rootId))}`);
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { success: false, message: '加载文件夹失败' });
    } finally {
        app.env.DB.prepare = originalPrepare;
        console.error = originalError;
    }
    assert.ok(errors.some(args => args[0] === 'Load folder failed:'));
});
