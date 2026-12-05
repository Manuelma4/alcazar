// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { JobStore } from '../src/jobs.mjs';

test('shutdown waits for a workspace already removed from the job index', async (t) => {
  const deletion = Promise.withResolvers();
  const started = [];
  t.mock.method(fs, 'rm', (path) => {
    started.push(path);
    return path === 'evicted-workspace' ? deletion.promise : Promise.resolve();
  });
  syncBuiltinESMExports();

  const jobs = new JobStore({ maxJobs: 1, ttlMs: 1000 });
  jobs.add({ job: 'old' }, { dir: 'evicted-workspace' });
  jobs.add({ job: 'new' }, { dir: 'listed-workspace' });
  let closed = false;
  const closing = jobs.close().then(() => { closed = true; });
  try {
    await setImmediate();
    assert.deepEqual(started, ['evicted-workspace', 'listed-workspace']);
    assert.equal(jobs.get('old'), null);
    assert.equal(closed, false);
  } finally {
    deletion.resolve();
    await closing;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(closed, true);
});
