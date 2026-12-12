import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const installerPath = fileURLToPath(new URL('../scripts/install-node.sh', import.meta.url));

test('Linux one-click installer is valid Bash and verifies the Node runtime before creating its service', async () => {
    const syntax = spawnSync('bash', ['-n', installerPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);

    const installer = await readFile(installerPath, 'utf8');
    assert.match(installer, /latest-v22\.x\/SHASUMS256\.txt/);
    assert.match(installer, /sha256sum --check --status/);
    assert.match(installer, /ProtectSystem=strict/);
    assert.match(installer, /systemctl enable --now/);
});
