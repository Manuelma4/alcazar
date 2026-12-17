// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./audit-keys.mjs', import.meta.url));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'alcazar-audit-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const key = join(root, 'master.hex');
  await writeFile(key, '12'.repeat(32) + '\n', { mode: 0o600 });
  const dir = join(root, 'artifacts');
  return {
    dir,
    run: () => spawnSync(process.execPath, [cli, '--master-key-file', key, '--out', dir], { encoding: 'utf8' }),
  };
}

for (const name of ['K_LEDGER.key', 'ANCHOR.pub']) {
  test(`an occupied ${name} prevents creating either output`, async (t) => {
    const { dir, run } = await setup(t);
    await mkdir(dir);
    const output = join(dir, name);
    await writeFile(output, 'preserve');
    const result = run();
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /already exists/);
    assert.deepEqual(await readdir(dir), [name]);
    assert.equal(await readFile(output, 'utf8'), 'preserve');
  });
}

test('a dangling anchor link also reserves its output name', async (t) => {
  const { dir, run } = await setup(t);
  await mkdir(dir);
  const output = join(dir, 'ANCHOR.pub');
  await symlink('missing', output);
  const result = run();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /already exists/);
  assert.deepEqual(await readdir(dir), ['ANCHOR.pub']);
  assert.equal(await readlink(output), 'missing');
});

test('a fresh destination receives both auditor artifacts', async (t) => {
  const { dir, run } = await setup(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(dir)).sort(), ['ANCHOR.pub', 'K_LEDGER.key']);
  assert.equal((await stat(join(dir, 'K_LEDGER.key'))).mode & 0o777, 0o600);
});
