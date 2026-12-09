#!/usr/bin/env node
/**
 * 零配置部署到 Cloudflare Pages（一条命令）
 * ---------------------------------------------------------------------------
 * 解决的问题：Cloudflare 控制台的「拖拽上传」只能上传文件，无法顺带设置
 * D1 / KV 绑定和 `nodejs_compat` 兼容性标志，所以纯拖拽部署后应用会直接报
 * “缺少 D1 数据库绑定 (DB)”。这个脚本把这几步自动化：
 *
 *   1. 创建（或复用）KV 命名空间与 D1 数据库
 *   2. 首次部署 Pages 项目（上传 public/，其中含 _worker.js）
 *   3. 通过 Pages API 把绑定写进项目部署配置（不需要兼容性标志）
 *   4. 可选：写入 SESSION_SECRET（不写也能跑，worker 会自动生成并存在 KV 里）
 *
 * 注：代码已不依赖 node: 内建模块，因此不再写 nodejs_compat；
 * 从旧版本升级时会顺带把项目上残留的该标志清掉。
 *
 * 用法：
 *   export CLOUDFLARE_API_TOKEN=...      # 需要 Pages:Edit、Workers KV:Edit、D1:Edit
 *   export CLOUDFLARE_ACCOUNT_ID=...
 *   node scripts/deploy-pages.mjs [--project webdisk] [--branch main] [--skip-build]
 *
 * 也可以只跑一遍 npm run deploy:pages。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';
const OUT_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = path.join(ROOT, 'wrangler.jsonc');

const args = process.argv.slice(2);
const flag = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const PROJECT = flag('project', readProjectName() || 'webdisk');
const BRANCH = flag('branch', 'main');

function readProjectName() {
    try {
        const raw = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
        return JSON.parse(raw).name;
    } catch {
        return null;
    }
}

function die(message, hint) {
    console.error(`\n❌ ${message}`);
    if (hint) console.error(`   ${hint}`);
    process.exit(1);
}

if (!TOKEN) die('缺少 CLOUDFLARE_API_TOKEN', '在 https://dash.cloudflare.com/profile/api-tokens 创建令牌，权限：Pages:Edit、Workers KV Storage:Edit、D1:Edit');
if (!ACCOUNT) die('缺少 CLOUDFLARE_ACCOUNT_ID', '账号 ID 在控制台右侧栏 / Workers & Pages 概览页可见');

async function api(method, endpoint, body) {
    const res = await fetch(`${API}${endpoint}`, {
        method,
        headers: {
            Authorization: `Bearer ${TOKEN}`,
            'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok || data.success === false) {
        const detail = data?.errors?.map(e => `${e.code}: ${e.message}`).join('; ') || text.slice(0, 300);
        const err = new Error(`${method} ${endpoint} -> ${res.status} ${detail}`);
        err.status = res.status;
        throw err;
    }
    return data.result;
}

const real = (r) => (r && r.result !== undefined ? r.result : r);

function sh(cmd, cmdArgs) {
    console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
    execFileSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', env: process.env });
}

// ---------------------------------------------------------------- 1. 资源
async function ensureKV(binding) {
    const list = real(await api('GET', `/accounts/${ACCOUNT}/storage/kv/namespaces?per_page=100`)) || [];
    const existing = list.find(ns => ns.title === binding);
    if (existing) {
        console.log(`✓ KV 已存在: ${binding} (${existing.id})`);
        return existing.id;
    }
    const created = real(await api('POST', `/accounts/${ACCOUNT}/storage/kv/namespaces`, { title: binding }));
    console.log(`✓ KV 已创建: ${binding} (${created.id})`);
    return created.id;
}

async function ensureD1(name) {
    const list = real(await api('GET', `/accounts/${ACCOUNT}/d1/database?per_page=100`)) || [];
    const existing = list.find(db => db.name === name);
    if (existing) {
        console.log(`✓ D1 已存在: ${name} (${existing.uuid})`);
        return existing.uuid;
    }
    const created = real(await api('POST', `/accounts/${ACCOUNT}/d1/database`, { name }));
    console.log(`✓ D1 已创建: ${name} (${created.uuid})`);
    return created.uuid;
}

// ---------------------------------------------------------------- 2. 部署
async function ensureProject() {
    try {
        const project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`);
        console.log(`✓ Pages 项目已存在: ${PROJECT}`);
        return project;
    } catch (e) {
        if (e.status !== 404) throw e;
        const project = await api('POST', `/accounts/${ACCOUNT}/pages/projects`, {
            name: PROJECT,
            production_branch: BRANCH
        });
        console.log(`✓ Pages 项目已创建: ${PROJECT}`);
        return project;
    }
}

function deploy(branch) {
    sh('npx', [
        '--yes', 'wrangler@4', 'pages', 'deploy', OUT_DIR,
        '--project-name', PROJECT,
        '--branch', branch,
        '--commit-dirty=true'
    ]);
}

// ---------------------------------------------------------------- 3. 绑定
const BINDINGS = {};

function deploymentConfig() {
    const config = {
        compatibility_date: readCompatibilityDate(),
        // 纯 Web Crypto 实现后不再需要 nodejs_compat；显式置空可清理老项目上的残留标志
        compatibility_flags: [],
        kv_namespaces: { CONFIG_KV: { namespace_id: BINDINGS.kv } },
        d1_databases: { DB: { id: BINDINGS.d1 } }
    };
    if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
        config.env_vars = { SESSION_SECRET: { type: 'secret_text', value: process.env.SESSION_SECRET } };
    }
    return config;
}

function readCompatibilityDate() {
    const date = process.env.COMPATIBILITY_DATE
        || (() => {
            try {
                const raw = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
                return JSON.parse(raw).compatibility_date;
            } catch { return null; }
        })();
    if (!date) die('无法确定 compatibility_date', '在 wrangler.jsonc 里设置，或导出 COMPATIBILITY_DATE=YYYY-MM-DD');
    return date;
}

async function writeBindings() {
    const config = deploymentConfig();
    const project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`);
    const patch = {};
    for (const envName of ['production', 'preview']) {
        patch[envName] = {
            ...(project.deployment_configs?.[envName] || {}),
            ...config,
            // 把其它已有 env_vars 一并带上，PATCH 是整体覆盖语义
            env_vars: {
                ...(project.deployment_configs?.[envName]?.env_vars || {}),
                ...(config.env_vars || {})
            }
        };
    }
    await api('PATCH', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`, { deployment_configs: patch });
    console.log('✓ 已写入绑定: CONFIG_KV、DB' + (config.env_vars ? '、SESSION_SECRET' : '')
        + '（已移除 nodejs_compat，代码不再需要它）');
}

// 把实际 ID 写回仓库配置，后续手工 wrangler pages deploy 也能带上
function writeBackConfig() {
    if (!existsSync(CONFIG_PATH)) return;
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    const updated = raw
        .replace(/("binding":\s*"CONFIG_KV"[^}]*?"id":\s*")[^"]*(")/s, `$1${BINDINGS.kv}$2`)
        .replace(/("binding":\s*"DB"[^}]*?"database_id":\s*")[^"]*(")/s, `$1${BINDINGS.d1}$2`);
    if (updated !== raw) {
        writeFileSync(CONFIG_PATH, updated);
        console.log('✓ 已把资源 ID 写回 wrangler.jsonc（可提交，下次无需再查）');
    }
}

// ---------------------------------------------------------------- main
(async () => {
    console.log(`\n🚀 部署 ${PROJECT} 到 Cloudflare Pages\n`);

    if (!has('skip-build')) {
        sh('npm', ['run', 'build']);
    } else if (!existsSync(path.join(OUT_DIR, '_worker.js'))) {
        die('缺少 public/_worker.js', '先运行 npm run build，或去掉 --skip-build');
    }

    await ensureProject();
    BINDINGS.kv = await ensureKV('CONFIG_KV');
    BINDINGS.d1 = await ensureD1('netfile-db');

    deploy(BRANCH);
    await writeBindings();
    writeBackConfig();

    console.log(`\n✅ 完成。打开 https://${PROJECT}.pages.dev/setup 即可创建管理员（无需任何手动配置）。`);
    console.log('   提示：不设置 SESSION_SECRET 也能运行，worker 会自动生成密钥并存入 CONFIG_KV。\n');
})().catch((e) => {
    console.error(`\n❌ 部署失败: ${e.message}`);
    if (e.status === 401 || e.status === 403) {
        console.error('   请确认 CLOUDFLARE_API_TOKEN 具有 Pages:Edit、Workers KV Storage:Edit、D1:Edit 权限。');
    }
    process.exit(1);
});
