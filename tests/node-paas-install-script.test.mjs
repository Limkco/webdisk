import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'webdisk-paas-installer-'));
    t.after(() => rm(temporaryDirectory, { recursive: true, force: true }));

    // Use a tiny fixture so the test exercises installation without network access,
    // while fake Node/npm binaries stand in for a PaaS-provided runtime.
    const sourceDirectory = join(temporaryDirectory, 'source');
    const installDirectory = join(temporaryDirectory, 'home', 'webdisk');
    const homeDirectory = join(temporaryDirectory, 'home');
    const fakeBin = join(temporaryDirectory, 'fake-bin');
    const fixtureInstaller = join(sourceDirectory, 'scripts', 'install-paas.sh');
    await mkdir(join(sourceDirectory, 'src', 'node'), { recursive: true });
    await mkdir(join(sourceDirectory, 'public'), { recursive: true });
    await mkdir(join(sourceDirectory, 'scripts'), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await mkdir(homeDirectory, { recursive: true });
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
    await makeExecutable(join(fakeBin, 'npm'), '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$HOME/npm-args"\n');

    const baseEnv = { ...process.env };
    for (const name of ['HOST', 'PORT', 'NODE_DB_PATH', 'NODE_STORAGE_ROOT', 'NODE_ASSETS_DIR']) delete baseEnv[name];
    const installEnv = {
        ...baseEnv,
        HOME: homeDirectory,
        PATH: `${fakeBin}:${process.env.PATH}`,
        INSTALL_DIR: installDirectory,
        NODE_DATA_DIR: join(homeDirectory, 'persistent-data')
    };

    const installation = spawnSync('bash', [fixtureInstaller], { encoding: 'utf8', env: installEnv });
    assert.equal(installation.status, 0, installation.stderr || installation.stdout);
    assert.match(installation.stdout, /安装完成/);

    const runnerPath = join(installDirectory, 'start-webdisk.sh');
    const runner = await readFile(runnerPath, 'utf8');
    assert.ok(runner.includes('export HOST="${HOST:-0.0.0.0}"'), runner);
    assert.ok(runner.includes('export PORT="${PORT:-8100}"'), runner);
    assert.ok(runner.includes('export NODE_DATA_DIR="${NODE_DATA_DIR:-' + join(homeDirectory, 'persistent-data') + '}"'), runner);
    assert.ok(runner.includes('export NODE_DB_PATH="${NODE_DB_PATH:-$NODE_DATA_DIR/webdisk.sqlite}"'), runner);
    assert.ok(runner.includes('export NODE_STORAGE_ROOT="${NODE_STORAGE_ROOT:-$NODE_DATA_DIR/storage}"'), runner);
    assert.match(await readFile(join(homeDirectory, 'npm-args'), 'utf8'), /--omit=dev/);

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

    for (const commandName of ['bash', 'mktemp', 'rm', 'realpath', 'dirname', 'tar', 'curl', 'sha256sum', 'awk']) {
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
