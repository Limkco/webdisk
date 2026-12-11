import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('known storage initialization failures are returned as actionable messages', async t => {
    const cases = [
        {
            config: { storageMode: 'webdav', webdav: {} },
            env: {},
            expected: 'WebDAV 存储模式已启用，但未填写 Endpoint。'
        },
        {
            config: { storageMode: 's3', s3: {} },
            env: {},
            expected: 'S3 存储模式已启用，但配置不完整（endpoint / bucketName 必填）。'
        },
        {
            config: { storageMode: 'r2' },
            env: {},
            expected: 'R2 存储模式已启用，但未绑定 R2 存储桶（绑定变量名必须为 R2）。'
        },
        {
            config: { storageMode: 'telegram' },
            env: {},
            expected: 'Telegram 存储模式已启用，但未找到 Bot Token 或 Chat ID（请检查环境变量 TG_BOT_TOKEN 和 TG_CHAT_ID）。'
        }
    ];

    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        for (const { config, env, expected } of cases) {
            const app = await createTestApp({ config, env });
            t.after(() => app.d1.close());
            const response = await app.upload([{ name: 'failure.txt', content: 'x' }]);
            assert.equal(response.status, 503);
            assert.equal((await response.json()).message, expected);
        }
    } finally {
        console.warn = originalWarn;
    }
});

test('unexpected storage constructor failures use the generic safe initialization message', async t => {
    const app = await createTestApp({
        config: {
            storageMode: 'webdav',
            webdav: { endpoint: 'https://webdav.invalid', username: 'user', password: 'π' }
        }
    });
    t.after(() => app.d1.close());
    const originalWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(args);
    try {
        const response = await app.upload([{ name: 'failure.txt', content: 'x' }]);
        assert.equal(response.status, 503);
        assert.equal((await response.json()).message, '默认存储源初始化失败，请检查存储源类型、必填配置和绑定。');
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.some(args => args[0] === '⚠️ 存储初始化警告:'));
});
