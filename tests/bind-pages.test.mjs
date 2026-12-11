
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function startStub(projectName, {
    projects = [], kvNamespaces = [], d1Databases = [], projectStatus = 200, projectResponse = null
} = {}) {
    const captured = { patch: null, created: [] };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const send = obj => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, result: obj }));
            };
            const url = req.url;
            if (url === '/accounts/A/pages/projects' && req.method === 'GET') return send(projects);
            if (url === `/accounts/A/pages/projects/${projectName}` && req.method === 'GET') {
                if (projectStatus !== 200) {
                    res.writeHead(projectStatus, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'project lookup denied' }] }));
                    return;
                }
                return send(projectResponse || {
                    name: projectName,
                    deployment_configs: {
                        production: { compatibility_date: '2024-05-01', compatibility_flags: ['nodejs_compat'], env_vars: { EXISTING: { type: 'plain_text', value: '1' } } },
                        preview: { compatibility_date: '2024-05-01', env_vars: {}, wrangler_config_hash: 'abc123' }
                    }
                });
            }
            if (url === `/accounts/A/pages/projects/${projectName}` && req.method === 'PATCH') {
                captured.patch = JSON.parse(body);
                return send({});
            }
            if (url.startsWith('/accounts/A/storage/kv/namespaces') && req.method === 'GET') return send(kvNamespaces);
            if (url.startsWith('/accounts/A/storage/kv/namespaces') && req.method === 'POST') {
                captured.created.push('kv');
                return send({ id: 'kv-new', title: 'CONFIG_KV' });
            }
            if (url.startsWith('/accounts/A/d1/database') && req.method === 'GET') return send(d1Databases);
            if (url.startsWith('/accounts/A/d1/database') && req.method === 'POST') {
                captured.created.push('d1');
                return send({ uuid: 'd1-new' });
            }
            res.writeHead(404); res.end('{}');
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => resolve({ server, captured, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

const run = (base, env = {}, args = []) => exec(process.execPath, [path.join(ROOT, 'scripts', 'bind-pages.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, CF_API_BASE: base, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'A', ...env }
}).catch(error => ({ stdout: error.stdout || '', stderr: error.stderr || '' }));

function isolatedScript(t, configText = null) {
    const dir = mkdtempSync(path.join(tmpdir(), 'bind-pages-isolated-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const scripts = path.join(dir, 'scripts');
    mkdirSync(scripts, { recursive: true });
    const script = path.join(scripts, 'bind-pages.mjs');
    copyFileSync(path.join(ROOT, 'scripts', 'bind-pages.mjs'), script);
    if (configText !== null) writeFileSync(path.join(dir, 'wrangler.jsonc'), configText);
    return { dir, script };
}

const runIsolated = (script, cwd, base, env = {}, args = []) => exec(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8',
    env: { ...process.env, CF_API_BASE: base, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'A', ...env }
}).catch(error => ({ stdout: error.stdout || '', stderr: error.stderr || '' }));

test('CF_PAGES_URL names a project, creates KV/D1, and patches production plus preview', async t => {
    const { server, captured, base } = await startStub('dragged-project');
    t.after(() => server.close());
    const result = await run(base, { CF_PAGES_URL: 'https://dragged-project.pages.dev/path' });
    assert.match(result.stdout, /项目「dragged-project」/);
    assert.deepEqual(captured.created.sort(), ['d1', 'kv']);
    const { production, preview } = captured.patch.deployment_configs;
    for (const env of [production, preview]) {
        assert.equal(env.kv_namespaces.CONFIG_KV.namespace_id, 'kv-new');
        assert.equal(env.d1_databases.DB.id, 'd1-new');
        assert.deepEqual(env.compatibility_flags, []);
    }
    assert.equal(production.compatibility_date, '2024-05-01');
    assert.deepEqual(production.env_vars.EXISTING, { type: 'plain_text', value: '1' });
    assert.equal(preview.wrangler_config_hash, 'abc123');
});

test('--project overrides CF_PAGES_URL and no-token errors are actionable', async t => {
    const { server, base } = await startStub('explicit-project');
    t.after(() => server.close());
    const result = await run(base, { CF_PAGES_URL: 'https://other.pages.dev' }, ['--project', 'explicit-project']);
    assert.match(result.stdout, /项目「explicit-project」/);
    assert.match(result.stdout, /来源：参数/);
    const missingToken = await exec(process.execPath, [path.join(ROOT, 'scripts', 'bind-pages.mjs')], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' }
    }).then(() => ({ stderr: '' }), error => ({ stderr: error.stderr || '' }));
    assert.match(missingToken.stderr, /CLOUDFLARE_API_TOKEN/);
});

test('没有本地项目名时使用唯一 Pages 项目，并复用 KV/D1 与设置合格 SESSION_SECRET', async t => {
    const { server, captured, base } = await startStub('only-project', {
        projects: { result: [{ name: 'only-project' }] },
        kvNamespaces: [{ id: 'kv-existing', title: 'CONFIG_KV' }],
        d1Databases: [{ uuid: 'd1-existing', name: 'netfile-db' }],
        projectResponse: { name: 'only-project', deployment_configs: { production: { env_vars: {} }, preview: {} } }
    });
    t.after(() => server.close());
    const { dir, script } = isolatedScript(t, 'not-json');
    const result = await runIsolated(script, dir, base, {
        CF_PROJECT_NAME: '', CF_PAGES_URL: '', PAGES_URL: '', SESSION_SECRET: 'long-enough-session-secret'
    });
    assert.match(result.stdout, /来源：账号下唯一的 Pages 项目/);
    assert.deepEqual(captured.created, [], 'already existing KV and D1 should be reused');
    for (const env of Object.values(captured.patch.deployment_configs)) {
        assert.equal(env.kv_namespaces.CONFIG_KV.namespace_id, 'kv-existing');
        assert.equal(env.d1_databases.DB.id, 'd1-existing');
        assert.deepEqual(env.env_vars.SESSION_SECRET, { type: 'secret_text', value: 'long-enough-session-secret' });
    }
});

test('本地 wrangler 项目名作为无效 CF_PAGES_URL 的回退来源', async t => {
    const { server, base } = await startStub('local-project');
    t.after(() => server.close());
    const { dir, script } = isolatedScript(t, '// comment\n{\n  "name": "local-project"\n}\n');
    const result = await runIsolated(script, dir, base, { CF_PAGES_URL: 'https://not-a-pages-host.example/path' });
    assert.match(result.stdout, /项目「local-project」/);
    assert.match(result.stdout, /来源：wrangler\.jsonc 的 name/);
});

test('无唯一项目时给出明确错误，并展示多个项目的域名回退信息', async t => {
    const multiple = await startStub('unused', { projects: [
        { name: 'one', domains: ['one.example'] }, { name: 'two', subdomain: 'two.pages.dev' }, { name: 'three' }
    ] });
    t.after(() => multiple.server.close());
    const { dir, script } = isolatedScript(t);
    const result = await runIsolated(script, dir, multiple.base, { CF_PROJECT_NAME: '', CF_PAGES_URL: '' });
    assert.match(result.stderr, /无法确定要给哪个项目绑定/);
    assert.match(result.stdout, /one\.example/);
    assert.match(result.stdout, /two\.pages\.dev/);

    const none = await startStub('unused', { projects: [] });
    t.after(() => none.server.close());
    const second = await runIsolated(script, dir, none.base, { CF_PROJECT_NAME: '', CF_PAGES_URL: '' });
    assert.match(second.stderr, /账号下还没有 Pages 项目/);
});

test('Cloudflare API authorization errors include a permission hint, and missing account is distinct from missing token', async t => {
    const { server, base } = await startStub('denied', { projectStatus: 403 });
    t.after(() => server.close());
    const denied = await run(base, { CF_PROJECT_NAME: 'denied' });
    assert.match(denied.stderr, /GET \/accounts\/A\/pages\/projects\/denied -> 403/);
    assert.match(denied.stderr, /CLOUDFLARE_API_TOKEN 具有/);

    const missingAccount = await exec(process.execPath, [path.join(ROOT, 'scripts', 'bind-pages.mjs')], {
        cwd: ROOT, encoding: 'utf8',
        env: { ...process.env, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: '' }
    }).then(() => ({ stderr: '' }), error => ({ stderr: error.stderr || '' }));
    assert.match(missingAccount.stderr, /CLOUDFLARE_ACCOUNT_ID/);
});
