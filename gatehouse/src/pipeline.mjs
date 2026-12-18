// SPDX-License-Identifier: Apache-2.0
// One batch job: Gatehouse → TXNGUARD (COBOL) → FRAUDSCAN (Fortran) → Seal
// verification (LEDGERCK + Node/OpenSSL + anchor).

import { createHmac, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { anchorSigner, signAnchor } from './anchor.mjs';
import { HttpError } from './http.mjs';
import { deriveKeys, genesisMac, keyLines, tamperLedger, tamperRecord, trimRecords, verifyLedger } from './ledger.mjs';
import { reasonText } from './messages.mjs';
import {
  RecordError, parseAccepted, parseLedger, parseLedgerck, parseRejected, parseRisk, parseSeal, parseSummary, txnInLines,
} from './records.mjs';
import { Gate } from './gate.mjs';
import { runLegacy } from './runner.mjs';

/** A file the job should have; missing reads as empty (the verifiers then say what is gone). */
async function readJobFile(dir, name) {
  try {
    return await readFile(join(dir, name), 'latin1');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

/** ALZMASK "I" keeps the first and last four characters of an accepted IBAN. */
function maskedIban(iban) {
  if (iban.length < 15 || iban.length > 34) return null;
  return iban.slice(0, 4) + '*'.repeat(iban.length - 8) + iban.slice(-4);
}

/** ALZMASK "P": the last 4 digits, and the BIN (first 6) too from 15 digits up. */
function maskedPan(pan) {
  if (!pan) return null;
  const head = pan.length >= 15 ? 6 : 0;
  return pan.slice(0, head) + '*'.repeat(pan.length - head - 4) + pan.slice(-4);
}

/** Cents of a submitted amount, as ALZAMNT reads an accepted one (else null). */
function submittedCents(amount) {
  const m = /^\+?(\d+)(?:\.(\d{1,2}))? *$/.exec(amount);
  return m ? String(BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))) : null;
}

/** Middle of a sorted array, or zero when there are no accepted amounts. */
function medianOfSorted(values) {
  if (values.length === 0) return 0;
  const high = Math.floor(values.length / 2);
  return values.length % 2 ? values[high] : (values[high - 1] + values[high]) / 2;
}

/** Compare cumulative counts at each interior edge, allowing log10 roundoff on the edge. */
function histogramMatches(histogram, sortedCents) {
  const { log10Edges, counts } = histogram;
  // FRAUDSCAN v1 emits 26 quarter-decade bins on a fixed scale starting at zero.
  if (counts.length !== 26 || log10Edges.some((edge, index) => edge !== index / 4)) return false;
  const logs = sortedCents.map((amount) => Math.log10(amount / 100));
  const tolerance = 1e-12;
  let below = 0;
  let through = 0;
  let reported = 0;
  for (let bin = 0; bin < counts.length - 1; bin++) {
    reported += counts[bin];
    const edge = log10Edges[bin + 1];
    while (below < logs.length && logs[below] < edge - tolerance) below++;
    while (through < logs.length && logs[through] <= edge + tolerance) through++;
    if (reported < below || reported > through) return false;
  }
  return reported + counts.at(-1) === sortedCents.length;
}

/** FRAUDSCAN v1 counts qualifying transfers per sender, across currency-specific bands. */
function structuringMatches(risk, accepted) {
  const bands = new Map(risk.thresholds.structuring.map((band) => [band.currency, band]));
  if (bands.size !== risk.thresholds.structuring.length) return false;
  const counts = new Map();
  const qualifies = accepted.map(({ currency, amountCents, fromToken }) => {
    const band = bands.get(currency);
    const cents = Number(amountCents);
    if (!band || cents < band.lowCents || cents >= band.highCents) return false;
    counts.set(fromToken, (counts.get(fromToken) ?? 0) + 1);
    return true;
  });
  return accepted.every(({ fromToken }, i) =>
    risk.transactions[i].signals.includes('STRUCTURING') === (qualifies[i] && counts.get(fromToken) >= 2));
}

/** FRAUDSCAN flags every member of any qualifying window, including both endpoints. */
function velocityMatches(risk, accepted) {
  const { velocityCount, velocityWindowS } = risk.thresholds;
  if (velocityCount < 1 || velocityWindowS < 1) return false;
  const bySender = new Map();
  for (const [index, { fromToken, timestamp }] of accepted.entries()) {
    const iso = timestamp.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6Z');
    const seconds = Date.parse(iso) / 1000;
    if (!Number.isFinite(seconds)) return false;
    if (!bySender.has(fromToken)) bySender.set(fromToken, []);
    bySender.get(fromToken).push({ index, seconds });
  }

  const flagged = new Set();
  for (const rows of bySender.values()) {
    rows.sort((a, b) => a.seconds - b.seconds);
    let start = 0;
    let markedUntil = 0;
    for (let end = 0; end < rows.length; end++) {
      while (rows[end].seconds - rows[start].seconds > velocityWindowS) start++;
      if (end - start + 1 < velocityCount) continue;
      // Overlapping windows only need to mark the new suffix.
      for (let j = Math.max(start, markedUntil); j <= end; j++) flagged.add(rows[j].index);
      markedUntil = end + 1;
    }
  }
  return risk.transactions.every((t, i) => t.signals.includes('VELOCITY') === flagged.has(i));
}

/** FRAUDSCAN v1 measures the first longest space-delimited token and prints six decimals. */
function memoMatches({ entropy, signals }, memo, { entropyBits, entropyMinLength }) {
  let token = '';
  for (const word of memo.split(' ')) {
    if (word.length > token.length) token = word;
  }
  if (!token) return entropy === null && !signals.includes('ENTROPY');
  if (entropy === null) return false;
  const counts = new Map();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / token.length;
    bits -= p * Math.log2(p);
  }
  if (Math.abs(bits - entropy) > 0.0000005 + 1e-12) return false;
  return signals.includes('ENTROPY') === (token.length >= entropyMinLength && bits >= entropyBits);
}

/** Reconcile the report's counts, transfer order and amount summary with TXNGUARD output. */
function riskMatches(risk, accepted) {
  // FRAUDSCAN v1 fixes both cutoffs. The report cannot choose its own alert policy.
  if (risk.thresholds.entropyBits !== 4 || risk.thresholds.entropyMinLength !== 20) return false;
  // At most 15 digits of cents: exact as numbers.
  const cents = accepted.map((record) => Number(record.amountCents)).sort((a, b) => a - b);
  const firstDigits = Array(9).fill(0);
  for (const record of accepted) {
    const digit = Number(record.amountCents[0]);
    if (digit < 1 || digit > 9) return false;
    firstDigits[digit - 1]++;
  }
  const median = medianOfSorted(cents);
  const deviations = cents.map((amount) => Math.abs(amount - median)).sort((a, b) => a - b);
  return risk.n === accepted.length && risk.transactions.length === accepted.length &&
    risk.transactions.every((t, i) => t.id === accepted[i].id &&
      memoMatches(t, accepted[i].memo, risk.thresholds)) &&
    risk.flagged === risk.transactions.filter((t) => t.signals.length > 0).length &&
    risk.benford.n === risk.n && risk.benford.counts.every((count, i) => count === firstDigits[i]) &&
    structuringMatches(risk, accepted) && velocityMatches(risk, accepted) &&
    histogramMatches(risk.amounts.histogram, cents) &&
    risk.amounts.minCents === (cents[0] ?? 0) &&
    risk.amounts.maxCents === (cents.at(-1) ?? 0) &&
    risk.amounts.medianCents === Math.round(median) &&
    risk.amounts.madCents === Math.round(medianOfSorted(deviations));
}

export class Pipeline {
  /**
   * @param {{ config: ReturnType<import('./config.mjs').loadConfig>, masterKey: Buffer, log?: (level: string, message: string, fields: object) => void }} options
   */
  constructor({ config, masterKey, log = () => {} }) {
    this.config = config;
    this.log = log;
    // Least privilege: the master key stays here (and is wiped by the
    // caller); each legacy program reads only the sub-keys it needs from
    // stdin — TXNGUARD seals and pseudonymises, LEDGERCK only verifies.
    this.keys = deriveKeys(masterKey);
    // Signs each job's anchor: auditors get its public key, never K_ledger alone.
    this.signer = anchorSigner(masterKey);
    this.guardKeys = keyLines(this.keys.ledger, this.keys.token);
    this.checkKeys = keyLines(this.keys.ledger);
    this.gate = new Gate(config.limits.maxProcesses, config.limits.processQueue);
  }

  bin(name) {
    return join(this.config.binDir, name);
  }

  async legacy(name, args, dir, stdin) {
    const { jobTimeoutMs, maxOutputBytes } = this.config.limits;
    const result = await this.gate.run(async () => {
      try {
        return await runLegacy(this.bin(name), args, { cwd: dir, stdin, timeoutMs: jobTimeoutMs, maxOutputBytes });
      } catch {
        throw new HttpError(502, 'P-LEGACY', `${name} could not be started`);
      }
    });
    if (result.timedOut) throw new HttpError(504, 'P-TIMEOUT', `${name} exceeded ${jobTimeoutMs} ms`);
    if (result.outputLimitExceeded) throw new HttpError(502, 'P-LEGACY', `${name} exceeded ${maxOutputBytes} bytes of output`);
    return result;
  }

  /**
   * @param {Array<Record<string, string>>} transactions  validated by schema.mjs
   * @param {{ validationMs: number }} timings
   */
  async run(transactions, { validationMs }) {
    const jobId = `j-${randomBytes(12).toString('hex')}`;
    const dir = await mkdtemp(join(this.config.workDir, 'job-'));
    try {
      return await this.execute(jobId, dir, transactions, validationMs);
    } catch (error) {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (cleanupError) {
        this.log('warn', 'could not remove a failed job directory', { code: cleanupError.code });
      }
      throw error;
    }
  }

  async execute(jobId, dir, transactions, validationMs) {
    const stages = [];
    const started = performance.now();
    // TXNGUARD reads the batch on stdin, right after its keys.
    const input = Buffer.concat([this.guardKeys, txnInLines(transactions)]);
    stages.push({
      name: 'gatehouse',
      status: 'ok',
      ms: Math.round(validationMs + performance.now() - started),
      detail: { in: transactions.length },
    });

    let guard;
    try {
      guard = await this.legacy('txnguard', [jobId], dir, input);
    } finally {
      input.fill(0);
    }
    if (guard.code !== 0 && guard.code !== 4) {
      throw new HttpError(502, 'P-LEGACY', 'TXNGUARD failed', { legacyRc: guard.code });
    }

    // Every sealed file is read once: these bytes are parsed, scored,
    // verified and shown — nothing reads the job directory again in between.
    // The anchor comes from TXNGUARD's stdout, a pipe only Gatehouse holds.
    let seal;
    let files;
    let summary;
    let accepted;
    let rejected;
    let entries;
    try {
      seal = parseSeal(guard.stdout);
      files = {
        ledger: await readFile(join(dir, 'LEDGER.DAT'), 'latin1'),
        accepted: await readFile(join(dir, 'ACCEPTED.DAT'), 'latin1'),
        rejected: await readFile(join(dir, 'REJECTED.DAT'), 'latin1'),
      };
      summary = parseSummary(await readFile(join(dir, 'SUMMARY.DAT'), 'latin1'), guard.code);
      accepted = parseAccepted(files.accepted);
      rejected = parseRejected(files.rejected);
      entries = parseLedger(files.ledger);
    } catch (error) {
      if (error instanceof RecordError) throw new HttpError(502, 'P-LEGACY', 'TXNGUARD produced malformed output');
      throw error;
    }
    // Totals are recomputed from the accepted records — the bytes that are
    // verified — and SUMMARY.DAT, which nothing seals, must agree with them.
    const totalsByCurrency = Object.create(null);
    for (const record of accepted) {
      totalsByCurrency[record.currency] = String(BigInt(totalsByCurrency[record.currency] ?? '0') + BigInt(record.amountCents));
    }
    const sameTotals = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((ccy) => a[ccy] === b[ccy]);
    if (summary.job !== jobId || summary.records !== transactions.length || summary.accepted !== accepted.length ||
        summary.rejected !== rejected.length || summary.ledgerEntries !== seal.entries || summary.ledgerHead !== seal.head ||
        !sameTotals(totalsByCurrency, summary.totalsByCurrency)) {
      throw new HttpError(502, 'P-LEGACY', 'TXNGUARD output is inconsistent');
    }
    this.matchInput(transactions, entries, accepted, rejected, seal);
    stages.push({
      name: 'txnguard',
      status: rejected.length ? 'warn' : 'ok',
      ms: guard.ms,
      rc: guard.code,
      detail: { records: summary.records, accepted: accepted.length, rejected: rejected.length },
    });

    // FRAUDSCAN scores exactly these bytes: piped in, its report piped out.
    const scan = await this.legacy('fraudscan', ['-', '-'], dir, Buffer.from(files.accepted, 'latin1'));
    if (scan.code !== 0) throw new HttpError(502, 'P-LEGACY', 'FRAUDSCAN failed', { legacyRc: scan.code });
    let risk;
    try {
      risk = parseRisk(scan.stdout);
    } catch (error) {
      if (error instanceof RecordError) throw new HttpError(502, 'P-LEGACY', 'FRAUDSCAN produced malformed output');
      throw error;
    }
    if (!riskMatches(risk, accepted)) throw new HttpError(502, 'P-LEGACY', 'FRAUDSCAN output does not match the accepted records');
    stages.push({
      name: 'fraudscan',
      status: risk.flagged ? 'warn' : 'ok',
      ms: scan.ms,
      rc: scan.code,
      detail: { scored: risk.n, flagged: risk.flagged },
    });

    const state = { jobId, dir, anchor: { entries: seal.entries, head: seal.head } };
    const verification = await this.verify(state, files);
    // What TXNGUARD reported through its pipe, signed — whatever the files say.
    const anchor = signAnchor(this.signer, { job: jobId, entries: seal.entries, head: seal.head, sealedAt: new Date().toISOString() });
    if (this.config.evidenceDir) await this.exportEvidence(jobId, files, anchor);
    stages.push({
      name: 'seal',
      status: verification.valid ? 'ok' : 'error',
      ms: verification.ms,
      detail: { entries: verification.entries, verifiers: verification.verifiedBy.length },
    });

    const job = {
      job: jobId,
      createdAt: new Date().toISOString(),
      expiresAt: '',
      stages,
      summary: {
        received: transactions.length,
        accepted: accepted.length,
        rejected: rejected.length,
        flagged: risk.flagged,
        totalsByCurrency,
      },
      // Gatehouse joins rejections to the submitted ids by line number;
      // legacyId is TXNGUARD's sanitized copy.
      rejections: rejected.map((r) => ({
        line: r.line,
        id: transactions[r.line - 1]?.id ?? r.legacyId,
        legacyId: r.legacyId,
        code: r.code,
        field: r.field,
        detail: r.detail,
        message: reasonText(r.code),
      })),
      accepted,
      risk,
      ledger: {
        algorithm: 'HMAC-SHA256',
        genesis: genesisMac(this.keys.ledger, jobId),
        head: seal.head,
        anchor,
        entries,
        verification,
      },
    };
    return { job, state };
  }

  /**
   * Durable evidence (ALCAZAR_EVIDENCE_DIR): the sealed bytes just verified
   * and the signed anchor, each written once — never overwritten — and left
   * read-only. Only WORM or object-lock storage under that directory makes
   * it more than a promise: Gatehouse itself can only refrain from changing it.
   */
  async exportEvidence(jobId, files, anchor) {
    const out = join(this.config.evidenceDir, jobId);
    try {
      await mkdir(out, { mode: 0o700 });
      const write = (name, data) => writeFile(join(out, name), data, { flag: 'wx', mode: 0o400 });
      await write('LEDGER.DAT', Buffer.from(files.ledger, 'latin1'));
      await write('ACCEPTED.DAT', Buffer.from(files.accepted, 'latin1'));
      await write('REJECTED.DAT', Buffer.from(files.rejected, 'latin1'));
      await write('ANCHOR.json', `${JSON.stringify(anchor, null, 2)}\n`);
      await chmod(out, 0o500);
    } catch {
      throw new HttpError(503, 'P-EVIDENCE', 'The evidence of this job could not be written');
    }
  }

  /**
   * What TXNGUARD sealed must be what Gatehouse sent: one ledger entry per
   * submitted transfer, in order, and every accepted record equal to its
   * transfer field by field, the account tokens recomputed with K_token. An
   * input file altered under TXNGUARD's feet — or a TXNGUARD that altered a
   * transfer — cannot pass.
   */
  matchInput(transactions, entries, accepted, rejected, seal) {
    const fail = () => {
      throw new HttpError(502, 'P-LEGACY', 'TXNGUARD output does not match the submitted batch');
    };
    if (seal.entries !== transactions.length || entries.length !== transactions.length ||
        accepted.length + rejected.length !== transactions.length) fail();
    let a = 0;
    let r = 0;
    entries.forEach((entry, index) => {
      const t = transactions[index];
      if (entry.seq !== index + 1) fail();
      if (entry.type === 'A') {
        const record = accepted[a];
        a += 1;
        if (!record || record.id !== t.id.trimEnd() || record.timestamp !== t.timestamp ||
            record.amountCents !== submittedCents(t.amount) || record.currency !== t.currency || record.channel !== t.channel ||
            record.memo !== (t.memo ?? '').trimEnd() || record.panMasked !== maskedPan(t.pan ?? '') ||
            record.fromMasked !== maskedIban(t.from) || record.toMasked !== maskedIban(t.to) ||
            record.fromToken !== this.token(t.from) || record.toToken !== this.token(t.to)) {
          fail();
        }
      } else {
        const record = rejected[r];
        r += 1;
        if (!record || record.line !== index + 1) fail();
      }
    });
  }

  /**
   * Verify a job's ledger — the chain and every ACCEPTED / REJECTED record
   * it seals — three ways: LEDGERCK (COBOL + Fortran HMAC), an independent
   * Node.js / OpenSSL implementation, and the anchor (entry count and head
   * MAC recorded when the job was sealed).
   *
   * Node verifies `files` when given — the bytes the caller parsed and will
   * show — and the job's files as they are now otherwise. LEDGERCK reads the
   * job directory itself. If the files change in between, the two verdicts
   * are about different bytes and cannot agree on "valid" (that would take
   * a second valid ledger with the same head, i.e. a forged MAC): the result
   * is then "broken", never "valid".
   */
  async verify(state, files = null) {
    const started = performance.now();
    const current = files ?? {
      ledger: await readJobFile(state.dir, 'LEDGER.DAT'),
      accepted: await readJobFile(state.dir, 'ACCEPTED.DAT'),
      rejected: await readJobFile(state.dir, 'REJECTED.DAT'),
    };
    const check = await this.legacy('ledgerck', [state.jobId], state.dir, this.checkKeys);
    if (check.code !== 0 && check.code !== 4) {
      throw new HttpError(502, 'P-LEGACY', 'LEDGERCK failed', { legacyRc: check.code });
    }
    let cobol;
    try {
      cobol = parseLedgerck(check.stdout);
    } catch {
      throw new HttpError(502, 'P-LEGACY', 'LEDGERCK produced malformed output');
    }
    const node = verifyLedger(current.ledger, this.keys.ledger, state.jobId, current);
    const agree = cobol.valid === node.valid && cobol.entries === node.entries && cobol.reason === node.reason &&
      cobol.brokenAt === node.brokenAt && cobol.head === node.head;
    if (!agree) {
      // Two independent implementations disagree: never report "valid".
      return { valid: false, entries: Math.min(cobol.entries, node.entries), head: null, brokenAt: cobol.brokenAt ?? node.brokenAt ?? 1,
        reason: cobol.reason ?? node.reason ?? 'FORMAT', verifiedBy: [], ms: Math.round(performance.now() - started) };
    }
    let result = { ...cobol, verifiedBy: ['cobol-fortran', 'node-openssl'] };
    if (result.valid) {
      if (result.entries !== state.anchor.entries || result.head !== state.anchor.head) {
        // A valid but shorter chain: entries were cut off the end. Only the
        // anchor kept outside the ledger file can reveal it.
        result = { valid: false, entries: result.entries, head: null, brokenAt: Math.min(result.entries, state.anchor.entries) + 1,
          reason: 'HEAD-MISMATCH', verifiedBy: ['anchor'] };
      } else {
        result.verifiedBy.push('anchor');
      }
    }
    return { ...result, ms: Math.round(performance.now() - started) };
  }

  /**
   * Demo only: rewrite the job's files as an insider would — the ledger
   * itself, or (mode "record") the decision record behind an entry.
   */
  async tamper(state, seq, mode) {
    const write = (name, text) => writeFile(join(state.dir, name), text, { encoding: 'latin1', mode: 0o600 });
    const ledgerText = await readJobFile(state.dir, 'LEDGER.DAT');
    const records = { accepted: await readJobFile(state.dir, 'ACCEPTED.DAT'), rejected: await readJobFile(state.dir, 'REJECTED.DAT') };
    if (mode === 'record') {
      const changed = tamperRecord(ledgerText, records, seq);
      await write(changed.file, changed.text);
      return { entries: parseLedger(ledgerText), file: changed.file, before: changed.before, after: changed.after };
    }
    const changed = tamperLedger(ledgerText, seq, mode);
    await write('LEDGER.DAT', changed.text);
    if (mode === 'truncate') {
      // The records go too: what is left is a valid, shorter ledger.
      const trimmed = trimRecords(changed.text, records);
      await write('ACCEPTED.DAT', trimmed.accepted);
      await write('REJECTED.DAT', trimmed.rejected);
    }
    return { entries: parseLedger(changed.text), file: 'LEDGER.DAT', before: changed.before, after: changed.after };
  }

  /** Overwrite the key material held by this pipeline (on shutdown). */
  wipe() {
    this.guardKeys.fill(0);
    this.checkKeys.fill(0);
    this.keys.ledger.fill(0);
    this.keys.token.fill(0);
  }

  /** The pseudonymous token TXNGUARD derives for an IBAN (used by the self-test). */
  token(iban) {
    return createHmac('sha256', this.keys.token).update(iban, 'latin1').digest('hex').slice(0, 16);
  }
}
