// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./build-manifest.sh', import.meta.url));

it('records unknown for missing or failing toolchains and keeps the first successful version line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alcazar-manifest-'));
  try {
    const failed = join(root, 'failed');
    const working = join(root, 'working');
    await writeFile(failed, '#!/bin/sh\nprintf "%s\\n" "partial version"\nexit 1\n', { mode: 0o700 });
    await writeFile(working, '#!/bin/sh\nprintf "%s\\n" "fixture compiler 2" "second line"\n', { mode: 0o700 });
    const run = (cobc, fc) => {
      const result = spawnSync('/bin/sh', [script, cobc, fc, '-O2', '-fcheck=all'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const missing = run(join(root, 'missing'), working);
    assert.deepEqual(missing.cobol, { compiler: 'unknown', flags: ['-O2'] });
    assert.deepEqual(missing.fortran, { compiler: 'fixture compiler 2', flags: ['-fcheck=all'] });
    assert.equal(run(working, failed).fortran.compiler, 'unknown');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
