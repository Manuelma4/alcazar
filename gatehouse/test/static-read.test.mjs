// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadStaticFiles } from '../src/static.mjs';

test('a static directory I/O failure is reported while an absent mount is skipped', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'alcazar-static-'));
  const directory = join(root, 'assets');
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, 'index.html'), 'fixture');
  const readdir = fs.readdir;
  try {
    assert.equal((await loadStaticFiles(root, [{ dir: 'missing', url: '/' }])).size, 0);
    t.mock.method(fs, 'readdir', async (path, ...args) => {
      if (path === directory) throw Object.assign(new Error('fixture directory read failure'), { code: 'EIO' });
      return readdir(path, ...args);
    });
    syncBuiltinESMExports();
    await assert.rejects(loadStaticFiles(root, [{ dir: 'assets', url: '/' }]), { code: 'EIO' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { force: true, recursive: true });
  }
});
