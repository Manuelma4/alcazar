// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { HttpError } from '../src/http.mjs';
import { Pipeline } from '../src/pipeline.mjs';

test('a failed directory removal preserves the original job failure', async (t) => {
  const workDir = await fs.mkdtemp(join(tmpdir(), 'alcazar-cleanup-'));
  const remove = fs.rm;
  const logs = [];
  const original = new HttpError(504, 'P-TIMEOUT', 'TXNGUARD timed out');
  const pipeline = new Pipeline({
    config: loadConfig({ ALCAZAR_WORK_DIR: workDir }),
    masterKey: Buffer.alloc(32, 7),
    log: (...event) => logs.push(event),
  });
  t.mock.method(pipeline, 'execute', async () => { throw original; });
  try {
    t.mock.method(fs, 'rm', async () => {
      throw Object.assign(new Error('private job path'), { code: 'EACCES' });
    });
    syncBuiltinESMExports();
    await assert.rejects(pipeline.run([], { validationMs: 0 }), (error) => error === original);
    assert.deepEqual(logs, [['warn', 'could not remove a failed job directory', { code: 'EACCES' }]]);
    assert.equal((await fs.readdir(workDir)).length, 1);

    t.mock.restoreAll();
    syncBuiltinESMExports();
    t.mock.method(pipeline, 'execute', async () => { throw original; });
    await assert.rejects(pipeline.run([], { validationMs: 0 }), (error) => error === original);
    assert.equal((await fs.readdir(workDir)).length, 1);
    assert.equal(logs.length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await remove(workDir, { recursive: true, force: true });
  }
});
