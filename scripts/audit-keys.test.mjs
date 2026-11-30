// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./audit-keys.mjs', import.meta.url));

it('requires a regular master key file before creating audit output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alcazar-audit-key-'));
  try {
    const key = join(root, 'master.key');
    const output = join(root, 'output');
    const run = () => spawnSync(process.execPath, [script, '--master-key-file', key, '--out', output],
      { encoding: 'utf8' });
    await mkdir(key, { mode: 0o700 });
    const error = run();
    assert.equal(error.status, 2, error.stderr);
    assert.match(error.stderr, /master key must be a regular file/);
    assert.deepEqual(await readdir(root), ['master.key']);

    await rm(key, { recursive: true });
    await writeFile(key, `${'42'.repeat(32)}\n`, { mode: 0o600 });
    const success = run();
    assert.equal(success.status, 0, success.stderr);
    assert.deepEqual((await readdir(output)).sort(), ['ANCHOR.pub', 'K_LEDGER.key']);
    if (process.platform !== 'win32') {
      assert.equal((await stat(join(output, 'K_LEDGER.key'))).mode & 0o077, 0);
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
