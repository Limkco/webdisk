#!/usr/bin/env node
/**
 * 绑定 D1 / KV 到已有的 Pages 项目（不用 wrangler，不用 clone 仓库）
 * ---------------------------------------------------------------------------
 * 适用于已经用「网页拖拽」把文件传上去的情况：
 *
 *   export CLOUDFLARE_API_TOKEN=...     # 需要 Pages:Edit + Workers KV:Edit + D1:Edit
 *   node scripts/bind-pages.mjs         # 会自动从 CF_PAGES_URL / 项目列表推断项目名
 *
 *   # 或显式指定
 *   node scripts/bind-pages.mjs --project cfilemanger
 *
 * 它会做三件事：
 *   1. 找到（或创建）KV 命名空间 `CONFIG_KV` 与 D1 数据库 `netfile-db`
 *   2. 把两者写进项目的 production + preview 绑定配置
 *   3. 打印需要重新部署的提示（拖拽上传的项目不会自动重建，需要点一次 Redeploy）
 */
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4';

const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const args = process.argv.slice(2);
const flag = (name) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
};

const KV_NAME = process.env.CF_KV_NAME || 'CONFIG_KV';
const D1_NAME = process.env.CF_D1_NAME || 'netfile-db';
const KV_BINDING = 'CONFIG_KV';
const D1_BINDING = 'DB';

function readLocalName() {
    const p = path.join(ROOT, 'wrangler.jsonc');
    if (!existsSync(p)) return null;
    try {
        return JSON.parse(readFileSync(p, 'utf8').replace(/^\s*\/\/.*$/gm, '')).name || null;
    } catch {
        return null;
    }
}

function die(msg, hint) {
    console.error(`\n❌ ${msg}`);
    if (hint) console.error(`   ${hint}`);
    process.exit(1);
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

// 项目名推断：--project > CF_PROJECT_NAME > *.pages.dev 主机名 > wrangler.jsonc 的 name
function detectProjectName() {
    const explicit = flag('project') || process.env.CF_PROJECT_NAME;
    if (explicit) return { name: explicit, from: '参数/环境变量' };

    const url = process.env.CF_PAGES_URL || process.env.PAGES_URL;
    if (url) {
        const host = url.replace(/^https?:\/\//, '').split('/')[0];
        const m = /^([^.]+)\.pages\.dev$/.exec(host);
        if (m) return { name: m[1], from: `CF_PAGES_URL (${host})` };
    }

    const local = readLocalName();
    if (local) return { name: local, from: 'wrangler.jsonc 的 name' };
    return null;
}

async function listProjects() {
    const projects = await api('GET', `/accounts/${ACCOUNT}/pages/projects`);
    return Array.isArray(projects) ? projects : (projects?.result || []);
}

async function ensureKV() {
    const list = await api('GET', `/accounts/${ACCOUNT}/storage/kv/namespaces?per_page=100`);
    const existing = (Array.isArray(list) ? list : []).find(ns => ns.title === KV_NAME);
    if (existing) {
        console.log(`✓ KV 已存在：${KV_NAME} (${existing.id})`);
        return existing.id;
    }
    const created = await api('POST', `/accounts/${ACCOUNT}/storage/kv/namespaces`, { title: KV_NAME });
    console.log(`✓ KV 已创建：${KV_NAME} (${created.id})`);
    return created.id;
}

async function ensureD1() {
    const list = await api('GET', `/accounts/${ACCOUNT}/d1/database?per_page=100`);
    const existing = (Array.isArray(list) ? list : []).find(db => db.name === D1_NAME);
    if (existing) {
        console.log(`✓ D1 已存在：${D1_NAME} (${existing.uuid})`);
        return existing.uuid;
    }
    const created = await api('POST', `/accounts/${ACCOUNT}/d1/database`, { name: D1_NAME });
    console.log(`✓ D1 已创建：${D1_NAME} (${created.uuid})`);
    return created.uuid;
}

(async () => {
    if (!TOKEN) die('缺少 CLOUDFLARE_API_TOKEN', '权限：Pages:Edit、Workers KV Storage:Edit、D1:Edit');
    if (!ACCOUNT) die('缺少 CLOUDFLARE_ACCOUNT_ID', '在 Workers & Pages 概览页右侧可见');

    let detected = detectProjectName();
    if (!detected) {
        // 只有一个项目时直接用；多个则让用户选
        const projects = await listProjects();
        if (projects.length === 1) {
            detected = { name: projects[0].name, from: '账号下唯一的 Pages 项目' };
        } else if (projects.length > 1) {
            console.log('\n账号下有多个 Pages 项目，请用 --project 指定其一：');
            for (const p of projects) console.log(`  - ${p.name}  (${p.domains?.[0] || p.subdomain || ''})`);
            die('无法确定要给哪个项目绑定');
        } else {
            die('账号下还没有 Pages 项目', '先用网页拖拽上传创建项目，或运行 npm run deploy:pages');
        }
    }

    const projectName = detected.name;
    console.log(`\n🔧 给 Pages 项目「${projectName}」绑定 D1 / KV（来源：${detected.from}）\n`);

    const project = await api('GET', `/accounts/${ACCOUNT}/pages/projects/${projectName}`);
    const kvId = await ensureKV();
    const d1Id = await ensureD1();

    const config = {
        kv_namespaces: { [KV_BINDING]: { namespace_id: kvId } },
        d1_databases: { [D1_BINDING]: { id: d1Id } },
        // 纯 Web Crypto 实现，不需要兼容性标志；顺手清掉老项目残留
        compatibility_flags: []
    };
    if (project.deployment_configs?.production?.compatibility_date) {
        config.compatibility_date = project.deployment_configs.production.compatibility_date;
    }
    if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
        config.env_vars = { SESSION_SECRET: { type: 'secret_text', value: process.env.SESSION_SECRET } };
    }

    const patch = {};
    for (const env of ['production', 'preview']) {
        const current = project.deployment_configs?.[env] || {};
        patch[env] = {
            ...current,
            ...config,
            env_vars: { ...(current.env_vars || {}), ...(config.env_vars || {}) },
            ...(current.wrangler_config_hash ? { wrangler_config_hash: current.wrangler_config_hash } : {})
        };
    }
    await api('PATCH', `/accounts/${ACCOUNT}/pages/projects/${projectName}`, { deployment_configs: patch });

    console.log(`✓ 已写入绑定：${KV_BINDING}、${D1_BINDING}（production + preview）`);
    console.log(`\n👉 最后一步：打开项目 → Deployments → 对最新部署点 Redeploy。`);
    console.log(`   之后访问 https://${projectName}.pages.dev/ 会自动引导初始化。\n`);
})().catch((e) => {
    console.error(`\n❌ 失败：${e.message}`);
    if (e.status === 401 || e.status === 403) {
        console.error('   请确认 CLOUDFLARE_API_TOKEN 具有 Pages:Edit、Workers KV Storage:Edit、D1:Edit 权限。');
    }
    process.exit(1);
});
