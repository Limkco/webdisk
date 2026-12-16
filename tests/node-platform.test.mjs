import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNodeBindings, createNodeAssetsBinding } from '../src/node/platform.js';
import { createNodeServer } from '../src/node/server.js';
import { decryptBackup } from '../src/backup.js';

const supportsNodeSqlite = (() => {
    const [major, minor] = process.versions.node.split('.').map(Number);
    return major > 22 || (major === 22 && minor >= 13);
})();

async function makeTempDirectory(t) {
    const directory = await mkdtemp(join(tmpdir(), 'webdisk-node-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('default npm start runs standalone Node without build-time development dependencies', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(packageJson.scripts.start, 'node src/node/server.js');
    assert.equal(packageJson.scripts['start:node'], 'node src/node/server.js');
    assert.equal(packageJson.scripts['start:pages'], 'npm run dev');
    assert.equal(packageJson.scripts.dev, 'npm run build && wrangler pages dev public');
    assert.equal(packageJson.engines.node, '>=22.13.0');
    assert.equal(packageJson.devDependencies.wrangler, '4.86.0');
});

test('Node D1 and KV bindings persist data and roll back failed batches', { skip: !supportsNodeSqlite }, async t => {
    const directory = await makeTempDirectory(t);
    const databasePath = join(directory, 'webdisk.sqlite');
    const options = { env: {}, databasePath, dataDirectory: join(directory, 'data'), assetsDirectory: directory };
    let bindings = await createNodeBindings(options);
    assert.equal(bindings.env.NODE_STORAGE_ROOT, join(directory, 'data', 'storage'));
    assert.equal(bindings.env.NODE_SELF_HOSTED, true);
    await bindings.env.DB.prepare('CREATE TABLE node_adapter_rows (id INTEGER PRIMARY KEY, value TEXT NOT NULL)').run();
    await bindings.env.DB.prepare('INSERT INTO node_adapter_rows (value) VALUES (?)').bind('persisted').run();
    await bindings.env.CONFIG_KV.put('plain', 'stored');
    await bindings.env.CONFIG_KV.put('json', JSON.stringify({ enabled: true }), { expirationTtl: 60 });
    await bindings.env.CONFIG_KV.put('kv/prefix/a', 'a');
    await bindings.env.CONFIG_KV.put('kv/prefix/b', 'b');
    const firstPage = await bindings.env.CONFIG_KV.list({ prefix: 'kv/prefix/', limit: 1 });
    assert.equal(firstPage.list_complete, false);
    assert.equal(firstPage.keys.length, 1);
    const secondPage = await bindings.env.CONFIG_KV.list({ prefix: 'kv/prefix/', limit: 1, cursor: firstPage.cursor });
    assert.deepEqual(secondPage.keys.map(key => key.name), ['kv/prefix/b']);

    await assert.rejects(bindings.env.DB.batch([
        bindings.env.DB.prepare('INSERT INTO node_adapter_rows (value) VALUES (?)').bind('rolled-back'),
        bindings.env.DB.prepare('INSERT INTO missing_node_adapter_table (value) VALUES (?)').bind('failure')
    ]));
    assert.equal((await bindings.env.DB.prepare('SELECT COUNT(*) AS count FROM node_adapter_rows WHERE value = ?').bind('rolled-back').first()).count, 0);
    bindings.close();

    bindings = await createNodeBindings(options);
    t.after(() => bindings.close());
    const rows = await bindings.env.DB.prepare('SELECT value FROM node_adapter_rows ORDER BY id').all();
    assert.deepEqual(rows.results, [{ value: 'persisted' }]);
    assert.equal(await bindings.env.CONFIG_KV.get('plain'), 'stored');
    assert.deepEqual(await bindings.env.CONFIG_KV.get('json', { type: 'json' }), { enabled: true });
});

test('Node Pages assets binding serves clean HTML URLs, ranges, and rejects traversal', async t => {
    const directory = await makeTempDirectory(t);
    await mkdir(join(directory, 'nested'), { recursive: true });
    await writeFile(join(directory, 'login.html'), '<h1>login-page</h1>');
    await writeFile(join(directory, 'nested', 'asset.txt'), 'abcdef');
    const assets = createNodeAssetsBinding(directory);

    const cleanUrl = await assets.fetch(new Request('http://localhost/login'));
    assert.equal(cleanUrl.status, 200);
    assert.match(cleanUrl.headers.get('content-type'), /text\/html/);
    assert.equal(await cleanUrl.text(), '<h1>login-page</h1>');

    const partial = await assets.fetch(new Request('http://localhost/nested/asset.txt', {
        headers: { Range: 'bytes=1-3' }
    }));
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 1-3/6');
    assert.equal(await partial.text(), 'bcd');

    const traversal = await assets.fetch(new Request('http://localhost/%2e%2e/secret.txt'));
    assert.equal(traversal.status, 404);
});

test('Node HTTP server starts the Worker app with persistent SQLite and serves setup', { skip: !supportsNodeSqlite }, async t => {
    const directory = await makeTempDirectory(t);
    const application = await createNodeServer({
        env: { SESSION_SECRET: 'test-only-node-session-secret', NODE_DATA_DIR: directory, NODE_TRUST_PROXY: 'true' },
        host: '127.0.0.1',
        port: 0,
        assetsDirectory: join(process.cwd(), 'public'),
        schedulerIntervalMs: 0
    });
    t.after(() => application.close());
    const address = await application.listen();
    const origin = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${origin}/setup`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(await response.text(), /创建管理员|管理员/);

    const initialized = await fetch(`${origin}/setup`, {
        method: 'POST',
        headers: { Origin: origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ password: 'NodeServer-Test-Password-123' })
    });
    assert.equal(initialized.status, 200, await initialized.clone().text());
    assert.match(await initialized.text(), /初始化成功|admin/);
    assert.equal(application.env.DB.sqlite.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
        .get('table', 'users')?.name, 'users');

    const login = await fetch(`${origin}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: origin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password: 'NodeServer-Test-Password-123' })
    });
    assert.equal(login.status, 302, await login.clone().text());
    const cookie = (login.headers.get('set-cookie') || '').split(';', 1)[0];
    assert.match(cookie, /^remember_me=/);

    const forwardedOrigin = await fetch(`${origin}/api/file/save`, {
        method: 'POST',
        headers: {
            Origin: 'https://pan.example.test',
            'X-Forwarded-Host': 'pan.example.test',
            'X-Forwarded-Proto': 'https',
            'content-type': 'application/json'
        },
        body: '{}'
    });
    assert.equal(forwardedOrigin.status, 401, await forwardedOrigin.clone().text());

    const storageMode = await fetch(`http://127.0.0.1:${address.port}/api/admin/storage-mode`, {
        headers: { Cookie: cookie }
    });
    assert.equal(storageMode.status, 200, await storageMode.clone().text());
    assert.ok((await storageMode.json()).available.includes('local'), 'Node runtime advertises its local filesystem backend');

    const added = await fetch(`${origin}/api/admin/storages`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'local', name: 'Node local', config: { directory: 'node-tests' } })
    });
    assert.equal(added.status, 200, await added.clone().text());
    const addedSource = await added.json();
    assert.ok(addedSource.id);

    const listed = await fetch(`http://127.0.0.1:${address.port}/api/admin/storages`, {
        headers: { Cookie: cookie }
    });
    assert.equal(listed.status, 200, await listed.clone().text());
    const listing = await listed.json();
    assert.equal(listing.localStorageAvailable, true);
    assert.ok(listing.types.includes('local'));
    assert.ok(listing.storages.some(source => source.id === addedSource.id && source.type === 'local'));

    const storageTest = await fetch(`${origin}/api/admin/storage-test`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'content-type': 'application/json' },
        body: JSON.stringify({ id: addedSource.id })
    });
    assert.equal(storageTest.status, 200, await storageTest.clone().text());
    assert.match((await storageTest.json()).message, /本地存储目录可读写/);
    assert.equal((await stat(join(directory, 'storage', 'node-tests'))).isDirectory(), true,
        'connection test should initialize the chosen source subdirectory under NODE_STORAGE_ROOT');

    const passphrase = 'node-local-backup-test';
    const backupSettings = await fetch(`${origin}/api/admin/backups/settings`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'content-type': 'application/json' },
        body: JSON.stringify({
            passphrase,
            enabled: false,
            storageId: addedSource.id,
            path: 'system-backups',
            frequencyHours: 24,
            retentionCount: 7,
            backupOnChange: true,
            changeDebounceMinutes: 15
        })
    });
    assert.equal(backupSettings.status, 200, await backupSettings.clone().text());

    const backupResponse = await fetch(`${origin}/api/admin/backups/run`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'content-type': 'application/json' },
        body: '{}'
    });
    const backupResult = await backupResponse.json();
    assert.equal(backupResponse.status, 200, JSON.stringify(backupResult));
    assert.equal(backupResult.success, true);
    const archivePath = join(directory, 'storage', 'node-tests', 'system-backups', backupResult.backup.fileName);
    const archive = await readFile(archivePath, 'utf8');
    const payload = await decryptBackup(archive, passphrase);
    assert.equal(payload.format, 'webdisk-system-backup');
    assert.equal(payload.settings.storageId, addedSource.id);

    const backupDashboard = await fetch(`http://127.0.0.1:${address.port}/api/admin/backups`, {
        headers: { Cookie: cookie }
    });
    assert.equal(backupDashboard.status, 200, await backupDashboard.clone().text());
    const dashboard = await backupDashboard.json();
    assert.equal(dashboard.backups.length, 1);
    assert.equal(dashboard.backups[0].fileName, backupResult.backup.fileName);
    assert.equal(JSON.stringify(dashboard).includes(passphrase), false, 'backup dashboard never reveals the passphrase');
});
