import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeFixture(t, source = null) {
    const root = mkdtempSync(path.join(tmpdir(), 'worker-exports-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scripts = path.join(root, 'scripts');
    const publicDir = path.join(root, 'public');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(publicDir, { recursive: true });
    const script = path.join(scripts, 'check-worker-exports.mjs');
    copyFileSync(path.join(ROOT, 'scripts', 'check-worker-exports.mjs'), script);
    if (source !== null) writeFileSync(path.join(publicDir, '_worker.js'), source);
    return { root, script, target: path.join(publicDir, '_worker.js') };
}

async function run(script) {
    return exec(process.execPath, [script]).then(result => ({ stdout: result.stdout, stderr: result.stderr, code: 0 }), error => ({
        stdout: error.stdout || '', stderr: error.stderr || '', code: error.code
    }));
}

test('worker export guard rejects a missing bundle, illegal named exports, and a bundle with no exports', async t => {
    const missing = makeFixture(t);
    const missingResult = await run(missing.script);
    assert.notEqual(missingResult.code, 0);
    assert.match(missingResult.stderr, /找不到 public\/_worker\.js/);

    const illegal = makeFixture(t, `export { default, DEPLOY_VERSION, handler as named };\n`);
    const illegalResult = await run(illegal.script);
    assert.notEqual(illegalResult.code, 0);
    assert.match(illegalResult.stderr, /存在非法命名导出/);
    assert.match(illegalResult.stderr, /DEPLOY_VERSION/);
    assert.match(illegalResult.stderr, /handler -> named/);

    const empty = makeFixture(t, '// no worker export\nconst handler = {};\n');
    const emptyResult = await run(empty.script);
    assert.notEqual(emptyResult.code, 0);
    assert.match(emptyResult.stderr, /没有找到任何导出/);
});

test('worker export guard accepts default and worker_default aliases, including multiple export blocks', async t => {
    const fixture = makeFixture(t, `export { worker_default as default };\nexport { default };\n`);
    const result = await run(fixture.script);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /导出检查通过/);
});
