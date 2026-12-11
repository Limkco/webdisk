import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

async function responseJson(app, path, body) {
    const response = await app.json(path, body);
    return { response, body: await response.json() };
}

test('storage config endpoints mask secrets, validate endpoints, accept legacy WebDAV arrays, and preserve blank secrets', async t => {
    const app = await createTestApp({ config: {
        webdav: { endpoint: 'https://old-dav.example', username: 'old-user', password: 'dav-secret' },
        s3: {
            endpoint: 'https://old-s3.example', bucketName: 'bucket', accessKeyId: 'AK', secretAccessKey: 's3-secret'
        },
        telegram: { botToken: 'bot-secret', chatId: '-100123' }
    } });
    t.after(() => app.d1.close());

    const webdav = await app.request('/api/admin/webdav');
    assert.deepEqual(await webdav.json(), [{
        endpoint: 'https://old-dav.example', username: 'old-user', password: '', hasPassword: true
    }]);
    const s3 = await app.request('/api/admin/s3');
    assert.deepEqual(await s3.json(), { s3: {
        endpoint: 'https://old-s3.example', bucketName: 'bucket', accessKeyId: 'AK',
        secretAccessKey: '', hasSecretAccessKey: true
    } });
    const telegram = await app.request('/api/admin/telegram');
    assert.deepEqual(await telegram.json(), { chatId: '-100123', botToken: '', hasBotToken: true });

    for (const [path, body] of [
        ['/api/admin/webdav', { endpoint: 'ftp://not-secure.example' }],
        ['/api/admin/s3', { endpoint: 's3://not-http.example' }]
    ]) {
        const result = await responseJson(app, path, body);
        assert.equal(result.response.status, 400);
        assert.equal(result.body.message, 'Endpoint 必须是 http(s) 地址');
    }
    for (const path of ['/api/admin/webdav', '/api/admin/s3', '/api/admin/telegram']) {
        const result = await responseJson(app, path, null);
        assert.equal(result.response.status, 400);
        assert.equal(result.body.message, '配置格式错误');
    }

    const savedWebdav = await responseJson(app, '/api/admin/webdav', [{
        endpoint: 'https://new-dav.example', username: 'new-user', password: ''
    }]);
    assert.equal(savedWebdav.response.status, 200);
    assert.deepEqual(savedWebdav.body, { success: true });

    const savedS3 = await responseJson(app, '/api/admin/s3', {
        endpoint: 'https://new-s3.example', bucketName: 'new-bucket', secretAccessKey: ''
    });
    assert.equal(savedS3.response.status, 200);
    assert.deepEqual(savedS3.body, { success: true });

    const savedTelegram = await responseJson(app, '/api/admin/telegram', { botToken: '', chatId: '-100456' });
    assert.equal(savedTelegram.response.status, 200);
    assert.deepEqual(savedTelegram.body, { success: true });

    const stored = await app.kv.get('config', { type: 'json' });
    assert.deepEqual(stored.webdav, {
        endpoint: 'https://new-dav.example', username: 'new-user', password: 'dav-secret'
    });
    assert.deepEqual(stored.s3, {
        endpoint: 'https://new-s3.example', bucketName: 'new-bucket', accessKeyId: 'AK', secretAccessKey: 's3-secret'
    });
    assert.deepEqual(stored.telegram, { botToken: 'bot-secret', chatId: '-100456' });
});

test('storage config endpoints normalize malformed bodies without exposing stored secrets', async t => {
    const app = await createTestApp({ config: { webdav: { endpoint: 'https://dav.example', password: 'keep-me' } } });
    t.after(() => app.d1.close());

    const malformed = await app.request('/api/admin/webdav', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{'
    });
    assert.equal(malformed.status, 200);
    assert.deepEqual(await malformed.json(), { success: true });
    const after = await app.kv.get('config', { type: 'json' });
    assert.equal(after.webdav.endpoint, 'https://dav.example');
    assert.equal(after.webdav.password, 'keep-me');
});
