import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// =================================================================================
// scripts/bind-pages.mjs：给"网页拖拽上传"创建出来的 Pages 项目补绑定。
// 用一个本地 HTTP 桩模拟 Cloudflare API，验证：
//   - 项目名能从 CF_PAGES_URL / --project 推断
//   - KV、D1 不存在时会被创建
//   - PATCH 请求体同时写 production 与 preview，且带 wrangler_config_hash 兼容
// =================================================================================

function startStub(projectName) {
    const captured = { patch: null, created: [] };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const send = (obj) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, result: obj }));
            };
            const url = req.url;
            if (url === '/accounts/A/pages/projects' && req.method === 'GET') {
                return send([]); // 不靠列表推断
            }
            if (url === `/accounts/A/pages/projects/${projectName}` && req.method === 'GET') {
                return send({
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
            if (url.startsWith('/accounts/A/storage/kv/namespaces') && req.method === 'GET') return send([]);
            if (url.startsWith('/accounts/A/storage/kv/namespaces') && req.method === 'POST') {
                captured.created.push('kv');
                return send({ id: 'kv-new', title: 'CONFIG_KV' });
            }
            if (url.startsWith('/accounts/A/d1/database') && req.method === 'GET') return send([]);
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
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, CF_API_BASE: base, CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'A', ...env }
}).catch(e => ({ stdout: e.stdout || '', stderr: e.stderr || '' }));

test('从 CF_PAGES_URL 推断项目名并创建 KV/D1', async (t) => {
    const { server, captured, base } = await startStub('dragged-project');
    t.after(() => server.close());

    const { stdout } = await run(base, { CF_PAGES_URL: 'https://dragged-project.pages.dev' });
    assert.match(stdout, /项目「dragged-project」/, '应从 CF_PAGES_URL 解析出项目名');
    assert.deepEqual(captured.created.sort(), ['d1', 'kv'], 'KV 与 D1 都应被创建');

    const { production, preview } = captured.patch.deployment_configs;
    for (const env of [production, preview]) {
        assert.equal(env.kv_namespaces.CONFIG_KV.namespace_id, 'kv-new');
        assert.equal(env.d1_databases.DB.id, 'd1-new');
        assert.deepEqual(env.compatibility_flags, [], '应清掉残留的 nodejs_compat');
    }
    assert.equal(production.compatibility_date, '2024-05-01', '应保留原有兼容日期');
    assert.deepEqual(production.env_vars.EXISTING, { type: 'plain_text', value: '1' }, '不能覆盖已有环境变量');
    assert.equal(preview.wrangler_config_hash, 'abc123', '应保留 wrangler_config_hash 避免配置漂移');
});

test('--project 优先级最高，可覆盖 CF_PAGES_URL', async (t) => {
    const { server, base } = await startStub('explicit-project');
    t.after(() => server.close());

    const { stdout } = await run(base, { CF_PAGES_URL: 'https://other.pages.dev' }, ['--project', 'explicit-project']);
    assert.match(stdout, /项目「explicit-project」/);
    assert.match(stdout, /来源：参数/);
});

test('缺少令牌时直接给出可读错误，不发起请求', async () => {
    const { stderr } = await exec(process.execPath, [path.join(ROOT, 'scripts', 'bind-pages.mjs')], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '' }
    }).then(() => ({ stderr: '' }), e => ({ stderr: e.stderr || '' }));
    assert.match(stderr, /CLOUDFLARE_API_TOKEN/);
});
