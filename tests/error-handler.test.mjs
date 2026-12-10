import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestApp } from './helpers/test-app.mjs';

test('全局错误处理：网页与 API 都返回 requestId，并在日志中关联原始异常', async (t) => {
    const app = await createTestApp({ config: {} });
    t.after(() => app.d1.close());

    const originalAssetsFetch = app.env.ASSETS.fetch;
    const originalPrepare = app.env.DB.prepare;
    const originalConsoleError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    t.after(() => {
        app.env.ASSETS.fetch = originalAssetsFetch;
        app.env.DB.prepare = originalPrepare;
        console.error = originalConsoleError;
    });

    app.env.ASSETS.fetch = async () => { throw new Error('simulated static asset failure'); };
    const pageResponse = await app.request('/view/error-test');
    const pageText = await pageResponse.text();
    const pageId = pageText.match(/请求号 ([a-f0-9]{8})/i)?.[1];
    assert.equal(pageResponse.status, 500);
    assert.ok(pageId, '非 API 响应包含 8 位 requestId');
    assert.ok(!pageText.includes('simulated static asset failure'), '网页响应不泄露内部异常详情');
    assert.ok(errors.some(args => String(args[0]).includes(`[FATAL ${pageId}]`)
        && args[1]?.message === 'simulated static asset failure'), 'requestId 能关联到服务端异常日志');

    app.env.DB.prepare = () => { throw new Error('simulated database failure'); };
    const apiResponse = await app.request('/api/admin/storages');
    const apiBody = await apiResponse.json();
    assert.equal(apiResponse.status, 500);
    assert.equal(apiBody.success, false);
    assert.match(apiBody.requestId, /^[a-f0-9]{8}$/i);
    assert.ok(!JSON.stringify(apiBody).includes('simulated database failure'), 'API 响应不泄露内部异常详情');
    assert.ok(errors.some(args => String(args[0]).includes(`[FATAL ${apiBody.requestId}]`)
        && args[1]?.message.includes('simulated database failure')), 'API requestId 同样关联到异常日志');
});
