import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

const context = { waitUntil() {}, passThroughOnException() {} };

async function storageFailure(app) {
    const response = await app.upload([{ name: 'failure.txt', content: 'x' }]);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, false);
    return body.results[0].error;
}

test('static page fallback handles missing bindings and versioned HTML assets', async () => {
    const previousVersion = globalThis.__ASSET_VERSION__;
    globalThis.__ASSET_VERSION__ = 'worker-test-fingerprint';
    try {
        const { default: worker } = await import(`../src/worker.js?asset-coverage=${Date.now()}`);
        const missing = await worker.fetch(new Request('https://webdisk.example/login'), {
            SESSION_SECRET: 'worker-tests-secret-123',
            ASSETS: undefined
        }, context);
        assert.equal(missing.status, 500);
        assert.match(await missing.text(), /ASSETS binding not found/);

        const requests = [];
        const html = await worker.fetch(new Request('https://webdisk.example/login?mode=preview'), {
            SESSION_SECRET: 'worker-tests-secret-123',
            ASSETS: {
                async fetch(request) {
                    requests.push(new URL(request.url));
                    return new Response('<script src="/manager.js"></script><link href="/manager.css">', {
                        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=10' }
                    });
                }
            }
        }, context);
        assert.equal(html.status, 200);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].pathname, '/login');
        assert.equal(requests[0].search, '?mode=preview');
        assert.match(await html.text(), /manager\.js\?v=worker-test-fingerprint/);
        assert.match(html.headers.get('cache-control'), /no-cache/);

        let calls = 0;
        const fallback = await worker.fetch(new Request('https://webdisk.example/login'), {
            SESSION_SECRET: 'worker-tests-secret-123',
            ASSETS: {
                async fetch() {
                    calls++;
                    return calls === 1
                        ? new Response('not html', { headers: { 'Content-Type': 'text/plain' } })
                        : new Response('static fallback', { headers: { 'Content-Type': 'text/plain' } });
                }
            }
        }, context);
        assert.equal(fallback.status, 200);
        assert.equal(calls, 2, 'non-HTML asset response falls through to the raw ASSETS response');
        assert.equal(await fallback.text(), 'static fallback');
    } finally {
        if (previousVersion === undefined) delete globalThis.__ASSET_VERSION__;
        else globalThis.__ASSET_VERSION__ = previousVersion;
    }
});

test('upload reports safe, contextual errors for missing and disabled target storage sources', async t => {
    const config = {
        defaultStorageId: 'active',
        storages: [
            { id: 'active', type: 'webdav', name: 'Active', enabled: true, config: { endpoint: 'https://active-dav.invalid' } },
            { id: 'paused', type: 'webdav', name: 'Paused', enabled: false, config: { endpoint: 'https://paused-dav.invalid' } }
        ]
    };
    const app = await createTestApp({ config });
    t.after(() => app.d1.close());
    const rootId = app.accounts.tester.rootId;

    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['removed', rootId]);
    const removed = await app.upload([]);
    assert.equal(removed.status, 400);
    assert.equal((await removed.json()).message, '目标目录的存储源不存在或已删除，请在管理后台检查存储源配置。');

    await app.db.run('UPDATE folders SET storage_id = ? WHERE id = ?', ['paused', rootId]);
    const paused = await app.upload([]);
    assert.equal(paused.status, 400);
    assert.equal((await paused.json()).message, '目标目录的存储源已停用，请在管理后台启用该源。');
});

test('upload errors are normalized for WebDAV status and setup/network failures, S3, and R2', async t => {
    const originalFetch = globalThis.fetch;
    const apps = [];
    t.after(async () => {
        globalThis.fetch = originalFetch;
        await Promise.all(apps.map(app => app.d1.close()));
    });

    const runWithFetch = async (config, env, responder) => {
        const app = await createTestApp({ config, env });
        apps.push(app);
        globalThis.fetch = responder;
        return storageFailure(app);
    };

    const webdavStatus = await runWithFetch({
        storageMode: 'webdav', webdav: { endpoint: 'https://dav-status.invalid' }
    }, {}, async (_url, options = {}) => {
        if (options.method === 'PROPFIND') return new Response('', { status: 207 });
        return new Response('upstream detail', { status: 503 });
    });
    assert.equal(webdavStatus, 'WebDAV 上传失败（HTTP 503）');

    const webdavCreateDirectory = await runWithFetch({
        storageMode: 'webdav', webdav: { endpoint: 'https://dav-mkcol.invalid' }
    }, {}, async (_url, options = {}) => {
        if (options.method === 'PROPFIND') return new Response('', { status: 404 });
        if (options.method === 'MKCOL') return new Response('', { status: 500 });
        return new Response('', { status: 503 });
    });
    assert.equal(webdavCreateDirectory, 'WebDAV 创建目录失败（HTTP 500）');

    const webdavCheckDirectory = await runWithFetch({
        storageMode: 'webdav', webdav: { endpoint: 'https://dav-propfind.invalid' }
    }, {}, async () => new Response('', { status: 502 }));
    assert.equal(webdavCheckDirectory, 'WebDAV 目录检查失败（HTTP 502）');

    const webdavNetwork = await runWithFetch({
        storageMode: 'webdav', webdav: { endpoint: 'https://dav-network.invalid' }
    }, {}, async () => { throw new TypeError('fetch failed'); });
    assert.equal(webdavNetwork, '无法连接 WebDAV 服务，请检查 Endpoint、认证信息和网络后重试。');

    const s3Status = await runWithFetch({
        storageMode: 's3', s3: {
            endpoint: 'https://s3-status.invalid', bucketName: 'bucket', region: 'us-east-1',
            accessKeyId: 'access-key', secretAccessKey: 'secret-key'
        }
    }, {}, async () => new Response('private S3 detail', { status: 503 }));
    assert.equal(s3Status, 'S3 上传失败（HTTP 503），请检查存储桶权限和配置。');

    const s3Network = await runWithFetch({
        storageMode: 's3', s3: {
            endpoint: 'https://s3-network.invalid', bucketName: 'bucket', region: 'us-east-1',
            accessKeyId: 'access-key', secretAccessKey: 'secret-key'
        }
    }, {}, async () => { throw new TypeError('fetch failed'); });
    assert.equal(s3Network, '无法连接 S3 兼容存储，请检查 Endpoint 和网络后重试。');

    const r2Failure = await runWithFetch({ storageMode: 'r2' }, {
        R2: { async put() { throw new Error('private R2 failure detail'); } }
    }, originalFetch);
    assert.equal(r2Failure, 'R2 上传失败，请检查 R2 存储桶绑定和访问权限。');
});

test('file delivery falls back safely when the file source configuration becomes invalid', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());
    const uploaded = await app.upload([{ name: 'source.txt', content: 'stored' }]);
    assert.equal(uploaded.status, 200);
    const id = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id FROM files WHERE fileName = 'source.txt'`)[0].message_id;

    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args);
    try {
        await app.kv.put('config', JSON.stringify({ storageMode: 'webdav', webdav: {} }));
        const response = await app.request(`/download/proxy/${id}`);
        assert.equal(response.status, 500);
        assert.equal(await response.text(), 'Storage Not Configured');
    } finally {
        console.warn = originalWarn;
    }
    assert.ok(warnings.some(args => args[0] === '解析存储后端失败:'));
});

test('failed WebDAV version indexing refuses commit and retries uncertain staging cleanup', async t => {
    const dav = await startFakeWebDAV();
    t.after(() => dav.server.close());
    const app = await createTestApp({ config: { storageMode: 'webdav', webdav: { endpoint: dav.endpoint } } });
    t.after(() => app.d1.close());
    const uploaded = await app.upload([{ name: 'archive.txt', content: 'before', thumb: 'thumbnail' }]);
    assert.equal(uploaded.status, 200);
    const file = app.d1.query(`SELECT CAST(message_id AS TEXT) AS message_id, file_id, thumb_file_id FROM files WHERE fileName = 'archive.txt'`)[0];
    assert.ok(file.file_id);
    assert.ok(file.thumb_file_id);

    const originalPrepare = app.env.DB.prepare.bind(app.env.DB);
    app.env.DB.prepare = (sql) => {
        if (String(sql).includes('INSERT INTO file_versions')) throw new Error('archive store unavailable');
        return originalPrepare(sql);
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
        if (options.method === 'DELETE') return new Response('delete failed', { status: 503 });
        return originalFetch(url, options);
    };
    let saved;
    try {
        saved = await app.save(file.message_id, 'after');
    } finally {
        app.env.DB.prepare = originalPrepare;
        globalThis.fetch = originalFetch;
    }

    assert.equal(saved.status, 503, 'do not move the D1 pointer if its prior version cannot be recorded');
    const current = await app.db.get('SELECT file_id, thumb_file_id, size FROM files WHERE message_id = ?', [file.message_id]);
    assert.equal(current.file_id, file.file_id);
    assert.equal(current.thumb_file_id, file.thumb_file_id);
    assert.equal(current.size, Buffer.byteLength('before'));
    assert.equal(dav.objects.get(`/${file.file_id}`).toString(), 'before');
    const pending = await app.db.get('SELECT operation_id, state FROM file_save_operations WHERE message_id = ?',
        [file.message_id]);
    assert.equal(pending.state, 'rollback_pending');

    await app.settle();
    await app.db.run('UPDATE file_save_operations SET lease_until = 0 WHERE operation_id = ?', [pending.operation_id]);
    await app.request('/api/user/me');
    await app.settle();
    assert.equal((await app.db.get('SELECT state FROM file_save_operations WHERE operation_id = ?',
        [pending.operation_id])).state, 'rolled_back');
    assert.equal(dav.objects.size, 2, 'only the known-good file and thumbnail remain after cleanup retry');
});
