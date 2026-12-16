import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import worker from '../src/worker.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

// =================================================================================
// 静态资源指纹：HTML 引用稳定路径（/manager.js），一旦被长期缓存，发版后用户会拿到旧代码。
// 这里锁住 build 产物里的版本号注入，以及 Pages 的 _headers 缓存策略。
// =================================================================================

test('build 生成内容指纹、_headers 与产物清单，且版本号已注入 _worker.js', () => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'ignore' });

    const { version, files } = JSON.parse(readFileSync(path.join(PUBLIC, '__asset-version.json'), 'utf8'));
    assert.match(version, /^[0-9a-f]{12}$/, '指纹应为 12 位十六进制');
    assert.ok(Object.keys(files).length > 10, '应统计到前端资源');
    assert.ok(files['manager.js'], '业务脚本应在清单里');

    const bundle = readFileSync(path.join(PUBLIC, '_worker.js'), 'utf8');
    assert.ok(bundle.includes(`"${version}"`), '_worker.js 里应注入当前指纹');

    assert.ok(existsSync(path.join(PUBLIC, '_headers')), '应生成 Pages 的 _headers');
});

test('_headers 给带指纹的静态资源长缓存，HTML/API 不缓存并重验证分享页', () => {
    const headers = readFileSync(path.join(PUBLIC, '_headers'), 'utf8');
    assert.match(headers, /(^|\n)\/\n\s+Cache-Control: no-cache/, 'HTML 应 no-cache');
    assert.match(headers, /(^|\n)\/vendor\/\*\n\s+Cache-Control: public, max-age=31536000, immutable/);
    assert.match(headers, /(^|\n)\/api\/\*\n\s+Cache-Control: no-store/);
    assert.match(headers, /(^|\n)\/share\/\*\n\s+Cache-Control: no-cache/, '分享页壳应允许存储但每次重验证');
});

test('改动前端文件会改变指纹（保证发版后 URL 变化）', () => {
    const run = () => {
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'asset-version.mjs')], { cwd: ROOT, stdio: 'ignore' });
        return JSON.parse(readFileSync(path.join(PUBLIC, '__asset-version.json'), 'utf8')).version;
    };
    const before = run();
    const target = path.join(PUBLIC, 'ui.js');
    const original = readFileSync(target, 'utf8');
    try {
        execFileSync(process.execPath, ['-e',
            `require('fs').appendFileSync(${JSON.stringify(target)}, '\\n// fingerprint-probe\\n')`]);
        const after = run();
        assert.notEqual(after, before, '内容变化必须产生新指纹');
    } finally {
        execFileSync(process.execPath, ['-e',
            `require('fs').writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(original)})`]);
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'ignore' });
    }
});

test('带 ?v= 的静态资源请求返回长缓存头', async () => {
    // 直接访问静态资源路径，worker 不应要求 DB/KV 绑定（静态资源由 ASSETS 处理）
    const res = await worker.fetch(
        new Request('http://localhost/manager.js?v=abc123', { headers: { accept: '*/*' } }),
        { ASSETS: { fetch: async () => new Response('// js', { headers: { 'Content-Type': 'application/javascript' } }) } },
        { waitUntil() {}, passThroughOnException() {} }
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});
