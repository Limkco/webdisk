import test from 'node:test';
import assert from 'node:assert/strict';
import { R2Storage } from '../src/storage/r2.js';
import { S3Storage } from '../src/storage/s3.js';
import { TelegramStorage } from '../src/storage/telegram.js';
import { WebDAVStorage } from '../src/storage/webdav.js';
import { createTestApp } from './helpers/test-app.mjs';

const ADAPTERS = {
    telegram: TelegramStorage,
    webdav: WebDAVStorage,
    s3: S3Storage,
    r2: R2Storage
};

async function uploadFailure(t, type, error, extra = {}) {
    const config = {
        storageMode: type,
        [type]: type === 'telegram'
            ? { botToken: '123:configured-bot-secret', chatId: '-1009988', nested: [{ apiToken: 'array-secret' }] }
            : type === 'webdav'
                ? { endpoint: 'https://webdav.private.invalid', password: 'dav-secret' }
                : type === 's3'
                    ? { endpoint: 'https://s3.private.invalid', bucketName: 'bucket', region: 'auto', accessKeyId: 'key', secretAccessKey: 'secret' }
                    : {}
    };
    const app = await createTestApp({ config, env: type === 'r2' ? { R2: {} } : extra.env || {} });
    t.after(() => app.d1.close());
    const Adapter = ADAPTERS[type];
    const originalUpload = Adapter.prototype.upload;
    Adapter.prototype.upload = async () => { throw error; };
    const originalError = console.error;
    console.error = () => {}; // Expected storage failures are asserted through the sanitized route result.
    try {
        const response = await app.upload([{ name: 'error.txt', content: 'x' }]);
        assert.equal(response.status, 200);
        const result = (await response.json()).results[0];
        assert.equal(result.success, false);
        return result.error;
    } finally {
        Adapter.prototype.upload = originalUpload;
        console.error = originalError;
    }
}

test('upload failure normalization covers generic adapter errors and prevents secrets from leaking', async t => {
    assert.equal(
        await uploadFailure(t, 'telegram', new Error('unexpected Telegram response')),
        'Telegram 上传失败，请检查 Bot 配置、会话权限和网络后重试。'
    );
    assert.equal(
        await uploadFailure(t, 'webdav', new Error('unexpected WebDAV response')),
        'WebDAV 上传失败，请检查 Endpoint、认证信息和目录权限。'
    );
    assert.equal(
        await uploadFailure(t, 's3', new Error('unexpected S3 response')),
        'S3 上传失败，请检查访问密钥、存储桶权限和配置。'
    );
    assert.equal(
        await uploadFailure(t, 'r2', new Error('unexpected R2 response')),
        'R2 上传失败，请检查 R2 存储桶绑定和访问权限。'
    );

    const sanitized = await uploadFailure(t, 'telegram', new Error(
        'Telegram 单文件上传上限为 50 MB; token=123:configured-bot-secret; apiToken=array-secret; ' +
        'password=dav-secret; Bearer hidden-bearer; https://leak.invalid/private; bot123:more-secret\nnext line'
    ));
    assert.match(sanitized, /^Telegram 单文件上传上限为 50 MB/);
    for (const secret of [
        'configured-bot-secret', 'array-secret', 'dav-secret', 'hidden-bearer', 'leak.invalid', 'more-secret'
    ]) assert.equal(sanitized.includes(secret), false, `redacted message must not contain ${secret}`);
    assert.equal(sanitized.includes('\n'), false, 'newlines are normalized before the safe message is returned');
    assert.ok(sanitized.includes('next line'));
    assert.ok(sanitized.length <= 500);
});

test('upload preserves the distinct WebDAV duplicate-name error rather than masking it', async t => {
    const error = await uploadFailure(t, 'webdav', new Error('远端已存在同名项目'));
    assert.equal(error, '远端已存在同名项目');
});
