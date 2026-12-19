import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const installerPath = fileURLToPath(new URL('../scripts/install-paas.sh', import.meta.url));

async function makeExecutable(path, content) {
    await writeFile(path, content);
    await chmod(path, 0o755);
}

test('rootless PaaS installer creates a start command that honors the platform port and persistent data directory', async t => {
    const syntax = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);
    const installerSource = await readFile(installerPath, 'utf8');
    assert.match(installerSource, /\$NODE_PREFIX\/bin\/node/);
    assert.match(installerSource, /\$NODE_PREFIX\/lib\/node_modules\/npm/);
    assert.doesNotMatch(installerSource, /\$NODE_PREFIX\/include/,
        'the fallback must not unpack large SDK headers and other unneeded Node files');

    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-installer-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    // Use a tiny fixture so the test exercises installation without network access,
    // while fake Node/npm binaries stand in for a PaaS-provided runtime.
    const sourceDirectory = join(temporaryDirectory, 'source');
    const installDirectory = join(temporaryDirectory, 'home', 'webdisk');
    const homeDirectory = join(temporaryDirectory, 'home');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    const inheritedTempDirectory = join(temporaryDirectory, 'platform-temp');
    const staleWorkspace = join('/tmp', `webdisk-paas.stale-${process.pid}-${Date.now()}`);
    const staleLegacyTemp = join(inheritedTempDirectory, 'tmp.webdisk-install-stale');
    const staleNodeStage = join(homeDirectory, '.local', 'opt', 'webdisk-node', '.webdisk-node-install.stale');
    const staleNpmCache = join(homeDirectory, '.npm', '_cacache');
    const fixtureInstaller = join(sourceDirectory, 'scripts', 'install-paas.sh');
    await mkdir(join(sourceDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(sourceDirectory, 'public'), { recursive: true });
    await mkdir(join(sourceDirectory, 'scripts'), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(inheritedTempDirectory, { recursive: true });
    await mkdir(join(staleWorkspace, 'npm-cache'), { recursive: true });
    await mkdir(join(staleLegacyTemp, 'npm-cache-retry'), { recursive: true });
    await mkdir(staleNodeStage, { recursive: true });
    await mkdir(staleNpmCache, { recursive: true });
    await writeFile(join(staleWorkspace, 'marker'), 'old workspace\n');
    await writeFile(join(staleLegacyTemp, 'marker'), 'old legacy cache\n');
    await writeFile(join(staleNodeStage, 'marker'), 'old Node staging directory\n');
    await writeFile(join(staleNpmCache, 'marker'), 'old npm cache\n');
    t.after(() => rm(staleWorkspace, { recursive: true, force: true }));
    await writeFile(join(sourceDirectory, 'package.json'), '{"name":"webdisk-test-fixture"}\n');
    await writeFile(join(sourceDirectory, 'src', 'node', 'server.js'), '// fixture\n');
    await writeFile(join(sourceDirectory, 'public', 'index.html'), '<h1>fixture</h1>\n');
    await writeFile(fixtureInstaller, await readFile(installerPath, 'utf8'));

    await makeExecutable(join(fakeBin, 'id'), '#!/bin/sh\nprintf "1000\\n"\n');
    await makeExecutable(join(fakeBin, 'uname'), '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n"\n');
    await makeExecutable(join(fakeBin, 'node'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == -e ]]; then exit 0; fi',
        'if [[ "${1:-}" == -p ]]; then printf "22.13.0\\n"; exit 0; fi',
        "printf 'HOST=%s\\nPORT=%s\\nNODE_DATA_DIR=%s\\nNODE_DB_PATH=%s\\nNODE_STORAGE_ROOT=%s\\nNODE_ASSETS_DIR=%s\\n' \"${HOST-}\" \"${PORT-}\" \"${NODE_DATA_DIR-}\" \"${NODE_DB_PATH-}\" \"${NODE_STORAGE_ROOT-}\" \"${NODE_ASSETS_DIR-}\" > \"$HOME/runner-env\""
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'npm'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "--version" ]]; then printf "10.9.0\\n"; exit 0; fi',
        'if [[ "${FAKE_NPM_FAIL_ONCE:-}" == 1 && ! -f "$HOME/npm-failed-once" ]]; then',
        '    : > "$HOME/npm-failed-once"',
        '    printf "npm error code EEXIST\\n" >&2',
        '    exit 1',
        'fi',
        'printf "%s\\n" "$@" > "$HOME/npm-args"'
    ].join('\n') + '\n');

    const baseEnv = { ...process.env };
    for (const name of ['HOST', 'PORT', 'NODE_DB_PATH', 'NODE_STORAGE_ROOT', 'NODE_ASSETS_DIR']) delete baseEnv[name];
    const installEnv = {
        ...baseEnv,
        HOME: homeDirectory,
        PATH: `${fakeBin}:${process.env.PATH}`,
        TMPDIR: inheritedTempDirectory,
        INSTALL_DIR: installDirectory,
        NODE_DATA_DIR: join(homeDirectory, 'persistent-data'),
        FAKE_NPM_FAIL_ONCE: '1'
    };

    const installation = spawnSync('bash', [fixtureInstaller], { encoding: 'utf8', env: installEnv });
    assert.equal(installation.status, 0, installation.stderr || installation.stdout);
    await assert.rejects(readFile(join(staleWorkspace, 'marker')));
    await assert.rejects(readFile(join(staleLegacyTemp, 'marker')));
    await assert.rejects(readFile(join(staleNodeStage, 'marker')));
    await assert.rejects(readFile(join(staleNpmCache, 'marker')));
    assert.match(installation.stdout, /安装遇到临时错误，正在清理临时缓存并重试一次/);
    assert.match(installation.stdout, /安装完成/);

    const runnerPath = join(installDirectory, 'start-webdisk.sh');
    const runner = await readFile(runnerPath, 'utf8');
    assert.ok(runner.includes('export HOST="${HOST:-0.0.0.0}"'), runner);
    assert.ok(runner.includes('export PORT="${PORT:-8100}"'), runner);
    assert.ok(runner.includes('export NODE_DATA_DIR="${NODE_DATA_DIR:-' + join(homeDirectory, 'persistent-data') + '}"'), runner);
    assert.ok(runner.includes('export NODE_DB_PATH="${NODE_DB_PATH:-$NODE_DATA_DIR/webdisk.sqlite}"'), runner);
    assert.ok(runner.includes('export NODE_STORAGE_ROOT="${NODE_STORAGE_ROOT:-$NODE_DATA_DIR/storage}"'), runner);
    const npmArgs = (await readFile(join(homeDirectory, 'npm-args'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(npmArgs.includes('--omit=dev'), npmArgs.join('\n'));
    const npmCacheOption = npmArgs.indexOf('--cache');
    assert.notEqual(npmCacheOption, -1, npmArgs.join('\n'));
    assert.match(npmArgs[npmCacheOption + 1], /^\/tmp\/webdisk-paas\.[^/]+\/npm-cache-retry$/);
    assert.ok(npmArgs.includes('--maxsockets=1'), npmArgs.join('\n'));
    assert.doesNotMatch(npmArgs[npmCacheOption + 1], /\/\.npm\//);

    const runtimeEnv = { ...installEnv, PORT: '24567', NODE_DATA_DIR: '/mnt/persistent/webdisk' };
    const runtime = spawnSync('bash', [runnerPath], { encoding: 'utf8', env: runtimeEnv });
    assert.equal(runtime.status, 0, runtime.stderr || runtime.stdout);
    const capturedEnvironment = await readFile(join(homeDirectory, 'runner-env'), 'utf8');
    const capturedLines = capturedEnvironment.split(/\r?\n/);
    assert.ok(capturedLines.includes('HOST=0.0.0.0'), capturedEnvironment);
    assert.ok(capturedLines.includes('PORT=24567'), capturedEnvironment);
    assert.ok(capturedLines.includes('NODE_DATA_DIR=/mnt/persistent/webdisk'), capturedEnvironment);
    assert.ok(capturedLines.includes('NODE_DB_PATH=/mnt/persistent/webdisk/webdisk.sqlite'), capturedEnvironment);
    assert.ok(capturedLines.includes('NODE_STORAGE_ROOT=/mnt/persistent/webdisk/storage'), capturedEnvironment);
    assert.ok(capturedLines.includes(`NODE_ASSETS_DIR=${join(installDirectory, 'public')}`), capturedEnvironment);
});

test('rootless PaaS installer updates existing source from main and preserves data and custom files', async t => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-reuse-source-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    const homeDirectory = join(temporaryDirectory, 'home');
    const installDirectory = join(homeDirectory, 'webdisk');
    const dataDirectory = join(homeDirectory, 'persistent-data');
    const assetsDirectory = join(homeDirectory, 'persistent-assets');
    const databasePath = join(dataDirectory, 'custom.sqlite');
    const installerDirectory = join(temporaryDirectory, 'remote-installer');
    const updateSource = join(temporaryDirectory, 'update-source');
    const archivePath = join(temporaryDirectory, 'webdisk-main.tar.gz');
    const fixtureInstaller = join(installerDirectory, 'install-paas.sh');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    const realTar = spawnSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' });
    assert.equal(realTar.status, 0, realTar.stderr || realTar.stdout);
    await mkdir(join(installDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(installDirectory, 'public'), { recursive: true });
    await mkdir(join(installDirectory, 'data', 'storage'), { recursive: true });
    await mkdir(join(installDirectory, 'logs'), { recursive: true });
    await mkdir(join(installDirectory, 'node_modules', 'fixture'), { recursive: true });
    await mkdir(join(dataDirectory, 'storage'), { recursive: true });
    await mkdir(assetsDirectory, { recursive: true });
    await mkdir(join(updateSource, 'src', 'node'), { recursive: true });
    await mkdir(join(updateSource, 'public'), { recursive: true });
    await mkdir(join(updateSource, 'data'), { recursive: true });
    await mkdir(join(updateSource, 'logs'), { recursive: true });
    await mkdir(installerDirectory, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(installDirectory, 'package.json'), '{"name":"webdisk-old-fixture"}\n');
    await writeFile(join(installDirectory, 'src', 'node', 'server.js'), '// old version\n');
    await writeFile(join(installDirectory, 'public', 'index.html'), '<h1>old version</h1>\n');
    await writeFile(join(installDirectory, '.gitignore'), '# keep custom ignore rules\nprivate-files/\n');
    await writeFile(join(installDirectory, 'custom-user-file.txt'), 'preserve me\n');
    await writeFile(join(installDirectory, 'data', 'webdisk.sqlite'), 'existing database\n');
    await writeFile(join(installDirectory, 'data', 'storage', 'user-file.bin'), 'user data\n');
    await writeFile(join(installDirectory, 'logs', 'app.log'), 'existing log\n');
    await writeFile(join(installDirectory, 'node_modules', 'fixture', 'keep.txt'), 'installed dependency\n');
    await writeFile(join(dataDirectory, 'custom.sqlite'), 'existing external database\n');
    await writeFile(join(dataDirectory, 'storage', 'external-user-file.bin'), 'external user data\n');
    await writeFile(join(assetsDirectory, 'index.html'), '<h1>old external asset</h1>\n');
    await writeFile(join(assetsDirectory, 'custom-theme.css'), 'preserve custom asset\n');
    const previousRunner = [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        `export HOST="\${HOST:-0.0.0.0}"`,
        `export PORT="\${PORT:-8100}"`,
        `export NODE_DATA_DIR="\${NODE_DATA_DIR:-${dataDirectory}}"`,
        `export NODE_ASSETS_DIR="\${NODE_ASSETS_DIR:-${assetsDirectory}}"`,
        `export NODE_DB_PATH="\${NODE_DB_PATH:-${databasePath}}"`,
        `export NODE_STORAGE_ROOT="\${NODE_STORAGE_ROOT:-${join(dataDirectory, 'storage')}}"`,
        `exec /old/node/bin/node ${join(installDirectory, 'src/node/server.js')}`,
        ''
    ].join('\n');
    await writeFile(join(installDirectory, 'start-webdisk.sh'), previousRunner);
    await writeFile(join(updateSource, 'package.json'), '{"name":"webdisk-updated-fixture"}\n');
    await writeFile(join(updateSource, 'src', 'node', 'server.js'), '// updated from main\n');
    await writeFile(join(updateSource, 'public', 'index.html'), '<h1>updated from main</h1>\n');
    await writeFile(join(updateSource, 'public', 'updated.css'), '/* new asset */\n');
    await writeFile(join(updateSource, '.gitignore'), '# new default ignore rules\n');
    await writeFile(join(updateSource, 'data', 'must-not-replace.txt'), 'archive data must be ignored\n');
    await writeFile(join(updateSource, 'logs', 'must-not-replace.log'), 'archive log must be ignored\n');
    await writeFile(fixtureInstaller, await readFile(installerPath, 'utf8'));
    const archive = spawnSync('tar', ['-czf', archivePath, '-C', updateSource, '.'], { encoding: 'utf8' });
    assert.equal(archive.status, 0, archive.stderr || archive.stdout);

    await makeExecutable(join(fakeBin, 'id'), '#!/bin/sh\nprintf "1000\\n"\n');
    await makeExecutable(join(fakeBin, 'uname'), [
        '#!/bin/sh',
        'case "$1" in -s) printf "Linux\\n" ;; -m) printf "x86_64\\n" ;; esac'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'node'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "-e" ]]; then exit 0; fi',
        'if [[ "${1:-}" == "-p" ]]; then printf "22.13.0\\n"; exit 0; fi',
        'exit 0'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'npm'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "--version" ]]; then printf "10.9.0\\n"; exit 0; fi',
        'printf "%s\\n" "$@" > "$HOME/npm-args"'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'curl'), [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        'printf "%s\\n" "$@" >> "$HOME/curl-calls"',
        'output= url=',
        'while (($#)); do',
        '    case "$1" in',
        '        --output) output="$2"; shift 2 ;;',
        '        http://*|https://*) url="$1"; shift ;;',
        '        *) shift ;;',
        '    esac',
        'done',
        '[[ "$url" == https://codeload.github.com/Limkco/webdisk/tar.gz/refs/heads/main ]] || exit 98',
        '[[ -n "$output" ]] || exit 99',
        'cp -- "$FAKE_SOURCE_ARCHIVE" "$output"'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'tar'), [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        'has_overwrite=false',
        'has_touch=false',
        'for argument in "$@"; do',
        '    [[ "$argument" != --overwrite ]] || has_overwrite=true',
        '    [[ "$argument" != --touch ]] || has_touch=true',
        'done',
        'if [[ "$has_overwrite" == true && "$has_touch" != true ]]; then',
        '    printf "tar: .: Cannot utime: Operation not permitted\\n" >&2',
        '    exit 2',
        'fi',
        'exec "$REAL_TAR" "$@"'
    ].join('\n') + '\n');

    const baseEnv = { ...process.env };
    for (const name of ['HOST', 'PORT', 'INSTALL_DIR', 'NODE_DATA_DIR', 'NODE_DB_PATH', 'NODE_STORAGE_ROOT', 'NODE_ASSETS_DIR', 'NODE_INSTALL_ROOT', 'INSTALL_OVERWRITE']) {
        delete baseEnv[name];
    }
    const installation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        env: {
            ...baseEnv,
            HOME: homeDirectory,
            PATH: `${fakeBin}:${process.env.PATH}`,
            INSTALL_DIR: installDirectory,
            INSTALL_OVERWRITE: 'true',
            FAKE_SOURCE_ARCHIVE: archivePath,
            REAL_TAR: realTar.stdout.trim()
        }
    });
    assert.equal(installation.status, 0, installation.stderr || installation.stdout);
    assert.match(installation.stdout, /更新前请先在 PaaS 面板停止正在运行的应用/);
    assert.match(installation.stdout, /正在下载 main 最新源码以更新程序/);
    assert.match(installation.stdout, /正在更新已有 Webdisk 源码/);
    assert.match(installation.stdout, /以下现有程序文件将被源码更新覆盖/);
    assert.match(installation.stdout, /以下外置静态资源文件将被更新覆盖/);
    for (const replacedPath of [
        join(installDirectory, 'package.json'),
        join(installDirectory, 'src', 'node', 'server.js'),
        join(installDirectory, 'public', 'index.html'),
        join(assetsDirectory, 'index.html')
    ]) {
        assert.ok(installation.stdout.includes(`覆盖：${replacedPath}`), `更新日志应列出被覆盖文件：${replacedPath}`);
    }
    for (const installedPath of [
        join(installDirectory, 'public', 'updated.css'),
        join(assetsDirectory, 'updated.css')
    ]) {
        assert.ok(installation.stdout.includes(`安装：${installedPath}`), `更新日志应列出新增文件：${installedPath}`);
    }
    assert.match(installation.stdout, /已通过 INSTALL_OVERWRITE=true 明确确认/);
    assert.match(installation.stdout, /完整文件安装\/覆盖计划/);
    for (const preservedOrNewPath of [
        join(installDirectory, '.gitignore'),
        join(installDirectory, 'custom-user-file.txt'),
        join(installDirectory, 'data', 'webdisk.sqlite'),
        join(installDirectory, 'logs', 'app.log'),
        join(installDirectory, 'node_modules', 'fixture', 'keep.txt'),
        join(assetsDirectory, 'custom-theme.css'),
        join(assetsDirectory, 'updated.css')
    ]) {
        assert.ok(!installation.stdout.includes(`覆盖：${preservedOrNewPath}`), `不应将未覆盖文件列入覆盖清单：${preservedOrNewPath}`);
    }
    assert.match(installation.stdout, /npm install 还会更新 node_modules 依赖/);
    assert.match(await readFile(join(homeDirectory, 'npm-args'), 'utf8'), /--cache/);
    assert.match(await readFile(join(homeDirectory, 'curl-calls'), 'utf8'), /refs\/heads\/main/);
    assert.equal(await readFile(join(installDirectory, 'package.json'), 'utf8'), '{"name":"webdisk-updated-fixture"}\n');
    assert.equal(await readFile(join(installDirectory, 'src', 'node', 'server.js'), 'utf8'), '// updated from main\n');
    assert.equal(await readFile(join(installDirectory, 'public', 'index.html'), 'utf8'), '<h1>updated from main</h1>\n');
    assert.equal(await readFile(join(installDirectory, '.gitignore'), 'utf8'), '# keep custom ignore rules\nprivate-files/\n');
    assert.equal(await readFile(join(installDirectory, 'custom-user-file.txt'), 'utf8'), 'preserve me\n');
    assert.equal(await readFile(join(installDirectory, 'data', 'webdisk.sqlite'), 'utf8'), 'existing database\n');
    assert.equal(await readFile(join(installDirectory, 'data', 'storage', 'user-file.bin'), 'utf8'), 'user data\n');
    assert.equal(await readFile(join(installDirectory, 'logs', 'app.log'), 'utf8'), 'existing log\n');
    assert.equal(await readFile(join(installDirectory, 'node_modules', 'fixture', 'keep.txt'), 'utf8'), 'installed dependency\n');
    assert.equal(await readFile(databasePath, 'utf8'), 'existing external database\n');
    assert.equal(await readFile(join(dataDirectory, 'storage', 'external-user-file.bin'), 'utf8'), 'external user data\n');
    assert.equal(await readFile(join(assetsDirectory, 'index.html'), 'utf8'), '<h1>updated from main</h1>\n');
    assert.equal(await readFile(join(assetsDirectory, 'updated.css'), 'utf8'), '/* new asset */\n');
    assert.equal(await readFile(join(assetsDirectory, 'custom-theme.css'), 'utf8'), 'preserve custom asset\n');
    await assert.rejects(readFile(join(installDirectory, 'data', 'must-not-replace.txt')));
    await assert.rejects(readFile(join(installDirectory, 'logs', 'must-not-replace.log')));
    assert.equal(await readFile(join(installDirectory, 'start-webdisk.sh'), 'utf8'), previousRunner);
    const runnerStat = await stat(join(installDirectory, 'start-webdisk.sh'));
    assert.ok((runnerStat.mode & 0o100) !== 0);
    assert.ok(installation.stdout.includes(`数据目录： ${dataDirectory}`), installation.stdout);
});

test('rootless PaaS installer defaults to the current directory for both app and data', async t => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-current-dir-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    const homeDirectory = join(temporaryDirectory, 'home');
    const sourceDirectory = join(temporaryDirectory, 'source');
    const installDirectory = homeDirectory;
    const fixtureInstaller = join(sourceDirectory, 'scripts', 'install-paas.sh');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    await mkdir(join(sourceDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(sourceDirectory, 'public'), { recursive: true });
    await mkdir(join(sourceDirectory, 'scripts'), { recursive: true });
    await mkdir(join(installDirectory, 'admin', 'tmp'), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(sourceDirectory, 'package.json'), '{"name":"webdisk-test-fixture"}\n');
    await writeFile(join(sourceDirectory, 'src', 'node', 'server.js'), '// fixture\n');
    await writeFile(join(sourceDirectory, 'public', 'index.html'), '<h1>fixture</h1>\n');
    await writeFile(join(sourceDirectory, '.gitignore'), 'node_modules/\ndata/\n');
    await writeFile(join(installDirectory, '.gitignore'), '# keep existing ignore rules\nprivate-files/\n');
    await writeFile(join(installDirectory, 'admin', 'tmp', 'keep.txt'), 'preserve me\n');
    await writeFile(fixtureInstaller, await readFile(installerPath, 'utf8'));

    await makeExecutable(join(fakeBin, 'id'), '#!/bin/sh\nprintf "1000\\n"\n');
    await makeExecutable(join(fakeBin, 'uname'), [
        '#!/bin/sh',
        'case "$1" in -s) printf "Linux\\n" ;; -m) printf "x86_64\\n" ;; esac'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'node'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "-e" ]]; then exit 0; fi',
        'if [[ "${1:-}" == "-p" ]]; then printf "22.13.0\\n"; exit 0; fi',
        'exit 0'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'npm'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "--version" ]]; then printf "10.9.0\\n"; exit 0; fi',
        'printf "%s\\n" "$@" > "$HOME/npm-args"'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'curl'), '#!/bin/sh\nexit 99\n');

    const baseEnv = { ...process.env };
    for (const name of ['HOST', 'PORT', 'INSTALL_DIR', 'NODE_DATA_DIR', 'DATA_DIR', 'NODE_DB_PATH', 'NODE_STORAGE_ROOT', 'NODE_ASSETS_DIR', 'NODE_INSTALL_ROOT', 'INSTALL_DIR_ALLOW_NONEMPTY', 'INSTALL_OVERWRITE']) {
        delete baseEnv[name];
    }
    const installEnv = {
        ...baseEnv,
        HOME: homeDirectory,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PWD: installDirectory
    };
    const installation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        cwd: installDirectory,
        env: installEnv
    });
    assert.equal(installation.status, 0, installation.stderr || installation.stdout);
    assert.match(installation.stdout, /安全合并 Webdisk 文件/);
    assert.doesNotMatch(installation.stdout, /正在下载 Webdisk 源码/);
    assert.equal(await readFile(join(installDirectory, 'admin', 'tmp', 'keep.txt'), 'utf8'), 'preserve me\n');
    assert.equal(await readFile(join(installDirectory, '.gitignore'), 'utf8'), '# keep existing ignore rules\nprivate-files/\n');
    assert.ok((await readFile(join(installDirectory, 'package.json'), 'utf8')).includes('webdisk-test-fixture'));
    const runner = await readFile(join(installDirectory, 'start-webdisk.sh'), 'utf8');
    const dataDirectory = join(installDirectory, 'data');
    assert.ok(runner.includes('export NODE_DATA_DIR="${NODE_DATA_DIR:-' + dataDirectory + '}"'), runner);
    assert.ok(runner.includes('export NODE_DB_PATH="${NODE_DB_PATH:-$NODE_DATA_DIR/webdisk.sqlite}"'), runner);
    assert.ok(runner.includes('export NODE_STORAGE_ROOT="${NODE_STORAGE_ROOT:-$NODE_DATA_DIR/storage}"'), runner);
    assert.ok((await stat(dataDirectory)).isDirectory());
    assert.ok((await stat(join(dataDirectory, 'storage'))).isDirectory());
    await assert.rejects(readFile(join(installDirectory, 'webdisk', 'package.json')));
    const npmArgs = (await readFile(join(homeDirectory, 'npm-args'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(npmArgs.includes('--maxsockets=1'), npmArgs.join('\n'));

    const conflictingDirectory = join(homeDirectory, 'conflicting-dir');
    await mkdir(conflictingDirectory, { recursive: true });
    await writeFile(join(conflictingDirectory, 'package.json'), 'keep this package\n');
    const conflict = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        cwd: conflictingDirectory,
        env: { ...installEnv, PWD: conflictingDirectory }
    });
    assert.notEqual(conflict.status, 0, conflict.stdout);
    assert.ok(conflict.stdout.includes(`覆盖：${join(conflictingDirectory, 'package.json')}`), conflict.stdout);
    assert.ok(conflict.stdout.includes(`安装：${join(conflictingDirectory, 'src', 'node', 'server.js')}`), conflict.stdout);
    assert.match(conflict.stderr, /当前没有交互终端/);
    assert.match(conflict.stderr, /INSTALL_OVERWRITE=true/);
    assert.equal(await readFile(join(conflictingDirectory, 'package.json'), 'utf8'), 'keep this package\n');
    await assert.rejects(readFile(join(conflictingDirectory, 'start-webdisk.sh')));

    const scriptCommand = spawnSync('bash', ['-c', 'command -v script'], { encoding: 'utf8' });
    let confirmed;
    let confirmedInteractively = false;
    if (scriptCommand.status === 0) {
        const quotedInstaller = `'${fixtureInstaller.replaceAll("'", "'\\''")}'`;
        confirmed = spawnSync(scriptCommand.stdout.trim(), ['-q', '-e', '-c', `bash ${quotedInstaller}`, '/dev/null'], {
            encoding: 'utf8',
            input: 'yes\n',
            cwd: conflictingDirectory,
            env: { ...installEnv, PWD: conflictingDirectory }
        });
        confirmedInteractively = true;
    } else {
        confirmed = spawnSync('bash', [fixtureInstaller], {
            encoding: 'utf8',
            cwd: conflictingDirectory,
            env: { ...installEnv, PWD: conflictingDirectory, INSTALL_OVERWRITE: 'true' }
        });
    }
    assert.equal(confirmed.status, 0, confirmed.stderr || confirmed.stdout);
    if (confirmedInteractively) {
        assert.match(confirmed.stdout, /已在终端输入 yes/);
    } else {
        assert.match(confirmed.stdout, /已通过 INSTALL_OVERWRITE=true 明确确认/);
    }
    assert.equal(await readFile(join(conflictingDirectory, 'package.json'), 'utf8'), '{"name":"webdisk-test-fixture"}\n');
    assert.equal(await readFile(join(conflictingDirectory, 'src', 'node', 'server.js'), 'utf8'), '// fixture\n');
    assert.ok((await stat(join(conflictingDirectory, 'start-webdisk.sh'))).isFile());
});

test('rootless PaaS Node fallback only extracts runtime and npm and reports quota failures', async t => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-node-fallback-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    const sourceDirectory = join(temporaryDirectory, 'source');
    const homeDirectory = join(temporaryDirectory, 'home');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    const fixtureInstaller = join(sourceDirectory, 'scripts', 'install-paas.sh');
    const archiveName = 'node-v22.24.0-linux-x64.tar.xz';
    const archivePath = join(temporaryDirectory, archiveName);
    const archiveHash = createHash('sha256').update('small fake Node archive').digest('hex');
    await mkdir(join(sourceDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(sourceDirectory, 'public'), { recursive: true });
    await mkdir(join(sourceDirectory, 'scripts'), { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(sourceDirectory, 'package.json'), '{"name":"webdisk-test-fixture"}\n');
    await writeFile(join(sourceDirectory, 'src', 'node', 'server.js'), '// fixture\n');
    await writeFile(join(sourceDirectory, 'public', 'index.html'), '<h1>fixture</h1>\n');
    await writeFile(fixtureInstaller, await readFile(installerPath, 'utf8'));
    await writeFile(archivePath, 'small fake Node archive');

    const realTar = spawnSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' });
    assert.equal(realTar.status, 0, 'host is missing tar');

    await makeExecutable(join(fakeBin, 'id'), '#!/bin/sh\nprintf "1000\\n"\n');
    await makeExecutable(join(fakeBin, 'uname'), [
        '#!/bin/sh',
        'case "$1" in -s) printf "Linux\\n" ;; -m) printf "x86_64\\n" ;; esac'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'node'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "-e" ]]; then exit 1; fi',
        'if [[ "${1:-}" == "-p" ]]; then printf "22.12.0\\n"; exit 0; fi',
        'exit 0'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'npm'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "--version" ]]; then printf "%s\\n" "${FAKE_SYSTEM_NPM_VERSION:-6.14.0}"; exit 0; fi',
        'printf "%s\\n" "$@" > "$HOME/system-npm-args"'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'xz'), '#!/bin/sh\nexit 0\n');
    await makeExecutable(join(fakeBin, 'curl'), [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        "url=''",
        "output=''",
        'while (($#)); do',
        '    case "$1" in',
        '        --output) output="$2"; shift 2 ;;',
        '        http://*|https://*) url="$1"; shift ;;',
        '        *) shift ;;',
        '    esac',
        'done',
        '[[ -n "$output" ]] || exit 90',
        'if [[ "$url" == */SHASUMS256.txt ]]; then',
        '    printf "%s  %s\\n" "$FAKE_NODE_ARCHIVE_HASH" "$FAKE_NODE_ARCHIVE_NAME" > "$output"',
        'elif [[ "$url" == */"$FAKE_NODE_ARCHIVE_NAME" ]]; then',
        '    cp -- "$FAKE_NODE_ARCHIVE_PATH" "$output"',
        'else',
        '    printf "unexpected URL: %s\\n" "$url" >&2',
        '    exit 91',
        'fi'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'tar'), [
        '#!/usr/bin/env bash',
        'set -Eeuo pipefail',
        'if [[ "${1:-}" != "-xJf" ]]; then exec "$REAL_TAR" "$@"; fi',
        'printf "%s\\n" "$@" > "$HOME/node-tar-args"',
        '[[ "${FAKE_TAR_FAIL:-false}" != true ]] || exit 42',
        "target=''",
        'requested=()',
        'while (($#)); do',
        '    case "$1" in',
        '        -xJf) shift 2 ;;',
        '        -C) target="$2"; shift 2 ;;',
        '        --strip-components=1) shift ;;',
        '        *) requested+=("$1"); shift ;;',
        '    esac',
        'done',
        'node_requested=false',
        'npm_requested=false',
        'npm_package_requested=false',
        'for member in "${requested[@]}"; do',
        '    case "$member" in',
        '        node-v22.24.0-linux-x64/bin/node) node_requested=true ;;',
        '        node-v22.24.0-linux-x64/bin/npm) npm_requested=true ;;',
        '        node-v22.24.0-linux-x64/lib/node_modules/npm) npm_package_requested=true ;;',
        '        *) printf "unexpected Node archive member: %s\\n" "$member" >&2; exit 43 ;;',
        '    esac',
        'done',
        '[[ "$node_requested" == true && "$npm_requested" == "$npm_package_requested" ]] || exit 44',
        'mkdir -p "$target/bin"',
        'cat > "$target/bin/node" <<\'NODE\'',
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "-p" ]]; then printf "22.24.0\\n"; exit 0; fi',
        'exit 0',
        'NODE',
        'chmod 0755 "$target/bin/node"',
        'if [[ "$npm_requested" == true ]]; then',
        '    mkdir -p "$target/lib/node_modules/npm/bin"',
        '    cat > "$target/lib/node_modules/npm/bin/npm-cli.js" <<\'NPM\'',
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == "--version" ]]; then printf "10.9.2\\n"; exit 0; fi',
        'mapfile -t archive_args < "$HOME/node-tar-args"',
        '[[ ! -e "${archive_args[1]}" ]] || { printf "archive retained during npm install\\n" >&2; exit 96; }',
        'printf "%s\\n" "$@" > "$HOME/bundled-npm-args"',
        'NPM',
        '    chmod 0755 "$target/lib/node_modules/npm/bin/npm-cli.js"',
        '    ln -s ../lib/node_modules/npm/bin/npm-cli.js "$target/bin/npm"',
        'fi'
    ].join('\n') + '\n');

    const baseEnv = { ...process.env };
    for (const name of ['HOST', 'PORT', 'INSTALL_DIR', 'NODE_DATA_DIR', 'DATA_DIR', 'NODE_DB_PATH', 'NODE_STORAGE_ROOT', 'NODE_ASSETS_DIR', 'NODE_INSTALL_ROOT', 'INSTALL_DIR_ALLOW_NONEMPTY', 'INSTALL_OVERWRITE']) {
        delete baseEnv[name];
    }
    const commonEnv = {
        ...baseEnv,
        HOME: homeDirectory,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PWD: homeDirectory,
        INSTALL_OVERWRITE: 'true',
        REAL_TAR: realTar.stdout.trim(),
        FAKE_NODE_ARCHIVE_NAME: archiveName,
        FAKE_NODE_ARCHIVE_PATH: archivePath,
        FAKE_NODE_ARCHIVE_HASH: archiveHash
    };

    const installation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        cwd: homeDirectory,
        env: commonEnv
    });
    assert.equal(installation.status, 0, installation.stderr || installation.stdout);
    assert.ok((await readFile(join(homeDirectory, 'package.json'), 'utf8')).includes('webdisk-test-fixture'));
    await assert.rejects(readFile(join(homeDirectory, 'webdisk', 'package.json')));
    const extractedMembers = await readFile(join(homeDirectory, 'node-tar-args'), 'utf8');
    assert.match(extractedMembers, /node-v22\.24\.0-linux-x64\/bin\/node/);
    assert.match(extractedMembers, /node-v22\.24\.0-linux-x64\/bin\/npm/);
    assert.match(extractedMembers, /node-v22\.24\.0-linux-x64\/lib\/node_modules\/npm/);
    assert.doesNotMatch(extractedMembers, /node-v22\.24\.0-linux-x64\/include/);
    const bundledNpmArgs = (await readFile(join(homeDirectory, 'bundled-npm-args'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(bundledNpmArgs.includes('--omit=dev'), bundledNpmArgs.join('\n'));
    assert.ok(bundledNpmArgs.includes('--cache'), bundledNpmArgs.join('\n'));
    assert.ok(bundledNpmArgs.includes('--maxsockets=1'), bundledNpmArgs.join('\n'));

    const nodeInstallRoot = join(homeDirectory, '.local', 'opt', 'webdisk-node');
    await rm(join(homeDirectory, 'webdisk'), { recursive: true, force: true });
    await rm(nodeInstallRoot, { recursive: true, force: true });
    const failedInstallation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        cwd: homeDirectory,
        env: { ...commonEnv, FAKE_TAR_FAIL: 'true' }
    });
    assert.notEqual(failedInstallation.status, 0, failedInstallation.stdout);
    assert.match(failedInstallation.stderr, /精简运行时解压失败；请检查 PaaS 磁盘配额/);

    const modernNpmInstallation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        cwd: homeDirectory,
        env: { ...commonEnv, FAKE_SYSTEM_NPM_VERSION: '10.9.0' }
    });
    assert.equal(modernNpmInstallation.status, 0, modernNpmInstallation.stderr || modernNpmInstallation.stdout);
    const nodeOnlyMembers = await readFile(join(homeDirectory, 'node-tar-args'), 'utf8');
    assert.match(nodeOnlyMembers, /node-v22\.24\.0-linux-x64\/bin\/node/);
    assert.doesNotMatch(nodeOnlyMembers, /node-v22\.24\.0-linux-x64\/(?:bin\/npm|lib\/node_modules\/npm|include)/);
    const systemNpmArgs = (await readFile(join(homeDirectory, 'system-npm-args'), 'utf8')).trim().split(/\r?\n/);
    assert.ok(systemNpmArgs.includes('--omit=dev'), systemNpmArgs.join('\n'));
    assert.ok(systemNpmArgs.includes('--cache'), systemNpmArgs.join('\n'));
    assert.ok(systemNpmArgs.includes('--maxsockets=1'), systemNpmArgs.join('\n'));
});

test('rootless PaaS installer explains how to proceed when Node is too old and xz is missing', async t => {
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-no-xz-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    const sourceDirectory = join(temporaryDirectory, 'source');
    const homeDirectory = join(temporaryDirectory, 'home');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    const fixtureInstaller = join(sourceDirectory, 'scripts', 'install-paas.sh');
    await mkdir(join(sourceDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(sourceDirectory, 'public'), { recursive: true });
    await mkdir(join(sourceDirectory, 'scripts'), { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(sourceDirectory, 'package.json'), '{"name":"webdisk-test-fixture"}\n');
    await writeFile(join(sourceDirectory, 'src', 'node', 'server.js'), '// fixture\n');
    await writeFile(join(sourceDirectory, 'public', 'index.html'), '<h1>fixture</h1>\n');
    await writeFile(fixtureInstaller, await readFile(installerPath, 'utf8'));

    for (const commandName of ['bash', 'mktemp', 'rm', 'realpath', 'dirname', 'find', 'tar', 'curl', 'sha256sum', 'awk']) {
        const located = spawnSync('bash', ['-c', `command -v ${commandName}`], { encoding: 'utf8' });
        assert.equal(located.status, 0, `host is missing required test command ${commandName}`);
        await symlink(located.stdout.trim(), join(fakeBin, commandName));
    }
    await makeExecutable(join(fakeBin, 'id'), '#!/bin/sh\nprintf "1000\\n"\n');
    await makeExecutable(join(fakeBin, 'uname'), [
        '#!/bin/sh',
        'case "$1" in -s) printf "Linux\\n" ;; -m) printf "x86_64\\n" ;; esac'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'node'), [
        '#!/usr/bin/env bash',
        'if [[ "${1:-}" == -e ]]; then exit 1; fi',
        'if [[ "${1:-}" == -p ]]; then printf "22.12.0\\n"; exit 0; fi',
        'exit 0'
    ].join('\n') + '\n');
    await makeExecutable(join(fakeBin, 'npm'), '#!/usr/bin/env bash\nexit 0\n');

    const installation = spawnSync('bash', [fixtureInstaller], {
        encoding: 'utf8',
        env: {
            ...process.env,
            HOME: homeDirectory,
            PATH: fakeBin,
            INSTALL_DIR: join(homeDirectory, 'webdisk'),
            NODE_DATA_DIR: join(homeDirectory, 'persistent-data')
        }
    });
    assert.notEqual(installation.status, 0, installation.stdout);
    assert.match(installation.stderr, /系统没有 xz/);
    assert.match(installation.stderr, /选择 Node\.js 22\.13\+/);
});
