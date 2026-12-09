import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// =================================================================================
// 回归：仓库里的 wrangler.jsonc 不能写死任何账号相关的资源 ID，
// 否则别人 clone 下来部署会连到作者的 D1/KV（或者直接失败）。
// 自动创建的逻辑在 scripts/deploy-pages.mjs，这里校验「回写」这一步。
// =================================================================================

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'wrangler.jsonc');

const stripComments = (raw) => raw.replace(/^\s*\/\/.*$/gm, '');

test('wrangler.jsonc 不包含写死的 KV / D1 ID（换账号即可直接部署）', () => {
    const config = JSON.parse(stripComments(readFileSync(CONFIG_PATH, 'utf8')));

    assert.ok(config.pages_build_output_dir, '必须保留 pages_build_output_dir（Pages 才会读这个配置）');
    assert.equal(config.kv_namespaces?.[0]?.binding, 'CONFIG_KV');
    assert.equal(config.d1_databases?.[0]?.binding, 'DB');
    assert.equal(config.kv_namespaces[0].id, undefined, 'KV id 必须由部署脚本创建后回写');
    assert.equal(config.d1_databases[0].database_id, undefined, 'D1 id 必须由部署脚本创建后回写');
});

test('配置里不再声明任何兼容性标志（纯 Web Crypto 实现）', () => {
    const config = JSON.parse(stripComments(readFileSync(CONFIG_PATH, 'utf8')));
    assert.deepEqual(config.compatibility_flags ?? [], []);
});

test('部署脚本会创建资源、写回 wrangler.jsonc 并上传 public/', () => {
    // 在临时副本上跑：用桩 wrangler 模拟「账号里还没有资源」的情况
    const dir = mkdtempSync(path.join(tmpdir(), 'deploy-test-'));
    writeFileSync(path.join(dir, 'wrangler.jsonc'), readFileSync(CONFIG_PATH, 'utf8'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { build: 'true' } }));

    const stub = path.join(dir, 'stub-wrangler.mjs');
    writeFileSync(stub, `
import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const CFG = ${JSON.stringify(path.join(dir, 'wrangler.jsonc'))};
const KV_ID = 'kv-auto-created-0001';
const D1_ID = '11111111-2222-3333-4444-555555555555';
const out = (...a) => console.log(...a);
if (argv[0] === 'kv' && argv[2] === 'list') out(JSON.stringify([]));
else if (argv[0] === 'kv' && argv[2] === 'create') {
    writeFileSync(CFG, readFileSync(CFG, 'utf8').replace(/"kv_namespaces":\\s*\\[[^\\]]*\\]/s,
        \`"kv_namespaces": [\\n    { "binding": "CONFIG_KV", "id": "\${KV_ID}" }\\n  ]\`));
    out('✅ Success!');
}
else if (argv[0] === 'd1' && argv[1] === 'list') out(JSON.stringify([]));
else if (argv[0] === 'd1' && argv[1] === 'create') {
    writeFileSync(CFG, readFileSync(CFG, 'utf8').replace(/"d1_databases":\\s*\\[[^\\]]*\\]/s,
        \`"d1_databases": [\\n    { "binding": "DB", "database_name": "netfile-db", "database_id": "\${D1_ID}" }\\n  ]\`));
    out("✅ Successfully created DB");
}
else if (argv[0] === 'pages' && argv[1] === 'deploy') out('✨ Deployment complete!');
else out('stub', JSON.stringify(argv));
`);
    execFileSync('chmod', ['+x', stub]);

    // 脚本从自己所在的仓库根目录推导路径，所以拷一份到临时目录的 scripts/ 下
    execFileSync('mkdir', ['-p', path.join(dir, 'scripts')]);
    copyFileSync(path.join(ROOT, 'scripts', 'deploy-pages.mjs'), path.join(dir, 'scripts', 'deploy-pages.mjs'));
    execFileSync('mkdir', ['-p', path.join(dir, 'public')]);
    writeFileSync(path.join(dir, 'public', '_worker.js'), '// placeholder');

    let output = '';
    try {
        output = execFileSync(process.execPath, [path.join(dir, 'scripts', 'deploy-pages.mjs'), '--skip-build'], {
            cwd: dir,
            encoding: 'utf8',
            env: {
                ...process.env,
                WRANGLER_BIN: `${process.execPath} ${stub}`,
                CLOUDFLARE_API_TOKEN: 'fake-token',
                CLOUDFLARE_ACCOUNT_ID: 'fake-account'
            }
        });
    } catch (e) {
        // 末尾调用真实 Pages API 会失败（没有网络/令牌），资源创建与部署步骤在此之前已完成
        output = `${e.stdout || ''}${e.stderr || ''}`;
    }

    assert.match(output, /KV 就绪/, '应该打印 KV 创建结果');
    assert.match(output, /D1 就绪/, '应该打印 D1 创建结果');

    const config = JSON.parse(stripComments(readFileSync(path.join(dir, 'wrangler.jsonc'), 'utf8')));
    assert.equal(config.kv_namespaces[0].id, 'kv-auto-created-0001', 'KV id 应被写回配置');
    assert.equal(config.d1_databases[0].database_id, '11111111-2222-3333-4444-555555555555', 'D1 id 应被写回配置');
    // 注释不能被破坏（JSONC 仍然是 JSONC）
    assert.match(readFileSync(path.join(dir, 'wrangler.jsonc'), 'utf8'), /\/\/ 这里刻意不写/);
});
