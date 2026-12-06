// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadStaticFiles } from '../src/static.mjs';

test('static loading checks file length before reading an oversized asset', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'alcazar-static-'));
  const oversized = join(root, 'oversized.txt');
  const limit = 2 * 1024 * 1024;
  try {
    await fs.writeFile(oversized, '');
    await fs.truncate(oversized, limit + 1);
    await fs.writeFile(join(root, 'index.html'), 'fixture');
    await fs.writeFile(join(root, 'exact.txt'), Buffer.alloc(limit, 97));
    const readFile = fs.readFile;
    const open = fs.open;
    t.mock.method(fs, 'readFile', async (path, ...args) => {
      assert.notEqual(path, oversized);
      return readFile(path, ...args);
    });
    t.mock.method(fs, 'open', async (path, ...args) => {
      const file = await open(path, ...args);
      if (path === oversized) file.read = () => assert.fail('Read an oversized file');
      return file;
    });
    syncBuiltinESMExports();

    const files = await loadStaticFiles(root, [{ dir: '.', url: '/' }]);
    assert.equal(files.get('/').body.toString(), 'fixture');
    assert.equal(files.get('/exact.txt').body.length, limit);
    assert.equal(files.has('/oversized.txt'), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fs.rm(root, { recursive: true, force: true });
  }
});
