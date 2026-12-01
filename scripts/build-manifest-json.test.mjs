// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./build-manifest.sh', import.meta.url));

it('encodes compiler version tabs and quotes as valid JSON', async () => {
  const root = await mkdtemp(join(tmpdir(), 'alcazar-manifest-json-'));
  try {
    const compiler = join(root, 'compiler');
    await writeFile(compiler, '#!/bin/sh\nprintf \'%b\\n\' \'Version\\t"Café"\\r\'\n', { mode: 0o700 });
    const result = spawnSync('/bin/sh', [script, compiler, compiler, '-O2', '-fcheck=all'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(result.stdout);
    assert.deepEqual(manifest.cobol, { compiler: 'Version\t"Café"\r', flags: ['-O2'] });
    assert.deepEqual(manifest.fortran, { compiler: 'Version\t"Café"\r', flags: ['-fcheck=all'] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
