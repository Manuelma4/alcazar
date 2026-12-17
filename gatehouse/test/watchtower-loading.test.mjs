// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildWatchtowerReport } from '../src/watchtower.mjs';

async function installEntry(t, entry) {
  const root = await mkdtemp(join(tmpdir(), 'alcazar-watchtower-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  if (entry !== undefined) {
    const path = join(root, 'watchtower', 'src', 'index.mjs');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, entry);
  }
  return root;
}

const SCANNER = `
  export const VERSION = 'fixture';
  export function scan(_source, {resolveCopybook}) {
    return {language: 'COBOL', resolved: resolveCopybook()};
  }
  export function summarize(results) { return {files: results.length}; }
`;

test('an absent Watchtower installation stays optional', async (t) => {
  assert.equal(await buildWatchtowerReport(await installEntry(t)), null);
});

test('an installed scanner with a missing dependency reports its load error', async (t) => {
  const root = await installEntry(t, "import './missing-fixture.mjs';");
  await assert.rejects(buildWatchtowerReport(root), { code: 'ERR_MODULE_NOT_FOUND' });
});

test('a report requires the same COPY resolver as the CLI', async (t) => {
  const root = await installEntry(t, SCANNER);
  await assert.rejects(buildWatchtowerReport(root), { code: 'ERR_MODULE_NOT_FOUND' });
  const resolver = join(root, 'watchtower', 'src', 'node', 'files.mjs');
  await mkdir(dirname(resolver));
  await writeFile(resolver, 'export const copybookResolver = () => () => "resolved fixture";');
  await mkdir(join(root, 'rampart'));
  await writeFile(join(root, 'rampart', 'fixture.cob'), '       IDENTIFICATION DIVISION.\n');
  const { report } = await buildWatchtowerReport(root);
  assert.equal(report.groups[0].results[0].resolved, 'resolved fixture');
});
