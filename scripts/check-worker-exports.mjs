#!/usr/bin/env node
// 构建守卫：Cloudflare 要求 Pages/Worker 入口的每个命名导出都是 handler。
// 如果 public/_worker.js 里出现 `export { DEPLOY_VERSION, ... }` 这类常量导出，
// 部署后整个站点会在启动阶段失败（而不是某个接口报错），所以在这里直接拦下来。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'public', '_worker.js');

if (!fs.existsSync(target)) {
    console.error(`✖ 找不到 ${path.relative(root, target)}，请先执行 npm run build`);
    process.exit(1);
}

const code = fs.readFileSync(target, 'utf8');
const exportBlocks = [...code.matchAll(/^export\s*\{([^}]*)\}/gm)].map(m => m[1]);
const exported = exportBlocks
    .flatMap(block => block.split(','))
    .map(item => item.trim().replace(/\s+as\s+/g, ' -> '))
    .filter(Boolean);

const allowed = new Set(['default', 'worker_default -> default']);
const illegal = exported.filter(name => !allowed.has(name));

if (illegal.length > 0) {
    console.error('✖ _worker.js 存在非法命名导出，Cloudflare 将无法启动该 Worker：');
    for (const name of illegal) console.error(`   - ${name}`);
    console.error('  入口只允许导出 default（以及同名的 worker_default）。');
    process.exit(1);
}

if (exported.length === 0) {
    console.error('✖ _worker.js 没有找到任何导出，构建可能失败');
    process.exit(1);
}

console.log(`✔ _worker.js 导出检查通过（${exported.join(', ')}）`);
