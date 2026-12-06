// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { Pipeline } from '../src/pipeline.mjs';

test('legacy output overflow is reported before partial results reach callers', async () => {
  const base = loadConfig({ ALCAZAR_BIN_DIR: '/usr/bin' });
  const config = { ...base, limits: { ...base.limits, maxOutputBytes: 32 } };
  const pipeline = new Pipeline({ config, masterKey: Buffer.alloc(32, 1) });
  const run = (chars) => pipeline.legacy('printf', ['%s', 'a'.repeat(chars)], process.cwd(), '');
  const exact = await run(32);
  assert.equal(exact.code, 0);
  assert.equal(exact.stdout.length, 32);
  await assert.rejects(run(33), { status: 502, code: 'P-LEGACY', message: /32 bytes/ });
});
