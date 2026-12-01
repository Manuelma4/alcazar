// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./verify-ledger.mjs', import.meta.url));

test('the auditor key must be a regular file', async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), 'alcazar-verify-ledger-'));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  const keyDir = join(jobDir, 'key-dir');
  await mkdir(keyDir, { mode: 0o700 });
  const result = spawnSync(process.execPath, [script, jobDir, 'test-job', '--ledger-key-file', keyDir], {
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /ledger key must be a regular file/);
  assert.equal(result.stdout, '');
});

test('a regular auditor key reaches the empty ledger verdict', async (t) => {
  const jobDir = await mkdtemp(join(tmpdir(), 'alcazar-verify-ledger-'));
  t.after(() => rm(jobDir, { recursive: true, force: true }));
  const keyFile = join(jobDir, 'key.hex');
  await writeFile(keyFile, '01'.repeat(32) + '\n', { mode: 0o600 });
  const result = spawnSync(process.execPath, [script, jobDir, 'test-job', '--ledger-key-file', keyFile], {
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 4, result.stderr);
  assert.match(result.stdout, /node-openssl/);
  assert.match(result.stdout, /BROKEN: no ledger entries/);
  assert.equal(result.stderr, '');
});
