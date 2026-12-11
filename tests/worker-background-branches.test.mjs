import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('system task and all maintenance cleanup failures are isolated and logged', async t => {
    const app = await createTestApp({ config: {
        storageMode: 'webdav', webdav: { endpoint: 'https://maintenance.invalid' }
    } });
    t.after(() => app.d1.close());
    await app.kv.put('system_deployed_version', 'old-version');
    await app.kv.put('last_maintenance_at', '0');

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    const originalPut = app.kv.put.bind(app.kv);
    const originalError = console.error;
    const originalLog = console.log;
    const errors = [];
    const logs = [];
    const failureMatchers = [
        [/DELETE FROM auth_tokens WHERE expires_at/i, 'token cleanup failure'],
        [/DELETE FROM audit_logs WHERE created_at/i, 'audit cleanup failure'],
        [/DELETE FROM metrics_daily WHERE day/i, 'metrics cleanup failure'],
        [/DELETE FROM shares WHERE expires_at/i, 'share cleanup failure']
    ];
    let userListQueries = 0;
    app.env.DB.prepare = sql => {
        if (/SELECT id FROM users ORDER BY id/i.test(String(sql)) && ++userListQueries > 1) {
            throw new Error('trash cleanup failure');
        }
        const match = failureMatchers.find(([pattern]) => pattern.test(String(sql)));
        if (match) throw new Error(match[1]);
        return originalPrepare(sql);
    };
    app.kv.put = async (key, value) => {
        if (key === 'system_deployed_version') throw new Error('version marker write unavailable');
        return originalPut(key, value);
    };
    console.error = (...args) => errors.push(args);
    console.log = (...args) => logs.push(args);

    try {
        const response = await app.anonymous('/api/public/share/no-such-share');
        assert.equal(response.status, 404, JSON.stringify(errors.map(args => args.map(arg => arg?.message || String(arg)))));
        await app.settle();
    } finally {
        app.env.DB.prepare = originalPrepare;
        app.kv.put = originalPut;
        console.error = originalError;
        console.log = originalLog;
    }

    assert.ok(errors.some(args => args[0] === '[System] 维护任务异常:' && /version marker write unavailable/.test(args[1]?.message)));
    for (const label of ['token cleanup failure', 'trash cleanup failure', 'audit cleanup failure', 'metrics cleanup failure', 'share cleanup failure']) {
        assert.ok(errors.some(args => args.some(arg => String(arg).includes(label))), `expected isolated ${label}`);
    }
    const summary = logs.find(args => args[0] === '[Maintenance] 清理完成');
    assert.ok(summary);
    assert.deepEqual(summary[1], { tokens: false, trash: false, audit: false, metrics: false, shares: false });
});
