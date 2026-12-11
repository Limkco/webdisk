import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BASE_CONFIG = `// keep this JSONC comment\n{\n  "name": "fixture-app",\n  "compatibility_date": "2026-01-15",\n  "kv_namespaces": [{ "binding": "CONFIG_KV" }],\n  "d1_databases": [{ "binding": "DB", "database_name": "fixture-db" }]\n}\n`;

function fixture(t, { config = BASE_CONFIG, build = true } = {}) {
    const dir = mkdtempSync(path.join(tmpdir(), 'deploy-pages-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    mkdirSync(path.join(dir, 'public'), { recursive: true });
    const script = path.join(dir, 'scripts', 'deploy-pages.mjs');
    copyFileSync(path.join(ROOT, 'scripts', 'deploy-pages.mjs'), script);
    writeFileSync(path.join(dir, 'wrangler.jsonc'), config);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'deploy-fixture', type: 'module',
        scripts: { build: `node -e "require('node:fs').writeFileSync('public/_worker.js', 'export default {}')"` }
    }));
    if (build) writeFileSync(path.join(dir, 'public', '_worker.js'), '// prebuilt');

    const stub = path.join(dir, 'wrangler-stub.mjs');
    writeFileSync(stub, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const scenario = process.env.DEPLOY_SCENARIO || '';
const configPath = process.env.DEPLOY_CONFIG;
appendFileSync(process.env.DEPLOY_WRANGLER_CALLS, JSON.stringify({ args, scenario }) + '\\n');
const fail = (message) => { console.error(message); process.exit(2); };
const writeKv = () => {
  if (scenario === 'no-kv-id') return;
  const raw = readFileSync(configPath, 'utf8');
  writeFileSync(configPath, raw.replace(/"kv_namespaces":\\s*\\[[^\\]]*\\]/s,
    '"kv_namespaces": [{ "binding": "CONFIG_KV", "id": "kv-created" }]'));
};
const writeD1 = () => {
  if (scenario === 'no-d1-id') return;
  const raw = readFileSync(configPath, 'utf8');
  writeFileSync(configPath, raw.replace(/"d1_databases":\\s*\\[[^\\]]*\\]/s,
    '"d1_databases": [{ "binding": "DB", "database_name": "fixture-db", "database_id": "d1-created" }]'));
};
if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'list') {
  if (scenario === 'kv-list-fails') fail('kv list unavailable');
  console.log('wrangler log before JSON');
  console.log(JSON.stringify(scenario === 'reuse' ? [{ title: 'CONFIG_KV', id: 'kv-reused' }] : []));
  console.log('wrangler log after JSON');
} else if (args[0] === 'kv' && args[1] === 'namespace' && args[2] === 'create') {
  if (scenario === 'create-fails-existing') fail('cannot create kv');
  writeKv();
  console.log('created kv');
} else if (args[0] === 'd1' && args[1] === 'list') {
  if (scenario === 'd1-list-fails') fail('d1 list unavailable');
  console.log(JSON.stringify(scenario === 'reuse' ? [{ name: 'fixture-db', uuid: 'd1-reused' }] : []));
} else if (args[0] === 'd1' && args[1] === 'create') {
  if (scenario === 'create-fails-existing') fail('cannot create d1');
  writeD1();
  console.log('created d1');
} else if (args[0] === 'pages' && args[1] === 'project' && args[2] === 'create') {
  if (scenario === 'project-create-fails') fail('project already exists');
  console.log('created Pages project');
} else if (args[0] === 'pages' && args[1] === 'deploy') {
  console.log('deployment complete');
} else {
  fail('unexpected wrangler args: ' + JSON.stringify(args));
}
`);

    const preload = path.join(dir, 'fake-cloudflare-api.mjs');
    writeFileSync(preload, `
import { appendFileSync, writeFileSync } from 'node:fs';
let projectGets = 0;
const scenario = process.env.DEPLOY_SCENARIO || '';
const ok = (result, status = 200) => new Response(JSON.stringify({ success: true, result }), {
  status, headers: { 'Content-Type': 'application/json' }
});
const error = (status, message) => new Response(JSON.stringify({
  success: false, errors: [{ code: 10000, message }]
}), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, options = {}) => {
  const request = { url: String(url), method: options.method || 'GET', body: options.body || null };
  appendFileSync(process.env.DEPLOY_API_CALLS, JSON.stringify(request) + '\\n');
  const pathname = new URL(url).pathname;
  if (pathname.endsWith('/pages/projects/fixture-app') && request.method === 'GET') {
    projectGets++;
    if (scenario === 'project-not-found' && projectGets === 1) return error(404, 'project missing');
    if (scenario === 'project-probe-forbidden' && projectGets === 1) return error(403, 'probe denied');
    if (scenario === 'patch-lookup-fails' && projectGets > 1) return error(404, 'project lookup failed');
    return ok({ name: 'fixture-app', deployment_configs: {
      production: { compatibility_date: '2025-04-03', compatibility_flags: ['nodejs_compat'], env_vars: { KEEP_PROD: { type: 'plain_text', value: 'p' } } },
      preview: { compatibility_date: '2025-04-03', env_vars: { KEEP_PREVIEW: { type: 'plain_text', value: 'v' } }, wrangler_config_hash: 'hash-preview' }
    } });
  }
  if (pathname.endsWith('/pages/projects/fixture-app') && request.method === 'PATCH') {
    if (scenario === 'patch-fails') return error(403, 'patch denied');
    writeFileSync(process.env.DEPLOY_PATCH, request.body || '{}');
    return ok({});
  }
  return error(404, 'unexpected endpoint');
};
`);
    return { dir, script, stub, preload, configPath: path.join(dir, 'wrangler.jsonc'), callsPath: path.join(dir, 'wrangler-calls.jsonl'), apiPath: path.join(dir, 'api-calls.jsonl'), patchPath: path.join(dir, 'patch.json') };
}

async function run(f, { scenario = '', env = {}, args = [], withBuild = false } = {}) {
    const clean = { ...process.env };
    delete clean.CLOUDFLARE_API_TOKEN;
    delete clean.CLOUDFLARE_ACCOUNT_ID;
    delete clean.COMPATIBILITY_DATE;
    delete clean.CF_REUSE_IDS;
    const childEnv = {
        ...clean,
        CF_REUSE_IDS: 'true',
        CLOUDFLARE_API_TOKEN: 'test-token',
        CLOUDFLARE_ACCOUNT_ID: 'test-account',
        WRANGLER_BIN: `${process.execPath} ${f.stub}`,
        DEPLOY_SCENARIO: scenario,
        DEPLOY_CONFIG: f.configPath,
        DEPLOY_WRANGLER_CALLS: f.callsPath,
        DEPLOY_API_CALLS: f.apiPath,
        DEPLOY_PATCH: f.patchPath,
        ...env
    };
    const flags = ['--import', f.preload, f.script, ...args];
    return exec(process.execPath, flags, { cwd: f.dir, encoding: 'utf8', env: childEnv }).then(result => ({
        code: 0, stdout: result.stdout, stderr: result.stderr
    }), error => ({ code: error.code, stdout: error.stdout || '', stderr: error.stderr || '' }));
}

function lines(file) {
    try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch { return []; }
}

test('deploy builds if requested, creates missing resources, and patches production plus preview safely', async t => {
    const f = fixture(t, { build: false });
    const result = await run(f, { withBuild: true, env: { SESSION_SECRET: '0123456789abcdef' } });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /npm run build/);
    assert.match(result.stdout, /KV 就绪/);
    assert.match(result.stdout, /D1 就绪/);
    assert.match(result.stdout, /已显式写入绑定.*SESSION_SECRET/);
    assert.ok(readFileSync(path.join(f.dir, 'public', '_worker.js'), 'utf8').includes('built') === false,
        'fixture build writes a small worker bundle');

    const configText = readFileSync(f.configPath, 'utf8');
    assert.match(configText, /\/\/ keep this JSONC comment/);
    const config = JSON.parse(configText.replace(/^\s*\/\/.*$/gm, ''));
    assert.equal(config.kv_namespaces[0].id, 'kv-created');
    assert.equal(config.d1_databases[0].database_id, 'd1-created');
    const patch = JSON.parse(readFileSync(f.patchPath, 'utf8')).deployment_configs;
    assert.deepEqual(patch.production.compatibility_flags, []);
    assert.equal(patch.production.compatibility_date, '2026-01-15');
    assert.deepEqual(patch.production.env_vars.KEEP_PROD, { type: 'plain_text', value: 'p' });
    assert.deepEqual(patch.production.env_vars.SESSION_SECRET, { type: 'secret_text', value: '0123456789abcdef' });
    assert.deepEqual(patch.preview.env_vars.KEEP_PREVIEW, { type: 'plain_text', value: 'v' });
    assert.equal(patch.preview.wrangler_config_hash, 'hash-preview');
    assert.deepEqual(lines(f.callsPath).map(call => call.args[0]), ['kv', 'kv', 'd1', 'd1', 'pages']);
});

test('deploy reuses resources returned in wrapped Wrangler JSON and updates existing IDs', async t => {
    const config = BASE_CONFIG.replace('"id"', '"id"');
    const withIds = config.replace('"binding": "CONFIG_KV"', '"binding": "CONFIG_KV", "id": "old-kv"')
        .replace('"database_name": "fixture-db"', '"database_name": "fixture-db", "database_id": "old-d1"');
    const f = fixture(t, { config: withIds });
    const result = await run(f, { scenario: 'reuse', args: ['--skip-build'] });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /复用已存在的 KV/);
    assert.match(result.stdout, /复用已存在的 D1/);
    const configAfter = JSON.parse(readFileSync(f.configPath, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    assert.equal(configAfter.kv_namespaces[0].id, 'kv-reused');
    assert.equal(configAfter.d1_databases[0].database_id, 'd1-reused');
    assert.equal(lines(f.callsPath).filter(call => call.args.at(-1) === 'create').length, 0);
});

test('deploy fallback handles list/create failures while preserving configured resource IDs', async t => {
    const withIds = BASE_CONFIG.replace('"binding": "CONFIG_KV"', '"binding": "CONFIG_KV", "id": "old-kv"')
        .replace('"database_name": "fixture-db"', '"database_name": "fixture-db", "database_id": "old-d1"');
    const f = fixture(t, { config: withIds });
    const result = await run(f, { scenario: 'create-fails-existing', args: ['--skip-build'], env: { CF_REUSE_IDS: 'false' } });
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout + result.stderr, /继续用配置里已有的 id/);
    const patched = JSON.parse(readFileSync(f.patchPath, 'utf8')).deployment_configs;
    assert.equal(patched.production.kv_namespaces.CONFIG_KV.namespace_id, 'old-kv');
    assert.equal(patched.production.d1_databases.DB.id, 'old-d1');

    const listFailed = fixture(t);
    const fallback = await run(listFailed, { scenario: 'kv-list-fails', args: ['--skip-build'] });
    assert.equal(fallback.code, 0, `${fallback.stdout}\n${fallback.stderr}`);
    assert.match(fallback.stdout + fallback.stderr, /wrangler 查询 KV 失败/);
    assert.ok(lines(listFailed.callsPath).some(call => call.args[2] === 'create'));
    assert.ok(lines(listFailed.callsPath).every(call => call.scenario === 'kv-list-fails'));
});

test('deploy creates a missing Pages project and tolerates an already-existing project response', async t => {
    const missing = fixture(t);
    const created = await run(missing, { scenario: 'project-not-found', args: ['--skip-build'], env: { CF_BRANCH: 'feature/test' } });
    assert.equal(created.code, 0, `${created.stdout}\n${created.stderr}`);
    const calls = lines(missing.callsPath);
    assert.ok(calls.some(call => call.args.includes('--production-branch') && call.args.includes('feature/test')));

    const existing = fixture(t);
    const tolerated = await run(existing, { scenario: 'project-probe-forbidden', args: ['--skip-build'], env: { CF_PROJECT_NAME: 'fixture-app' } });
    assert.equal(tolerated.code, 0, `${tolerated.stdout}\n${tolerated.stderr}`);
    assert.match(tolerated.stdout + tolerated.stderr, /查询项目失败/);
});

test('deploy reports missing inputs/build output and skips a failed binding fallback', async t => {
    const missing = fixture(t, { build: false });
    const token = await run(missing, { env: { CLOUDFLARE_API_TOKEN: '' }, args: ['--skip-build'] });
    assert.notEqual(token.code, 0);
    assert.match(token.stderr, /缺少 CLOUDFLARE_API_TOKEN/);
    const account = await run(missing, { env: { CLOUDFLARE_ACCOUNT_ID: '' }, args: ['--skip-build'] });
    assert.match(account.stderr, /缺少 CLOUDFLARE_ACCOUNT_ID/);
    const withWorker = fixture(t, { config: BASE_CONFIG.replace('  "compatibility_date": "2026-01-15",\n', '') });
    const compat = await run(withWorker, { args: ['--skip-build'] });
    assert.match(compat.stderr, /无法确定 compatibility_date/);
    const output = await run(missing, { args: ['--skip-build'] });
    assert.match(output.stderr, /缺少 public\/_worker\.js/);

    const skip = fixture(t);
    const noPatch = await run(skip, { scenario: 'patch-lookup-fails', args: ['--skip-build'] });
    assert.equal(noPatch.code, 0, `${noPatch.stdout}\n${noPatch.stderr}`);
    assert.match(noPatch.stdout + noPatch.stderr, /跳过绑定兜底写入/);
    assert.equal(readFileSync(skip.apiPath, 'utf8').includes('PATCH'), false);
});

test('deploy propagates Cloudflare authorization errors and does not invent resource IDs', async t => {
    const denied = fixture(t);
    const result = await run(denied, { scenario: 'patch-fails', args: ['--skip-build'] });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /部署失败: PATCH .*403/);
    assert.match(result.stderr, /CLOUDFLARE_API_TOKEN 具有/);

    const noKv = fixture(t);
    const noKvId = await run(noKv, { scenario: 'no-kv-id', args: ['--skip-build'] });
    assert.notEqual(noKvId.code, 0);
    assert.match(noKvId.stderr, /KV 创建后仍未拿到 namespace id/);

    const noD1 = fixture(t);
    const noD1Id = await run(noD1, { scenario: 'no-d1-id', args: ['--skip-build'] });
    assert.notEqual(noD1Id.code, 0);
    assert.match(noD1Id.stderr, /D1 创建后仍未拿到 database_id/);
});
