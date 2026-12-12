import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';
import { createTestApp } from './helpers/test-app.mjs';

const ctx = { waitUntil(promise) { Promise.resolve(promise).catch(() => {}); }, passThroughOnException() {} };

test('rate-limit bucket cleanup evicts expired keys after the map exceeds its cap', async t => {
    const app = await createTestApp();
    t.after(() => app.d1.close());
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;

    const request = (ip) => worker.fetch(new Request('https://webdisk.example/api/public/share/missing/auth', {
        method: 'POST',
        headers: { Origin: 'https://webdisk.example', 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: '{'
    }), app.env, ctx);

    try {
        for (let i = 0; i < 5002; i++) {
            const ip = `10.${(i >> 16) & 255}.${(i >> 8) & 255}.${i & 255}`;
            const response = await request(ip);
            assert.equal(response.status, 400);
        }
        now += 11 * 60 * 1000;
        const afterExpiry = await request('192.0.2.1');
        assert.equal(afterExpiry.status, 400);
    } finally {
        Date.now = originalNow;
    }
});
