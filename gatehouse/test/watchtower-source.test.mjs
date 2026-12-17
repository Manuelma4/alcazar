// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildWatchtowerReport } from '../src/watchtower.mjs';

test('dashboard reports an unreadable nested source directory', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'alcazar-watchtower-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const scanner = join(root, 'watchtower', 'src');
  await fs.mkdir(scanner, { recursive: true });
  await fs.writeFile(join(scanner, 'index.mjs'), `
    export const VERSION = 'fixture';
    export const scan = () => ({language: 'COBOL'});
    export const summarize = (files) => ({files: files.length});
  `);
  await fs.mkdir(join(scanner, 'node'));
  await fs.writeFile(join(scanner, 'node', 'files.mjs'), 'export const copybookResolver = () => () => null;');
  const directory = join(root, 'rampart', 'nested');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(join(directory, 'fixture.cob'), '       IDENTIFICATION DIVISION.\n');
  const complete = await buildWatchtowerReport(root);
  assert.equal(complete.report.groups[0].summary.files, 1);
  const readdir = fs.readdir;
  t.mock.method(fs, 'readdir', async (path, ...args) => {
    if (path === directory) throw Object.assign(new Error('fixture directory read failure'), { code: 'EIO' });
    return readdir(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(buildWatchtowerReport(root), { code: 'EIO' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
