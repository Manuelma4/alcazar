// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectFiles } from '../src/node/files.mjs';

test('a nested source that cannot be inspected makes the scan incomplete', (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'watchtower-files-'));
  const root = join(cwd, 'src');
  fs.mkdirSync(root);
  const unreadable = join(root, 'missing.cob');
  fs.writeFileSync(unreadable, 'fixture');
  fs.writeFileSync(join(root, 'good.cob'), 'fixture');
  const actual = fs.lstatSync;
  try {
    t.mock.method(fs, 'lstatSync', (path, ...args) => {
      if (path === unreadable) throw Object.assign(new Error('fixture read failure'), { code: 'ENOENT' });
      return actual(path, ...args);
    });
    syncBuiltinESMExports();
    const result = collectFiles(['src'], { cwd, excludes: [], extensions: new Set(['.cob']) });
    assert.deepEqual(result.errors, ['cannot read src/missing.cob: ENOENT']);
    assert.deepEqual(result.files.map((file) => file.rel), ['src/good.cob']);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(cwd, { force: true, recursive: true });
  }
});
