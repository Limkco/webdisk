#!/usr/bin/env node
/**
 * 零配置部署到 Cloudflare Pages（一条命令）
 * ---------------------------------------------------------------------------
 * 思路（和 6eye 一样）：仓库里不写死任何账号 ID，部署时自动创建资源并回写配置。
 *
 *   1. 构建（npm run build → public/_worker.js）
 *   2. 确保 Pages 项目存在
 *   3. 自动创建 / 复用 KV 命名空间与 D1 数据库，并把 ID 写回 wrangler.jsonc
 *   4. wrangler pages deploy：Cloudflare 读取 wrangler.jsonc 应用绑定
 *   5. 保险起见再通过 Pages API 显式写一次绑定（兼容"配置先于本次部署存在"的情况）
 *
 * 用法：
 *   export CLOUDFLARE_API_TOKEN=...      # Pages:Edit + Workers KV Storage:Edit + D1:Edit
 *   export CLOUDFLARE_ACCOUNT_ID=...
 *   npm run deploy:pages
 *
 * 可选环境变量：
 *   CF_PROJECT_NAME    Pages 项目名（默认取 wrangler.jsonc 的 name）
 *   CF_KV_NAME         KV 命名空间名（默认 CONFIG_KV）
 *   CF_D1_NAME         D1 数据库名（默认 netfile-db）
 *   SESSION_SECRET     不设也行，worker 会自动生成并持久化到 KV
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = path.join(ROOT, 'wrangler.jsonc');
const API = 'https://api.cloudflare.com/client/v4';

const args = process.argv.slice(2);
const has = (name) => args.includes(`--${name}`);

// 允许替换 wrangler 可执行文件（CI、pnpm、全局安装、或本地测试桩）
const WRANGLER = process.env.WRANGLER_BIN ? process.env.WRANGLER_BIN.split(' ') : ['npx', 'wrangler'];

const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;

function die(message, hint) {
    console.error(`\n❌ ${message}`);
    if (hint) console.error(`   ${hint}`);
    process.exit(1);
}

// ---------------------------------------------------------------- 配置读写
// wrangler 的配置文件是 JSONC（带注释），这里只做最小的「按行替换 ID」，
// 不引入 JSON5 依赖，也不会破坏注释。
function readConfigRaw() {
    return existsSync(CONFIG_PATH) ? readFileSync(CONFIG_PATH, 'utf8') : '';
}

function readConfig() {
    const raw = readConfigRaw().replace(/^\s*\/\/.*$/gm, '');
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

const config = readConfig();
const PROJECT = process.env.CF_PROJECT_NAME || config.name || 'webdisk';
const KV_NAME = process.env.CF_KV_NAME || 'CONFIG_KV';
const D1_NAME = process.env.CF_D1_NAME || config.d1_databases?.[0]?.database_name || 'netfile-db';
const KV_BINDING = config.kv_namespaces?.[0]?.binding || 'CONFIG_KV';
const D1_BINDING = config.d1_databases?.[0]?.binding || 'DB';
const COMPAT_DATE = process.env.COMPATIBILITY_DATE || config.compatibility_date;
const BRANCH = process.env.CF_BRANCH || 'main';

// ---------------------------------------------------------------- 工具函数
function sh(cmd, cmdArgs, opts = {}) {
    console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
    return execFileSync(cmd, cmdArgs, {
        cwd: ROOT,
        stdio: opts.capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
        encoding: 'utf8',
        env: process.env
    }) || '';
}

function runWrangler(wranglerArgs, capture = false) {
    return sh(WRANGLER[0], [...WRANGLER.slice(1), ...wranglerArgs], { capture });
}

function jsonFrom(text) {
    // wrangler 有时会在 JSON 前后夹杂日志行，抓第一个完整的 JSON 结构
    const start = text.search(/[[{]/);
    if (start < 0) return null;
    for (let end = text.length; end > start; end--) {
        try { return JSON.parse(text.slice(start, end)); } catch { /* 继续缩短 */ }
    }
    return null;
}

async function api(method, endpoint, body) {
    const res = await fetch(`${API}${endpoint}`, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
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

// ---------------------------------------------------------------- 资源创建
function writeBack(kind, id) {
    const raw = readConfigRaw();
    if (!raw) return;

    let updated = raw;
    if (kind === 'kv') {
        const kvPattern = new RegExp('("binding":\\s*"CONFIG_KV"[^}]*?"id":\\s*")[^"]*(")');
        updated = kvPattern.test(raw)
            ? raw.replace(kvPattern, `$1${id}$2`)
            : raw.replace(/"kv_namespaces":\s*\[[^\]]*\]/s,
                `"kv_namespaces": [\n    { "binding": "${KV_BINDING}", "id": "${id}" }\n  ]`);
    } else {
        const d1Pattern = new RegExp('("binding":\\s*"DB"[^}]*?"database_id":\\s*")[^"]*(")');
        updated = d1Pattern.test(raw)
            ? raw.replace(d1Pattern, `$1${id}$2`)
            : raw.replace(/"d1_databases":\s*\[[^\]]*\]/s,
                `"d1_databases": [\n    { "binding": "${D1_BINDING}", "database_name": "${D1_NAME}", "database_id": "${id}" }\n  ]`);
    }

    if (updated !== raw) {
        writeFileSync(CONFIG_PATH, updated);
        console.log(`✓ 已把 ${kind.toUpperCase()} ID 写回 wrangler.jsonc（可提交，下次直接复用）`);
    }
}

async function ensureKV() {
    const existingId = config.kv_namespaces?.[0]?.id;
    if (process.env.CF_REUSE_IDS !== 'false') {
        // 优先用 wrangler 自己查（会走账号上下文），再退回 REST
        try {
            const out = runWrangler(['kv', 'namespace', 'list'], true);
            const list = jsonFrom(out) || [];
            const found = list.find(ns => ns && ns.title === KV_NAME);
            if (found?.id) {
                console.log(`✓ 复用已存在的 KV: ${KV_NAME} (${found.id})`);
                writeBack('kv', found.id);
                return found.id;
            }
        } catch (e) {
            console.warn(`  (wrangler 查询 KV 失败，改用 API: ${e.message.split('\n')[0]})`);
        }
    }

    // 用 wrangler 创建：--update-config 会自己把 id 写回配置文件
    try {
        runWrangler(['kv', 'namespace', 'create', KV_NAME, '--binding', KV_BINDING, '--update-config']);
    } catch (e) {
        if (!existingId) throw e;
        console.warn('  (创建 KV 失败，继续用配置里已有的 id)');
    }

    const id = readConfig().kv_namespaces?.[0]?.id || existingId;
    if (!id) die('KV 创建后仍未拿到 namespace id', '请检查 CLOUDFLARE_API_TOKEN 是否有 Workers KV Storage:Edit 权限');
    console.log(`✓ KV 就绪: ${KV_NAME} (${id})`);
    return id;
}

async function ensureD1() {
    const existingId = config.d1_databases?.[0]?.database_id;
    if (process.env.CF_REUSE_IDS !== 'false') {
        try {
            const out = runWrangler(['d1', 'list', '--json'], true);
            const list = jsonFrom(out) || [];
            const found = list.find(db => db && db.name === D1_NAME);
            if (found && (found.uuid || found.id)) {
                const id = found.uuid || found.id;
                console.log(`✓ 复用已存在的 D1: ${D1_NAME} (${id})`);
                writeBack('d1', id);
                return id;
            }
        } catch (e) {
            console.warn(`  (wrangler 查询 D1 失败，改用 API: ${e.message.split('\n')[0]})`);
        }
    }

    try {
        runWrangler(['d1', 'create', D1_NAME, '--binding', D1_BINDING, '--update-config']);
    } catch (e) {
        if (!existingId) throw e;
        console.warn('  (创建 D1 失败，继续用配置里已有的 id)');
    }

    const id = readConfig().d1_databases?.[0]?.database_id || existingId;
    if (!id) die('D1 创建后仍未拿到 database_id', '请检查 CLOUDFLARE_API_TOKEN 是否有 D1:Edit 权限');
    console.log(`✓ D1 就绪: ${D1_NAME} (${id})`);
    return id;
}

// ---------------------------------------------------------------- Pages
async function ensureProject() {
    try {
        const project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`);
        console.log(`✓ Pages 项目已存在: ${PROJECT}`);
        return project;
    } catch (e) {
        if (e.status !== 404) {
            console.warn(`  (查询项目失败: ${e.message}，改为直接部署)`);
            return null;
        }
    }
    // 用 wrangler 创建，失败（例如已存在）则忽略
    try {
        runWrangler(['pages', 'project', 'create', PROJECT, '--production-branch', BRANCH]);
    } catch {
        console.warn('  (wrangler pages project create 未成功，继续尝试部署)');
    }
    console.log(`✓ Pages 项目就绪: ${PROJECT}`);
    return null;
}

function deploy() {
    runWrangler([
        'pages', 'deploy', OUT_DIR,
        '--project-name', PROJECT,
        '--branch', BRANCH,
        '--commit-dirty=true'
    ]);
}

// 保险：显式把绑定写进项目配置（配置晚于部署生效时的兜底）
async function patchBindings(kvId, d1Id) {
    let project;
    try {
        project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`);
    } catch (e) {
        console.warn(`  (跳过绑定兜底写入: ${e.message})`);
        return;
    }

    const deployment = {
        compatibility_date: COMPAT_DATE,
        // 纯 Web Crypto 实现，不需要 nodejs_compat；显式置空可清理老项目残留标志
        compatibility_flags: [],
        kv_namespaces: { [KV_BINDING]: { namespace_id: kvId } },
        d1_databases: { [D1_BINDING]: { id: d1Id } }
    };
    if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
        deployment.env_vars = { SESSION_SECRET: { type: 'secret_text', value: process.env.SESSION_SECRET } };
    }

    const patch = {};
    for (const envName of ['production', 'preview']) {
        const current = project.deployment_configs?.[envName] || {};
        patch[envName] = {
            ...current,
            ...deployment,
            env_vars: { ...(current.env_vars || {}), ...(deployment.env_vars || {}) },
            // wrangler 写 secret 时会带上这个哈希，保持原值避免配置漂移
            ...(current.wrangler_config_hash ? { wrangler_config_hash: current.wrangler_config_hash } : {})
        };
    }
    await api('PATCH', `/accounts/${ACCOUNT}/pages/projects/${PROJECT}`, { deployment_configs: patch });
    console.log(`✓ 已显式写入绑定: ${KV_BINDING}、${D1_BINDING}` + (deployment.env_vars ? '、SESSION_SECRET' : ''));
}

// ---------------------------------------------------------------- main
(async () => {
    if (!TOKEN) die('缺少 CLOUDFLARE_API_TOKEN', '权限需要：Pages:Edit、Workers KV Storage:Edit、D1:Edit');
    if (!ACCOUNT) die('缺少 CLOUDFLARE_ACCOUNT_ID', '在控制台 Workers & Pages 概览页右侧可见');
    if (!COMPAT_DATE) die('无法确定 compatibility_date', '在 wrangler.jsonc 里设置，或导出 COMPATIBILITY_DATE=YYYY-MM-DD');

    console.log(`\n🚀 部署 ${PROJECT} → Cloudflare Pages（自动创建并绑定 D1 / KV）\n`);

    if (!has('skip-build')) {
        sh('npm', ['run', 'build']);
    } else if (!existsSync(path.join(OUT_DIR, '_worker.js'))) {
        die('缺少 public/_worker.js', '先运行 npm run build，或去掉 --skip-build');
    }

    await ensureProject();
    const kvId = await ensureKV();
    const d1Id = await ensureD1();

    deploy();
    await patchBindings(kvId, d1Id);

    console.log(`\n✅ 完成。打开 https://${PROJECT}.pages.dev/ 即可初始化（不需要兼容性标志、不需要 SESSION_SECRET）。`);
    console.log('   若页面提示绑定缺失，等 1~2 分钟让配置生效，或到 Deployments 里重新部署一次最新产物。\n');
})().catch((e) => {
    console.error(`\n❌ 部署失败: ${e.message}`);
    if (e.status === 401 || e.status === 403) {
        console.error('   请确认 CLOUDFLARE_API_TOKEN 具有 Pages:Edit、Workers KV Storage:Edit、D1:Edit 权限。');
    }
    process.exit(1);
});
