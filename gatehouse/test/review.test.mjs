// SPDX-License-Identifier: Apache-2.0
// Regression tests for the findings of the independent security review of
// Gatehouse (process fan-out, slot hoarding, X-Forwarded-For spoofing,
// leftover card numbers, backslash targets, shutdown, eviction).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ROOT, loadConfig } from '../src/config.mjs';
import { Gate } from '../src/gate.mjs';
import { HttpError } from '../src/http.mjs';
import { deriveKeys, keyLines } from '../src/ledger.mjs';
import { Pipeline } from '../src/pipeline.mjs';
import { txnInLines } from '../src/records.mjs';
import { runLegacy } from '../src/runner.mjs';
import { SKIP_REASON, VALID, postJson, startGatehouse } from './helpers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Open a raw socket that sends a request head and part of a body, then stalls. */
function stalledUpload(base) {
  const url = new URL(base);
  return new Promise((resolve) => {
    const socket = connect(Number(url.port), url.hostname, () => {
      socket.write(`POST /api/batch HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{`);
      resolve(socket);
    });
    socket.on('error', () => {});
  });
}

describe('Gate', () => {
  it('admits up to the limit, queues up to the queue size, then refuses', async () => {
    const gate = new Gate(2, 1);
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    let peak = 0;
    let running = 0;
    const task = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await hold;
      running -= 1;
    };
    const first = gate.run(task);
    const second = gate.run(task);
    const third = gate.run(task);
    await assert.rejects(gate.run(task), (error) => error instanceof HttpError && error.code === 'P-BUSY');
    release();
    await Promise.all([first, second, third]);
    assert.equal(peak, 2);
    assert.equal(gate.active, 0);
  });
});

describe('Gatehouse review regressions', { skip: SKIP_REASON }, () => {
  it('bounds the legacy processes a burst of verifications can start', async () => {
    const gh = await startGatehouse({ ALCAZAR_MAX_PROCESSES: '2', ALCAZAR_PROCESS_QUEUE: '4', ALCAZAR_RATE_CAPACITY: '1000' });
    try {
      const job = await (await postJson(gh.base, '/api/batch', { transactions: [VALID] })).json();
      const statuses = await Promise.all(Array.from({ length: 40 }, () =>
        postJson(gh.base, `/api/jobs/${job.job}/verify`, {}).then(async (res) => {
          if (res.status === 503) assert.equal((await res.json()).error.code, 'P-BUSY');
          else await res.arrayBuffer();
          return res.status;
        })));
      assert.ok(statuses.every((s) => s === 200 || s === 503), statuses.join(','));
      assert.ok(statuses.includes(503), 'the queue never filled');
      assert.ok(statuses.includes(200));
    } finally {
      await gh.stop();
    }
  });

  it('does not let stalled uploads hold the batch slots', async () => {
    const gh = await startGatehouse();
    const sockets = [await stalledUpload(gh.base), await stalledUpload(gh.base)];
    try {
      await sleep(200);
      const res = await postJson(gh.base, '/api/batch', { transactions: [VALID] });
      assert.equal(res.status, 200);
    } finally {
      for (const s of sockets) s.destroy();
      await gh.stop();
    }
  });

  it('keys the rate limit on the hop the trusted proxy added', async () => {
    const gh = await startGatehouse({ ALCAZAR_TRUST_PROXY: '1', ALCAZAR_RATE_CAPACITY: '3', ALCAZAR_RATE_REFILL: '1' });
    try {
      const statuses = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await fetch(`${gh.base}/api/health`, { headers: { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.9` } });
        await res.arrayBuffer();
        statuses.push(res.status);
      }
      assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
      assert.ok(statuses.slice(3).includes(429), statuses.join(','));
    } finally {
      await gh.stop();
    }
  });

  it('owns its work directory: private, or Gatehouse does not start', async () => {
    const shared = await mkdtemp(join(tmpdir(), 'alcazar-shared-'));
    try {
      await chmod(shared, 0o777);
      await mkdir(join(shared, 'job-of-another-program'));
      await assert.rejects(startGatehouse({}, { workDir: shared }), /must be a private directory/);
      assert.equal(existsSync(join(shared, 'job-of-another-program')), true, 'nothing deleted');
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
  });

  it('removes job directories (and raw card numbers) left by a crash', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'alcazar-orphan-'));
    const orphan = join(workDir, 'job-crashed');
    await mkdir(orphan);
    await writeFile(join(orphan, 'TXNIN.DAT'), '4111111111111111');
    const gh = await startGatehouse({}, { workDir });
    try {
      assert.equal(existsSync(orphan), false);
    } finally {
      await gh.stop();
    }
  });

  it('refuses request targets with a backslash', async () => {
    const gh = await startGatehouse();
    try {
      const url = new URL(gh.base);
      const status = await new Promise((resolve, reject) => {
        const socket = connect(Number(url.port), url.hostname, () => {
          socket.write(`GET /\\evil.example/api/health HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
        });
        let data = '';
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('end', () => resolve(data.split(' ')[1]));
        socket.on('error', reject);
      });
      assert.equal(status, '404');
    } finally {
      await gh.stop();
    }
  });

  it('shuts down promptly even with a stalled upload', async () => {
    const gh = await startGatehouse();
    const socket = await stalledUpload(gh.base);
    const started = Date.now();
    await gh.stop();
    socket.destroy();
    assert.ok(Date.now() - started < 6000, `shutdown took ${Date.now() - started} ms`);
  });
});

describe('Least-privilege keys for the legacy programs', { skip: SKIP_REASON }, () => {
  const keys = deriveKeys(Buffer.alloc(32, 0x5c));
  const run = async (name, stdin) => {
    const dir = await mkdtemp(join(tmpdir(), 'alcazar-keys-'));
    try {
      await writeFile(join(dir, 'LEDGER.DAT'), '');
      return await runLegacy(join(ROOT, 'build', 'bin', name), ['j-keys'], { cwd: dir, stdin, timeoutMs: 10_000, maxOutputBytes: 65_536 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  it('TXNGUARD runs with K-ledger and K-token', async () => {
    const result = await run('txnguard', keyLines(keys.ledger, keys.token));
    assert.equal(result.code, 0, result.stderr);
  });

  it('TXNGUARD refuses a single key (a master key sent as before)', async () => {
    const result = await run('txnguard', keyLines(keys.ledger));
    assert.equal(result.code, 12);
    assert.match(result.stderr, /64 lower-case hex digits on its own line/);
  });

  it('TXNGUARD refuses the same key for both purposes', async () => {
    const result = await run('txnguard', keyLines(keys.ledger, keys.ledger));
    assert.equal(result.code, 12);
    assert.match(result.stderr, /K-ledger and K-token must differ/);
  });

  it('TXNGUARD reads its batch on stdin, one record per line, and refuses a malformed stream', async () => {
    const record = `${'T-1'.padEnd(12)}${'20251020101500'}${'FR7630006000011234567890189'.padEnd(34)}${'DE89370400440532013000'.padEnd(34)}`
      + `${'125.00'.padEnd(18)}EUR${''.padEnd(19)}WEB${'Rent'.padEnd(40)}`.padEnd(200 - 94);
    assert.equal(record.length, 200);
    const keysThen = (text) => Buffer.concat([keyLines(keys.ledger, keys.token), Buffer.from(text, 'latin1')]);
    assert.equal((await run('txnguard', keysThen(`${record}\n`))).code, 0, 'one valid record');
    assert.equal((await run('txnguard', keysThen(`${record.slice(0, 100)}\n`))).code, 8, 'a short line refuses the batch');
    assert.equal((await run('txnguard', keysThen(`${'0123456789abcdef'.repeat(4)}\n${record}\n`))).code, 8, 'a stray third key line too');
    assert.equal((await run('txnguard', keysThen(`\n${record}\n`))).code, 8, 'an empty line too');
    const long = await run('txnguard', keysThen(`${record}X\n`));
    assert.equal(long.code, 8, 'an over-long line refuses the batch');
    assert.match(long.stderr, /every input line must be one 200-byte record/);
    assert.equal((await run('txnguard', keysThen(record))).code, 8, 'a record without its line feed refuses the batch');
  });

  it('LEDGERCK refuses to be handed K-token too', async () => {
    const result = await run('ledgerck', keyLines(keys.ledger, keys.token));
    assert.equal(result.code, 12);
    assert.match(result.stderr, /more than the keys this program may hold/);
  });

  it('TXNGUARD refuses a key line without its line feed', async () => {
    const result = await run('txnguard', keyLines(keys.ledger, keys.token).subarray(0, 129));
    assert.equal(result.code, 12);
  });

  it('LEDGERCK verifies with K-ledger alone', async () => {
    const result = await run('ledgerck', keyLines(keys.ledger));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^ALZ-LEDGER\|STATUS=OK\|ENTRIES=000000\|/);
  });
});

// Written from the ways people type card numbers, not from ALZPANSC's
// algorithm: the reference model mirrors that algorithm and could share
// its blind spots.
describe('TXNGUARD finds card numbers however they are typed', { skip: SKIP_REASON }, () => {
  let gh;
  before(async () => {
    gh = await startGatehouse();
  });
  after(() => gh.stop());

  const CARDS = [
    'card 4111 1111 1111 1111', '4111-1111-1111-1111', '4111.1111.1111.1111', '4111/1111/1111/1111',
    '4111111111111111', '4111 1111 1111 1111 123', 'card 4111 1111 1111 1111 12/28', '12/28 4111 1111 1111 1111',
    '4111-1111-1111-1111-1228', 'cvv 737 5105 1051 0510 5100', 'amex 3782 822463 10005', '6011 1111 1111 1117',
    'card4111 1111 1111 1111', '4111  1111 1111 1111', 'Ref 99 / 4111 1111 1111 1111', 'VISA4111111111111111',
    'PAN4111-1111-1111-1111', 'diners 3056 9309 0259 04', 'visa 4222 2222 2222 2', 'REF A12 4111 1111 1111 1111',
    'BE68 5390 0754 7034 4111 1111 1111 1111', 'jcb 3530 1113 3330 0000', 'dankort 5019 1234 5678 9013',
    'bancontact 6703 1234 5678 9012 1', 'borica 2205 1234 5678 9014', 'diners 3095 1234 5678 97',
  ];
  const ORDINARY = [
    'Invoice 2025-117', 'Inv 5234-567 05.10.2025 qty 12', 'Order 523456 2025-10-12', 'tel 06 12 34 56 78',
    'Refund DE89 3704 0044 0532 0130 00', 'DE08 2789 2536 2826 0240 19', 'RF18 5390 0754 7034', 'Total 1.234.567,89',
    'refund fr75 0001 4093 1234 5975 1277 407', 'DE89 4111 1111 1111 1111 11', 'SIRET 552 081 317 00018', 'SIRET 55208131700018',
    'IMEI 352099001761481',
  ];

  it('refuses every card number with E803 and lets ordinary memos through', async () => {
    const memos = [...CARDS, ...ORDINARY];
    const transactions = memos.map((memo, i) => ({ ...VALID, id: `M-${i + 1}`, memo }));
    const res = await postJson(gh.base, '/api/batch', { transactions });
    assert.equal(res.status, 200);
    const job = await res.json();
    const codes = new Map(job.rejections.map((r) => [r.id, r.code]));
    memos.forEach((memo, i) => {
      const expected = i < CARDS.length ? 'E803' : undefined;
      assert.equal(codes.get(`M-${i + 1}`), expected, `memo ${JSON.stringify(memo)}`);
    });
    // And no full card number in what Gatehouse returns.
    assert.ok(!JSON.stringify(job).includes('4111111111111111'));
  });
});

describe('Master key file', { skip: SKIP_REASON }, () => {
  it('is read as bytes, with or without a final newline, and refused when malformed or readable by others', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alcazar-keyfile-'));
    const file = join(dir, 'master.key');
    try {
      await writeFile(file, `${'5c'.repeat(32)}\n`, { mode: 0o600 });
      const gh = await startGatehouse({ ALCAZAR_KEY_FILE: file }, { workDir: join(dir, 'work') });
      try {
        const health = await (await fetch(`${gh.base}/api/health`)).json();
        assert.equal(health.keySource, 'file');
        assert.equal(health.selftest.status, 'pass');
      } finally {
        await gh.stop();
      }
      await writeFile(file, `${'5C'.repeat(32)}\n`);
      await assert.rejects(startGatehouse({ ALCAZAR_KEY_FILE: file }, { workDir: join(dir, 'work') }), /64 lower-case hex digits/);
      await writeFile(file, `${'5c'.repeat(32)}`);
      await chmod(file, 0o644);
      await assert.rejects(startGatehouse({ ALCAZAR_KEY_FILE: file }, { workDir: join(dir, 'work') }), /chmod 600/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reaches the hardened launcher from a secret mount outside the repository, and never from the job directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alcazar-secret-'));
    const secrets = join(dir, 'secrets');
    const work = join(dir, 'work');
    try {
      await mkdir(secrets, { mode: 0o700 });
      await writeFile(join(secrets, 'master.key'), `${'5c'.repeat(32)}\n`, { mode: 0o600 });
      const run = startHardened({ ALCAZAR_KEY_FILE: join(secrets, 'master.key'), ALCAZAR_WORK_DIR: work });
      try {
        const health = await (await fetch(`${await run.ready}api/health`)).json();
        assert.equal(health.keySource, 'file');
        assert.equal(health.selftest.status, 'pass');
      } finally {
        run.child.kill('SIGTERM');
        await run.closed;
      }
      // A key file that is not there stops the launcher before anything listens.
      await assert.rejects(startHardened({ ALCAZAR_KEY_FILE: join(secrets, 'absent.key'), ALCAZAR_WORK_DIR: work }).ready, /ALCAZAR_KEY_FILE/);
      // The job directory is the insider's territory.
      await writeFile(join(work, 'master.key'), `${'5c'.repeat(32)}\n`, { mode: 0o600 });
      await assert.rejects(startHardened({ ALCAZAR_KEY_FILE: join(work, 'master.key'), ALCAZAR_WORK_DIR: work }).ready,
        /"Gatehouse cannot start".*inside the job directory/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** `npm start`: the launcher that runs Gatehouse under the permission model. */
function startHardened(env) {
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'start-hardened.mjs')], {
    env: { ...process.env, ALCAZAR_HOST: '127.0.0.1', ALCAZAR_PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  const ready = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split('\n').find((l) => l.includes('"Gatehouse listening"'));
      if (line) resolve(JSON.parse(line).url);
    });
    closed.then((code) => reject(new Error(`the launcher exited with ${code}: ${stderr}`)));
  });
  return { child, ready, closed };
}

describe('A verification that cannot complete', { skip: SKIP_REASON }, () => {
  it('leaves the job "not verified", never its last "valid"', async () => {
    const work = await mkdtemp(join(tmpdir(), 'alcazar-unverified-'));
    const gh = await startGatehouse({}, { workDir: work });
    try {
      const res = await postJson(gh.base, '/api/batch', { transactions: [VALID] });
      const job = await res.json();
      assert.equal(job.ledger.verification.valid, true);
      // The job's directory, from outside: the ledger becomes unreadable.
      const [dir] = (await readdir(work)).filter((name) => name.startsWith('job-'));
      await rm(join(work, dir, 'LEDGER.DAT'));
      await mkdir(join(work, dir, 'LEDGER.DAT'));
      const verify = await postJson(gh.base, `/api/jobs/${job.job}/verify`, {});
      assert.ok(verify.status >= 500, `status ${verify.status}`);
      const after = await (await fetch(`${gh.base}/api/jobs/${job.job}`)).json();
      assert.deepEqual([after.ledger.verification.valid, after.ledger.verification.reason, after.ledger.verification.verifiedBy], [false, null, []]);
    } finally {
      await gh.stop();
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe('FRAUDSCAN report reconciliation', { skip: SKIP_REASON }, () => {
  const batch = [
    { ...VALID, id: 'PAY-1', from: 'FR7630006000011234567890189' },
    { ...VALID, id: 'PAY-2', from: 'GB29NWBK60161331926819', amount: '310.41' },
  ];
  const malformed = /FRAUDSCAN produced malformed output/;
  const mismatch = /FRAUDSCAN output does not match the accepted records/;
  function reportDifferentDigits(risk) {
    const expected = Math.log10(2);
    const chi2 = 2 * (1 / expected - 1);
    const half = chi2 / 2;
    Object.assign(risk.benford, {
      counts: [2, ...Array(8).fill(0)],
      observed: [1, ...Array(8).fill(0)],
      chi2,
      pValue: Math.exp(-half) * (1 + half + half ** 2 / 2 + half ** 3 / 6),
      mad: (2 * (1 - expected)) / 9,
    });
  }
  const cases = [
    ['reports a different first-digit distribution', reportDifferentDigits, malformed],
    ['reports an unsupported histogram scale', (risk) => { risk.amounts.histogram.log10Edges[1] = 0.125; }, mismatch],
    ['declares an inconsistent transfer count', (risk) => { risk.n += 5; }, malformed],
    ['flags a transfer but reports nothing flagged', (risk) => { risk.transactions[0].signals = ['ZSCORE']; }, malformed],
    ['scores an id that was never sent', (risk) => { risk.transactions[1].id = 'NOT-IN-BATCH'; }, mismatch],
    ['leaves a transfer out', (risk) => { risk.transactions.pop(); }, malformed],
    ['reports another amount range', (risk) => { risk.amounts.maxCents += 1; }, mismatch],
    ['changes the rounded amount median', (risk) => { risk.amounts.medianCents -= 1; }, malformed],
    ['changes the rounded median absolute deviation', (risk) => { risk.amounts.madCents -= 1; }, malformed],
  ];
  let work;
  let pipeline;
  before(async () => {
    work = await mkdtemp(join(tmpdir(), 'alcazar-risk-'));
    pipeline = new Pipeline({ config: loadConfig({ ALCAZAR_WORK_DIR: work }), masterKey: Buffer.alloc(32, 0x2a) });
  });
  after(() => rm(work, { recursive: true, force: true }));

  const runLying = (lie, transfers = batch) => {
    const real = pipeline.legacy.bind(pipeline);
    pipeline.legacy = async (name, args, dir, stdin) => {
      const result = await real(name, args, dir, stdin);
      if (name !== 'fraudscan' || !lie) return result;
      const risk = JSON.parse(result.stdout);
      lie(risk);
      return { ...result, stdout: JSON.stringify(risk) };
    };
    return pipeline.run(transfers, { validationMs: 0 }).finally(() => { pipeline.legacy = real; });
  };

  it('distinguishes impossible digit counts from a plausible but mismatched batch', async () => {
    // A median of 220 alone would allow a second leading 2, but the
    // reported MAD fixes the lower middle amount near 190. In the last
    // case [199.99, 250.01] and [200, 250] round to the same median and MAD.
    for (const [third, fourth, expected] of [
      ['150.00', '220.00', malformed], ['190.00', '250.00', malformed], ['199.99', '250.01', mismatch],
    ]) {
      const transfers = [...batch, { ...batch[0], id: 'PAY-3', amount: third },
        { ...batch[1], id: 'PAY-4', amount: fourth }];
      const alternate = transfers.map((row) => row.id === 'PAY-3' ? { ...row, amount: '200.00' } : row);
      if (expected === mismatch) alternate[3] = { ...alternate[3], amount: '250.00' };
      const { job } = await runLying(null, alternate);
      if (expected === mismatch) {
        const original = await runLying(null, transfers);
        assert.deepEqual(job.risk.amounts, original.job.risk.amounts);
        assert.notDeepEqual(job.risk.benford.counts, original.job.risk.benford.counts);
      }
      await assert.rejects(runLying((risk) => {
        risk.benford = job.risk.benford;
      }, transfers), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        expected.test(error.message));
    }
  });

  it('rejects altered IBAN masks even when the account tokens match', async () => {
    const { job } = await runLying(null);
    const check = (accepted) => pipeline.matchInput(batch, job.ledger.entries, accepted, [], { entries: batch.length });
    check(job.accepted);
    const short = [{ ...batch[0], from: 'FR' }, batch[1]];
    assert.throws(() => pipeline.matchInput(short, job.ledger.entries, job.accepted, [], { entries: short.length }),
      (error) => error instanceof HttpError && error.code === 'P-LEGACY');
    for (const field of ['fromMasked', 'toMasked']) {
      const accepted = structuredClone(job.accepted);
      const mask = accepted[0][field];
      accepted[0][field] = mask.slice(0, 4) + '0' + mask.slice(5);
      assert.throws(() => check(accepted), (error) => error instanceof HttpError && error.code === 'P-LEGACY');
    }
  });

  it('reconciles plausible medians and deviations with the four accepted transfers', async () => {
    const transfers = [...batch, { ...batch[0], id: 'PAY-3', amount: '150.00' },
      { ...batch[1], id: 'PAY-4', amount: '200.00' }];
    // With a 200.00 upper middle amount, lowering MAD by one cent
    // forces it below 200 and contradicts the reported leading digits.
    for (const [field, amount, expected] of [
      ['medianCents', '200.00', mismatch], ['madCents', '200.00', malformed], ['madCents', '201.00', mismatch],
    ]) {
      transfers[3].amount = amount;
      await assert.rejects(runLying((risk) => { risk.amounts[field] -= 1; }, transfers),
        (error) => error instanceof HttpError && error.code === 'P-LEGACY' && expected.test(error.message));
    }
  });

  it('is accepted when it tells the truth', async () => {
    const { job } = await runLying(null);
    assert.equal(job.risk.n, 2);
    assert.deepEqual([job.risk.amounts.medianCents, job.risk.amounts.madCents], [21771, 9271]);
  });
  it('matches memo entropy to the first longest token, including ties and empty memos', async () => {
    const transfers = [{ ...batch[0], memo: 'AAAA ABCD' }, { ...batch[1], memo: '' }];
    const { job } = await runLying(null, transfers);
    assert.deepEqual(job.risk.transactions.map((t) => t.entropy), [0, null]);
    for (const [index, entropy] of [[0, 2], [0, null], [1, 0]]) {
      await assert.rejects(runLying((risk) => {
        risk.transactions[index].entropy = entropy;
      }, transfers), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        mismatch.test(error.message));
    }
  });

  it('accepts fractional entropy and a qualifying token after a shorter word', async () => {
    const transfers = [{ ...batch[0], memo: 'ABBAA' }, { ...batch[1], memo: 'note ABCDEFGHIJKLMNOPQRST' }];
    const { job } = await runLying(null, transfers);
    assert.deepEqual(job.risk.transactions.map((t) => t.entropy), [0.970951, 4.321928]);
    assert.deepEqual(job.risk.transactions.map((t) => t.signals.includes('ENTROPY')), [false, true]);
  });

  it('rejects a report that raises either v1 threshold to suppress an entropy alert', async () => {
    const transfers = [{ ...batch[0], memo: 'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP' }];
    const { job } = await runLying(null, transfers);
    assert.equal(job.risk.transactions[0].entropy, 4);
    assert.deepEqual(job.risk.transactions[0].signals, ['ENTROPY']);
    for (const change of [{ entropyMinLength: 33 }, { entropyBits: 4.5 }]) {
      await assert.rejects(runLying((risk) => {
        Object.assign(risk.thresholds, change);
        Object.assign(risk.transactions[0], { signals: [], score: 0 });
        risk.flagged = 0;
      }, transfers), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        mismatch.test(error.message));
    }
  });

  it('checks the inclusive velocity window by sender even for unordered transfers', async () => {
    const times = ['001000', '000000', '000300', '000300', '000500', '001301'];
    const transfers = times.map((time, i) => ({ ...batch[0], id: `V-${i}`, timestamp: `20251020${time}` }));
    transfers.push({ ...batch[1], timestamp: '20251020000300' });
    const { job } = await runLying(null, transfers);
    assert.deepEqual(job.risk.transactions.map((t) => t.signals.includes('VELOCITY')),
      [true, true, true, true, true, false, false]);
    for (const index of [5, 6]) {
      await assert.rejects(runLying((risk) => {
        risk.transactions[1].signals = [];
        risk.transactions[1].score = 0;
        risk.transactions[index].signals = ['VELOCITY'];
        risk.transactions[index].score = 20;
      }, transfers), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        mismatch.test(error.message));
    }
  });

  it('keeps overlapping velocity windows across a UTC day boundary', async () => {
    const times = ['20251019235500', '20251019235800', '20251020000000', '20251020000200',
      '20251020000500', '20251020000800', '20251020001801'];
    const transfers = times.map((timestamp, i) => ({ ...batch[0], id: `D-${i}`, timestamp }));
    const { job } = await runLying(null, transfers);
    assert.deepEqual(job.risk.transactions.map((t) => t.signals.includes('VELOCITY')),
      [true, true, true, true, true, true, false]);
  });

  it('checks structuring by sender using each transfer’s own currency band', async () => {
    const transfers = [
      { ...batch[0], amount: '9000.00' },
      { ...batch[1], amount: '9999.99' },
      { ...batch[0], id: 'PAY-3', amount: '99999.99', currency: 'SEK' },
      { ...batch[0], id: 'PAY-4', amount: '10000.00' },
    ];
    const { job } = await runLying(null, transfers);
    assert.deepEqual(job.risk.transactions.map((t) => t.signals.includes('STRUCTURING')), [true, false, true, false]);
    // Move the signal to the other sender without changing the report totals.
    await assert.rejects(runLying((risk) => {
      for (const [i, score] of [[0, 0], [1, 30]]) {
        risk.transactions[i].signals = score ? ['STRUCTURING'] : [];
        risk.transactions[i].score = score;
      }
    }, transfers), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
      mismatch.test(error.message));
  });

  it('reconciles all populated histogram bins with the input amounts', async () => {
    const transfers = [...batch, { ...batch[0], id: 'PAY-3', amount: '180.00' },
      { ...batch[0], id: 'PAY-4', amount: '230.00' }, { ...batch[1], id: 'PAY-5', amount: '240.00' }];
    // Moving 180 into the first bin leaves only two amounts within
    // 50 of the median (230). With two more payments the MAD is 20,
    // and replacing 180 with 150 would preserve it and the leading digits.
    const extended = [...transfers, { ...batch[0], id: 'PAY-6', amount: '210.00' },
      { ...batch[1], id: 'PAY-7', amount: '250.00' }];
    for (const [rows, expected] of [[transfers, malformed], [extended, mismatch]]) {
      const { job } = await runLying(null, rows);
      assert.equal(job.risk.n, rows.length);
      await assert.rejects(runLying((risk) => {
        const counts = risk.amounts.histogram.counts;
        const first = counts.findIndex((bin) => bin > 0);
        assert.equal(counts[first], 1);
        assert.equal(counts[first + 1], rows.length - 1);
        counts[first]++;
        counts[first + 1]--;
      }, rows), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        expected.test(error.message));
    }
  });

  it('accepts the native histogram at exact edges and both saturation bounds', async () => {
    const amounts = [['0.01', 'EUR'], ['10.00', 'EUR'], ['100.00', 'EUR'], ['4000000.00', 'SEK']];
    const transfers = amounts.map(([amount, currency], index) => ({
      ...batch[0], id: `EDGE-${index}`, amount, currency,
    }));
    const { job } = await runLying(null, transfers);
    const { log10Edges, counts } = job.risk.amounts.histogram;
    assert.equal(job.risk.n, amounts.length);
    assert.deepEqual(log10Edges, Array.from({ length: 27 }, (_, index) => index / 4));
    assert.deepEqual(counts.map((count, index) => count ? index : -1).filter((index) => index >= 0),
      [0, 4, 8, 25]);
  });

  for (const [name, lie, message] of cases) {
    it(`is refused when it ${name}`, async () => {
      await assert.rejects(runLying(lie), (error) => error instanceof HttpError && error.code === 'P-LEGACY' &&
        message.test(error.message));
    });
  }
});

describe('A write that only fails at CLOSE (HARDENING 17)', { skip: process.platform === 'win32' ? 'no ulimit' : SKIP_REASON }, () => {
  it('is never a sealed job: no seal on stdout, and a failing return code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alcazar-fsize-'));
    try {
      const keys = deriveKeys(Buffer.alloc(32, 0x17));
      const batch = Array.from({ length: 200 }, (_, i) => ({ ...VALID, id: `F-${i + 1}`, from: 'FR7630006000011234567890189' }));
      // A file-size limit far below the batch's ledger (200 entries of 313 bytes).
      const result = spawnSync('/bin/sh', ['-c', 'ulimit -f 16 && exec "$0" "$1"', join(ROOT, 'build', 'bin', 'txnguard'), 'j-fsize'], {
        cwd: dir,
        input: Buffer.concat([keyLines(keys.ledger, keys.token), txnInLines(batch)]),
        encoding: 'latin1',
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      });
      assert.doesNotMatch(result.stdout, /ALZ-SEAL/);
      // 16, the I/O error code — or the kernel's SIGXFSZ, where it is not ignored.
      assert.ok(result.status === 16 || result.signal === 'SIGXFSZ', `return code ${result.status}, signal ${result.signal}: ${result.stderr}`);
      if (result.status === 16) assert.match(result.stderr, /write error/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
