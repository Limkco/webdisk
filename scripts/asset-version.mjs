#!/usr/bin/env node
/**
 * 生成静态资源内容指纹，作为 ?v= 版本号注入 worker 与 _headers
 * ---------------------------------------------------------------------------
 * 解决的问题：HTML 引用的是 /manager.js 这类稳定路径，若 CDN/浏览器长期缓存，
 * 发布新版本后用户会一直拿到旧代码。用「内容哈希」当版本号后，每个版本 URL 都不同，
 * 静态资源就可以放心设一年 immutable 缓存。
 *
 * 产出：
 *   - ASSET_VERSION（写进构建产物，见下方的 esbuild --define）
 *   - public/_headers（缓存策略 + 安全头）
 *   - public/__asset-version.json（构建产物清单，便于排查 "线上到底是哪个版本"）
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

// 参与指纹的文件：前端脚本、样式、第三方库（HTML 与 _worker.js 不参与——
// HTML 每次部署都会重新拉取，_worker.js 是服务端逻辑不经过静态缓存）
const SKIP = new Set(['_worker.js', '_headers', '_redirects', '__asset-version.json']);
const EXTENSIONS = /\.(js|mjs|css|woff2?|ttf|svg|png|jpg|jpeg|gif|ico)$/i;

function walk(dir, base = '') {
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        const rel = base ? `${base}/${name}` : name;
        if (SKIP.has(rel)) continue;
        const st = statSync(full);
        if (st.isDirectory()) out.push(...walk(full, rel));
        else if (EXTENSIONS.test(name) && !name.endsWith('_bak')) out.push(rel);
    }
    return out;
}

const files = walk(PUBLIC).sort();
const hash = createHash('sha256');
const manifest = {};
for (const rel of files) {
    const content = readFileSync(path.join(PUBLIC, rel));
    const fileHash = createHash('sha256').update(content).digest('hex').slice(0, 12);
    manifest[rel] = fileHash;
    hash.update(rel).update(fileHash);
}
const version = hash.digest('hex').slice(0, 12);

// _headers：带指纹的资源可以长缓存；HTML 与 API 一律不缓存
const headers = `# 由 scripts/asset-version.mjs 生成，请勿手改（npm run build 会覆盖）
# 版本：${version}

# HTML 每次都要回源，避免发布后用户看到旧页面
/
  Cache-Control: no-cache

/*.html
  Cache-Control: no-cache

# 带内容指纹的静态资源（?v=<hash>），可以长期缓存
/vendor/*
  Cache-Control: public, max-age=31536000, immutable

/*.js
  Cache-Control: public, max-age=31536000, immutable

/*.css
  Cache-Control: public, max-age=31536000, immutable

# API 默认不缓存；worker 可针对安全的公开分享接口覆盖为私有重验证缓存
/api/*
  Cache-Control: no-store

# 分享页壳每次重验证；文件正文由 worker 通过私有 ETag 单独控制
/share/*
  Cache-Control: no-cache
`;

writeFileSync(path.join(PUBLIC, '_headers'), headers);
writeFileSync(path.join(PUBLIC, '__asset-version.json'), JSON.stringify({ version, files: manifest }, null, 2));
console.log(`✔ 资源指纹 ${version}（${files.length} 个文件）`);
