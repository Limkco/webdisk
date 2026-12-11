import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestApp } from './helpers/test-app.mjs';

test('bootstrap HTML escapes apostrophes in a configured initial password', async t => {
    const secret = "initial<'&password";
    const app = await createTestApp({
        env: { INITIAL_ADMIN_PASSWORD: secret },
        users: [{ username: 'member', password: 'password123', isAdmin: false, session: 'test-token' }]
    });
    t.after(() => app.d1.close());

    const response = await app.request('/setup', {
        method: 'POST',
        headers: { 'Accept': 'text/html', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'password=ignored'
    });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.ok(html.includes('initial&lt;&#39;&amp;password'));
    assert.equal(html.includes(secret), false);
});
