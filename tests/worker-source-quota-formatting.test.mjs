import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp, startFakeWebDAV } from './helpers/test-app.mjs';

async function setup(t, quotaBytes) {
    const remote = await startFakeWebDAV();
    t.after(() => remote.server.close());
    const app = await createTestApp({
        config: {
            defaultStorageId: 'quota-dav',
            storages: [{
                id: 'quota-dav', type: 'webdav', name: 'Quota DAV', enabled: true,
                ...(quotaBytes === undefined ? {} : { quotaBytes }),
                config: { endpoint: remote.endpoint }
            }]
        }
    });
    t.after(() => app.d1.close());
    return app;
}

test('a multi-source storage without a positive quota is unlimited', async t => {
    const app = await setup(t, 0);
    const response = await app.upload([{ name: 'unlimited.txt', content: 'x'.repeat(4096) }]);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
});

test('source quota errors format used and maximum capacity in binary units', async t => {
    const app = await setup(t, 1536);
    const first = await app.upload([{ name: 'first-kib.txt', content: 'x'.repeat(1024) }]);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).success, true);

    const rejected = await app.upload([{ name: 'second-kib.txt', content: 'x'.repeat(1024) }]);
    assert.equal(rejected.status, 413);
    assert.equal(
        (await rejected.json()).message,
        '存储源「Quota DAV」空间不足：已用 1.0 KB / 上限 1.5 KB'
    );
});
