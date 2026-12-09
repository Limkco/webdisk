#!/usr/bin/env node
/**
 * 构建入口：生成资源指纹 → 打包 worker（注入版本号）→ 校验导出
 * 用 esbuild 的 JS API 而不是 shell，避免版本号里的引号在 sh 下被吃掉。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 1. 资源指纹 + _headers
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'asset-version.mjs')], { cwd: ROOT, stdio: 'inherit' });

// 2. 打包 worker，把指纹注入为编译期常量
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'public', '__asset-version.json'), 'utf8'));
const started = Date.now();
await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'worker.js')],
    outfile: path.join(ROOT, 'public', '_worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'esnext',
    external: ['__STATIC_CONTENT_MANIFEST'],
    define: { __ASSET_VERSION__: JSON.stringify(version) },
    logLevel: 'warning'
});
console.log(`⚡ _worker.js 打包完成（${Date.now() - started}ms，资源版本 ${version}）`);

// 3. 导出校验（Cloudflare 要求入口的每个命名导出都是 handler）
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-worker-exports.mjs')], { cwd: ROOT, stdio: 'inherit' });
