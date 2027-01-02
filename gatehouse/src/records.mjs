// SPDX-License-Identifier: Apache-2.0
// Fixed-width record formats shared with the COBOL / Fortran core
// (docs/ARCHITECTURE.md, section 2). Writers pad exactly; readers are strict
// and treat anything unexpected as an error: the legacy outputs are parsed
// as untrusted data too.

export const TXNIN_LENGTH = 200;
// Sealed outputs: fixed-length records, each followed by a line feed.
export const ACCEPTED_LENGTH = 206;
export const REJECTED_LENGTH = 64;
// Ledger format v2: MAC = HMAC(K_ledger, first 247 bytes), RECORD-MAC and
// PREV-MAC included.
export const LEDGER_LENGTH = 312;
export const LEDGER_MAC_INPUT = 247;

const MAX_BATCH_RECORDS = 1000; // TXNGUARD WS-MAX-RECORDS and FRAUDSCAN MAX_TXN

const TXNIN_LAYOUT = [
  ['id', 12],
  ['timestamp', 14],
  ['from', 34],
  ['to', 34],
  ['amount', 18],
  ['currency', 3],
  ['pan', 19],
  ['channel', 3],
  ['memo', 40],
];

/** One 200-byte TXNIN record. Fields were validated by schema.mjs. */
export function txnInRecord(txn) {
  let record = '';
  for (const [name, width] of TXNIN_LAYOUT) {
    const value = txn[name] ?? '';
    if (value.length > width || !/^[\x20-\x7e]*$/.test(value)) {
      throw new Error(`field ${name} does not fit the record`);
    }
    record += value.padEnd(width, ' ');
  }
  return record.padEnd(TXNIN_LENGTH, ' ');
}

/**
 * The batch as TXNGUARD reads it on stdin, after its keys: one 200-byte
 * record per line. It never becomes a file: raw card numbers stay off the
 * disk, and no input sits in the job directory for anyone to rewrite.
 */
export function txnInLines(transactions) {
  return Buffer.from(transactions.map((txn) => `${txnInRecord(txn)}\n`).join(''), 'latin1');
}

export class RecordError extends Error {}

/**
 * Cut a file into fixed-length records that each end in a line feed,
 * exactly as LEDGERCK reads it: a short or unterminated chunk is kept, with
 * `complete: false`, so a verifier can say where the file breaks.
 * @returns {{ data: string, complete: boolean }[]}
 */
export function fixedRecords(text, length) {
  const out = [];
  for (let at = 0; at < text.length; at += length + 1) {
    const chunk = text.slice(at, at + length + 1);
    out.push({ data: chunk.slice(0, length), complete: chunk.length === length + 1 && chunk.endsWith('\n') });
  }
  return out;
}

function strictRecords(text, length, what) {
  return fixedRecords(text, length).map(({ data, complete }) => {
    if (!complete || !/^[\x20-\x7e]*$/.test(data)) throw new RecordError(`bad ${what} record`);
    return data;
  });
}

function lines(text) {
  if (text === '') return [];
  if (!text.endsWith('\n')) throw new RecordError('missing final newline');
  return text.slice(0, -1).split('\n');
}

function field(line, start, length) {
  return line.slice(start, start + length);
}

function requirePattern(value, pattern, what) {
  if (!pattern.test(value)) throw new RecordError(`bad ${what}`);
  return value;
}

/** ALZDATE rejects impossible calendar dates and 24:00 even when Date.parse rolls them forward. */
function acceptedTimestamp(value) {
  requirePattern(value, /^\d{14}$/, 'timestamp');
  const iso = value.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6.000Z');
  const instant = new Date(iso);
  if (value.slice(0, 4) < '1601' || !Number.isFinite(instant.getTime()) || instant.toISOString() !== iso) {
    throw new RecordError('bad accepted timestamp');
  }
  return value;
}

// ALZIBAN accepts 15–34 characters. ALZMASK keeps only the first and last four.
function maskedAccount(value) {
  return requirePattern(value.trimEnd(), /^[A-Z]{2}\d{2}\*{7,26}[A-Z0-9]{4}$/, 'masked account');
}

/** ACCEPTED.DAT: 206-byte records. */
export function parseAccepted(text) {
  return strictRecords(text, ACCEPTED_LENGTH, 'accepted').map((line) => {
    const amount = BigInt(requirePattern(field(line, 126, 15), /^\d{15}$/, 'amount'));
    if (amount === 0n) throw new RecordError('zero amount in accepted record');
    const pan = field(line, 147, 19).trimEnd();
    // ALZMASK exposes the final four digits and, only from length 15, the first six.
    if (pan) requirePattern(pan, /^(?:\*{8,10}|\d{6}\*{5,9})\d{4}$/, 'masked card');
    return {
      id: requirePattern(field(line, 0, 12).trimEnd(), /^[A-Z0-9-]{1,12}$/, 'id'),
      timestamp: acceptedTimestamp(field(line, 12, 14)),
      fromToken: requirePattern(field(line, 26, 16), /^[0-9a-f]{16}$/, 'token'),
      toToken: requirePattern(field(line, 42, 16), /^[0-9a-f]{16}$/, 'token'),
      fromMasked: maskedAccount(field(line, 58, 34)),
      toMasked: maskedAccount(field(line, 92, 34)),
      amountCents: String(amount),
      currency: requirePattern(field(line, 141, 3), /^[A-Z]{3}$/, 'currency'),
      channel: requirePattern(field(line, 144, 3), /^(?:ATM|WEB|POS|BRN|MOB|API)$/, 'channel'),
      panMasked: pan || null,
      memo: field(line, 166, 40).trimEnd(),
    };
  });
}

/** REJECTED.DAT: 64-byte records. */
export function parseRejected(text) {
  let previous = 0;
  return strictRecords(text, REJECTED_LENGTH, 'rejected').map((line) => {
    // TXNGUARD numbers the entire batch, so accepted records can leave gaps.
    const number = Number(requirePattern(field(line, 0, 6), /^\d{6}$/, 'line number'));
    if (number <= previous || number > MAX_BATCH_RECORDS) throw new RecordError('invalid rejected line number');
    previous = number;
    return {
      line: number,
      legacyId: field(line, 6, 12).trimEnd(),
      code: requirePattern(field(line, 18, 4), /^E\d{3}$/, 'reason code'),
      field: field(line, 22, 12).trimEnd(),
      detail: field(line, 34, 30).trimEnd(),
    };
  });
}

/** LEDGER.DAT, format v2: 312-byte `|`-separated records. */
export function parseLedger(text) {
  return strictRecords(text, LEDGER_LENGTH, 'ledger').map(parseLedgerLine);
}

const LEDGER_SEPARATORS = [6, 8, 21, 36, 41, 58, 62, 97, 117, 182, 247];

/**
 * One ledger entry, checked exactly as LEDGERCK checks its format: every
 * separator in place, printable ASCII, numeric fields numeric, the three
 * MACs 64 lower-case hex digits. The other fields are covered by the MAC.
 */
export function parseLedgerLine(raw) {
  if (raw.length !== LEDGER_LENGTH || !/^[\x20-\x7e]*$/.test(raw) || LEDGER_SEPARATORS.some((at) => raw[at] !== '|')) {
    throw new RecordError('bad ledger line');
  }
  return {
    seq: Number(requirePattern(field(raw, 0, 6), /^\d{6}$/, 'sequence')),
    type: requirePattern(field(raw, 7, 1), /^[AR]$/, 'entry type'),
    id: field(raw, 9, 12).trimEnd(),
    timestamp: field(raw, 22, 14),
    code: field(raw, 37, 4),
    sign: requirePattern(field(raw, 42, 1), /^[+?-]$/, 'sign'),
    amountCents: String(BigInt(requirePattern(field(raw, 43, 15), /^\d{15}$/, 'amount'))),
    currency: field(raw, 59, 3).trimEnd(),
    fromMasked: field(raw, 63, 34).trimEnd(),
    panLast4: field(raw, 98, 19).trimEnd(),
    recordMac: requirePattern(field(raw, 118, 64), /^[0-9a-f]{64}$/, 'record MAC'),
    prev: requirePattern(field(raw, 183, 64), /^[0-9a-f]{64}$/, 'previous MAC'),
    mac: requirePattern(field(raw, 248, 64), /^[0-9a-f]{64}$/, 'MAC'),
    raw,
  };
}

/** SUMMARY.DAT: KEY=VALUE lines. */
export function parseSummary(text, processCode) {
  const out = Object.create(null);
  for (const line of lines(text)) {
    const match = /^([A-Z][A-Z0-9-]{0,19})=([ -~]{0,64})$/.exec(line);
    if (!match) throw new RecordError('bad summary line');
    const [, key, value] = match;
    if (Object.hasOwn(out, key)) throw new RecordError(`duplicate summary field ${key}`);
    out[key] = value;
  }
  if (out['ALZ-SUMMARY'] !== '1') throw new RecordError('not a TXNGUARD summary');
  const totals = Object.create(null);
  for (const [key, value] of Object.entries(out)) {
    const ccy = /^TOTAL-([A-Z]{3})$/.exec(key);
    if (ccy) totals[ccy[1]] = String(BigInt(requirePattern(value, /^\d{1,18}$/, 'total')));
  }
  const count = (key) => Number(requirePattern(out[key] ?? '', /^\d{1,6}$/, key));
  const records = count('RECORDS');
  const accepted = count('ACCEPTED');
  const rejected = count('REJECTED');
  const ledgerEntries = count('LEDGER-ENTRIES');
  if (records > MAX_BATCH_RECORDS || accepted + rejected !== records || ledgerEntries !== records) {
    throw new RecordError('inconsistent summary counts');
  }
  const selftest = requirePattern(out.SELFTEST ?? '', /^PASS$/, 'summary self-test');
  // TXNGUARD seals completed batches with RC 4 for rejections and 0 otherwise.
  const expected = rejected ? 4 : 0;
  if (out.RC !== String(expected) || (processCode !== undefined && processCode !== expected)) {
    throw new RecordError('inconsistent summary return code');
  }
  return {
    job: out.JOB,
    records, accepted, rejected, ledgerEntries,
    ledgerHead: requirePattern(out['LEDGER-HEAD'] ?? '', /^[0-9a-f]{64}$/, 'ledger head'),
    selftest,
    totalsByCurrency: totals,
  };
}

/** The line TXNGUARD prints on stdout at the end of a run: the anchor. */
export function parseSeal(stdout) {
  const m = /^ALZ-SEAL\|ENTRIES=(\d{6})\|HEAD=([0-9a-f]{64})$/.exec(stdout.trim());
  if (!m || Number(m[1]) > MAX_BATCH_RECORDS) throw new RecordError('unexpected TXNGUARD output');
  return { entries: Number(m[1]), head: m[2] };
}

const LEDGER_FAILURES = new Set(['SEQ-GAP', 'CHAIN-BREAK', 'FORMAT', 'MAC-MISMATCH', 'RECORD-MISMATCH', 'KERNEL']);

/** The single line LEDGERCK prints. */
export function parseLedgerck(stdout) {
  const line = stdout.trim();
  let m = /^ALZ-LEDGER\|STATUS=OK\|ENTRIES=(\d{6})\|HEAD=([0-9a-f]{64})$/.exec(line);
  if (m) return { valid: true, entries: Number(m[1]), head: m[2], brokenAt: null, reason: null };
  m = /^ALZ-LEDGER\|STATUS=BROKEN\|ENTRIES=(\d{6})\|SEQ=(\d{6})\|REASON=([A-Z-]{1,16})$/.exec(line);
  if (m && Number(m[2]) === Number(m[1]) + 1 && LEDGER_FAILURES.has(m[3])) {
    return { valid: false, entries: Number(m[1]), head: null, brokenAt: Number(m[2]), reason: m[3] };
  }
  throw new RecordError('unexpected LEDGERCK output');
}

// For up to 40 bytes, the least diverse nonconstant token has counts 39 and 1.
const MIN_POSITIVE_ENTROPY = -(39 / 40) * Math.log2(39 / 40) - (1 / 40) * Math.log2(1 / 40);
const SIGNALS = new Set(['ZSCORE', 'STRUCTURING', 'VELOCITY', 'ENTROPY']);
const VERDICTS = new Set(['close', 'acceptable', 'marginal', 'nonconforming', 'insufficient']);

function requireBasis(value, verdict, sampleSize) {
  if (value !== 'chi2' && value !== 'mad' && value !== 'none') throw new RecordError('bad Benford verdict basis');
  // FRAUDSCAN uses chi-square from 50 records and MAD from 1,000 records.
  const expected = sampleSize < 50 ? 'none' : sampleSize < 1000 ? 'chi2' : 'mad';
  if (value !== expected || (verdict === 'insufficient') !== (value === 'none') ||
      (verdict === 'close' && value !== 'mad')) {
    throw new RecordError('Benford verdict or basis disagrees with sample size');
  }
  return value;
}

/** The per-currency structuring bands: [lowCents, highCents) for each currency. */
function structuringBands(bands) {
  if (!Array.isArray(bands) || bands.length > 64) throw new RecordError('bad structuring bands');
  const currencies = new Set();
  return bands.map((s) => {
    if (typeof s?.currency !== 'string' || !/^[A-Z]{3}$/.test(s.currency)) throw new RecordError('bad structuring currency');
    const { currency, lowCents, highCents } = s;
    if (!Number.isSafeInteger(lowCents) || !Number.isSafeInteger(highCents) || lowCents <= 0 || lowCents >= highCents) {
      throw new RecordError('bad structuring band');
    }
    if (currencies.has(currency)) throw new RecordError('duplicate structuring currency');
    // Match FRAUDSCAN's integer division in structuring_low.
    if (lowCents !== Math.trunc(highCents / 10) * 9) throw new RecordError('bad structuring band');
    currencies.add(currency);
    return { currency, lowCents, highCents };
  });
}

/** Validate FRAUDSCAN's RISK.JSON against the contract before passing it on. */
export function parseRisk(text) {
  let risk;
  try {
    risk = JSON.parse(text);
  } catch {
    throw new RecordError('RISK.JSON is not valid JSON');
  }
  const num = (v, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new RecordError(`bad ${what}`);
    return v;
  };
  const fraction = (v, what) => {
    const value = num(v, what);
    if (value < 0 || value > 1) throw new RecordError(`bad ${what}`);
    return value;
  };
  const count = (v, what) => {
    if (!Number.isSafeInteger(v) || v < 0) throw new RecordError(`bad ${what}`);
    return v;
  };
  const nums = (a, n, what, check = num) => {
    if (!Array.isArray(a) || (n !== undefined && a.length !== n)) throw new RecordError(`bad ${what}`);
    return a.map((v) => check(v, what));
  };
  if (risk?.schema !== 'alcazar.fraudscan/v1') throw new RecordError('unknown risk schema');
  if (!Array.isArray(risk.transactions)) throw new RecordError('bad risk transactions');
  const b = risk.benford ?? {};
  if (!VERDICTS.has(b.verdict)) throw new RecordError('bad Benford verdict');
  const h = risk.amounts?.histogram ?? {};
  const n = count(risk.n, 'n');
  if (n > MAX_BATCH_RECORDS || risk.transactions.length > MAX_BATCH_RECORDS) {
    throw new RecordError('risk batch exceeds FRAUDSCAN capacity');
  }
  const counts = nums(h.counts, undefined, 'histogram', count);
  const edges = nums(h.log10Edges, counts.length + 1, 'edges');
  const { amounts } = risk;
  const [minCents, medianCents, maxCents, madCents] =
    nums([amounts.minCents, amounts.medianCents, amounts.maxCents, amounts.madCents], 4, 'amount summary', count);
  // At least half the sample lies on the shorter side of the median.
  // Even with two middle deviations, their average is at most half the range.
  const range = maxCents - minCents;
  // For two transfers both deviations equal half the range. FRAUDSCAN
  // rounds the midpoint and the deviation independently with NINT.
  if (n === 2 && (medianCents !== minCents + Math.ceil(range / 2) || madCents !== Math.ceil(range / 2))) {
    throw new RecordError('bad amount summary');
  }
  // For three amounts the absolute deviations are zero and the two gaps
  // from the middle amount. The smaller gap is their median.
  if (n === 3 && madCents !== Math.min(medianCents - minCents, maxCents - medianCents)) {
    throw new RecordError('bad amount summary');
  }
  // With four amounts, the middle deviations are half the central
  // spacing and the nearer endpoint gap. A half-cent rounding shift
  // in the median requires at least half a cent of central deviation.
  if (n === 4 && madCents < Math.ceil(Math.min(medianCents - minCents, maxCents - medianCents) / 2)) {
    throw new RecordError('bad amount summary');
  }
  // At least half the amounts lie on each side of the median. For
  // even n, the two middle amounts have equal absolute deviations,
  // so both middle deviations fit the shorter distance to an endpoint.
  // NINT can round both the median and MAD up by half a cent.
  const upperGap = maxCents - medianCents + (n % 2 === 0 ? 1 : 0);
  if (madCents > Math.min(medianCents - minCents, upperGap)) {
    throw new RecordError('bad amount summary');
  }
  // FRAUDSCAN reads the 15-digit ACCEPTED field with I15.
  if (maxCents > 999_999_999_999_999 || minCents > medianCents || medianCents > maxCents ||
      madCents > Math.ceil(range / 2) || (n === 0 && maxCents !== 0) ||
      (n > 0 && minCents === 0) || (n === 1 && range !== 0)) {
    throw new RecordError('bad amount summary');
  }
  if (counts.length === 0 || counts.reduce((total, bin) => total + bin, 0) !== n) {
    throw new RecordError('histogram count does not match the transaction count');
  }
  if (edges.some((edge, index) => index > 0 && edge <= edges[index - 1])) {
    throw new RecordError('histogram edges must increase');
  }
  const centralPairs = [];
  let tiedBin = -1;
  const binMin = (i) => Math.ceil(100 * 10 ** (edges[i] - 1e-12));
  const binMax = (i) => Math.floor(100 * 10 ** (edges[i + 1] + 1e-12));
  if (n > 0) {
    const first = counts.findIndex((bin) => bin > 0);
    const last = counts.findLastIndex((bin) => bin > 0);
    const minLog = Math.log10(minCents / 100);
    const maxLog = Math.log10(maxCents / 100);
    // FRAUDSCAN clamps outliers to the end bins. Allow rounding at a bin edge.
    const withinBins = (value, lower, upper = lower) =>
      (lower === 0 || value >= edges[lower] - 1e-12) &&
      (upper === counts.length - 1 || value <= edges[upper + 1] + 1e-12);
    if ((minCents === maxCents && first !== last) ||
        !withinBins(minLog, first) || !withinBins(maxLog, last)) {
      throw new RecordError('histogram bins disagree with the amount range');
    }
    // Ties belong to one bin even if a rounded edge admits the same
    // cent on both sides. Reserve the endpoints and choose the smallest
    // possible distinct amount in each occupied interior bin.
    let previous = minCents;
    for (let i = first + 1; i < last; i += 1) {
      if (!counts[i]) continue;
      const low = binMin(i);
      const high = binMax(i);
      if (low > high) {
        throw new RecordError('occupied histogram bin cannot contain a whole cent');
      }
      previous = Math.max(previous + 1, low);
      if (previous > high || previous >= maxCents) {
        throw new RecordError('occupied histogram bins require distinct cent amounts');
      }
    }
    // The median lies between the two central observations. For odd n
    // both ranks point to the same value. Empty bins may separate them.
    const binAt = (rank) => {
      let seen = 0;
      return counts.findIndex((bin) => {
        seen += bin;
        return seen >= rank;
      });
    };
    const lower = binAt(Math.ceil(n / 2));
    const upper = binAt(Math.floor(n / 2) + 1);
    const medianLog = Math.log10(medianCents / 100);
    if (!withinBins(medianLog, lower, upper)) {
      throw new RecordError('histogram disagrees with the median bin');
    }
    // With integer cents a half-cent median gives deviations of at
    // least 0.5, which NINT rounds up. Zero MAD therefore requires a
    // strict majority at the exact median, all in the same bin.
    if (madCents === 0) {
      if (counts[lower] <= n / 2 || (minCents === medianCents && first !== lower) ||
          (maxCents === medianCents && last !== lower)) {
        throw new RecordError('histogram cannot support zero MAD');
      }
      tiedBin = lower;
    }
    // At least half the absolute deviations lie on each side of the
    // true MAD. NINT can shift the median and MAD by half a cent each.
    if (madCents > 0) {
      const slack = n % 2 === 0 ? 1 : 0;
      // Positive MAD implies distinct endpoint ranks. For odd n the
      // central rank is known too. Count these amounts at their actual
      // distances before bounding the remaining observations by bin.
      const remaining = counts.slice();
      let near = 0;
      let far = 0;
      const reserve = (bin, amount) => {
        remaining[bin] -= 1;
        const distance = Math.abs(amount - medianCents);
        if (distance <= madCents + slack) near += 1;
        if (distance >= madCents - slack) far += 1;
      };
      reserve(first, minCents);
      reserve(last, maxCents);
      if (n % 2 === 1) reserve(lower, medianCents);
      for (let i = 0; i < remaining.length; i += 1) {
        if (!remaining[i]) continue;
        const low = i === 0 ? minCents : Math.max(minCents, binMin(i));
        const high = i === counts.length - 1 ? maxCents : Math.min(maxCents, binMax(i));
        const nearest = Math.max(0, low - medianCents, medianCents - high);
        const farthest = Math.max(high - medianCents, medianCents - low);
        if (nearest <= madCents + slack) near += remaining[i];
        if (farthest >= madCents - slack) far += remaining[i];
      }
      if (near < n / 2 || far < n / 2) throw new RecordError('histogram cannot support the reported MAD');
    }
    if (lower !== upper) {
      // FRAUDSCAN averages the two central amounts in cents, then applies NINT.
      // Bound the inner edges only. The first and last bins can contain outliers.
      const upperMin = binMin(upper);
      const lowerMax = binMax(lower);
      if (medianCents < Math.round((minCents + upperMin) / 2) ||
          medianCents > Math.round((lowerMax + maxCents) / 2)) {
        throw new RecordError('histogram disagrees with the two median bins');
      }
      // The central pair is closest to the true midpoint. Rounding
      // its distance up covers the half-cent shift of the median.
      if (madCents < Math.max(medianCents - lowerMax, upperMin - medianCents)) {
        throw new RecordError('MAD falls inside the gap between the median bins');
      }
    }
    if (n === 4) {
      // The middle deviations are half the central gap and the nearer
      // endpoint distance. Try both midpoints that NINT can report.
      for (const midpoint of [medianCents, medianCents - 0.5]) {
        const endpoint = Math.min(midpoint - minCents, maxCents - midpoint);
        // Undo NINT on MAD to recover the possible central pair.
        for (const mad of [madCents, madCents - 0.5]) {
          const halfGap = 2 * mad - endpoint;
          if (halfGap < 0 || halfGap > endpoint) continue;
          const left = midpoint - halfGap;
          const right = midpoint + halfGap;
          if (withinBins(Math.log10(left / 100), lower) && withinBins(Math.log10(right / 100), upper)) {
            centralPairs.push([left, right]);
          }
        }
      }
      if (centralPairs.length === 0) {
        throw new RecordError('MAD disagrees with the central amounts and endpoints');
      }
    }
  }
  const positive = (key, check, limit = Infinity) => {
    const value = check(risk.thresholds?.[key], key);
    if (value <= 0 || value > limit) throw new RecordError(`bad ${key}`);
    return value;
  };
  const zThreshold = positive('z', num);
  // A token cannot exceed the 40-byte memo, even if every byte is distinct.
  const entropyBits = positive('entropyBits', num, Math.log2(40) + 0.0000005);
  const entropyMinLength = positive('entropyMinLength', count, 40);
  // A shorter token has at most log2(length) bits, even with all distinct bytes.
  const shortTokenLimit = Math.log2(entropyMinLength - 1);
  const transactions = risk.transactions.map((t) => {
    if (typeof t?.id !== 'string' || !/^[A-Z0-9-]{1,12}$/.test(t.id)) throw new RecordError('bad risk id');
    if (!Array.isArray(t.signals) || !t.signals.every((s) => SIGNALS.has(s))) throw new RecordError('bad signals');
    if (new Set(t.signals).size !== t.signals.length) throw new RecordError('repeated risk signal');
    const score = count(t.score, 'risk score');
    if (score > 100) throw new RecordError('bad risk score');
    const entropy = t.entropy === null ? null : num(t.entropy, 'entropy');
    // FRAUDSCAN measures the longest token in a 40-byte memo, rounded to six decimal places.
    if (entropy !== null && entropy !== 0 &&
        (entropy < MIN_POSITIVE_ENTROPY - 0.0000005 || entropy > Math.log2(40) + 0.0000005)) {
      throw new RecordError('bad memo entropy');
    }
    // Shorter tokens reach at most log2(39). Repeating even one byte
    // in 40 costs at least 2/40 bits, leaving only the all-distinct maximum.
    if (entropy !== null && entropy > Math.log2(39) + 0.0000005 &&
        entropy < Math.log2(40) - 0.0000005) {
      throw new RecordError('bad memo entropy');
    }
    const hasEntropySignal = t.signals.includes('ENTROPY');
    // Only infer a missing signal when both conditions survive six-place rounding.
    const minEntropy = entropy === null ? -Infinity : entropy - 0.0000005;
    if ((hasEntropySignal && (entropy === null || entropy < entropyBits)) ||
        (!hasEntropySignal && minEntropy >= entropyBits && minEntropy > shortTokenLimit)) {
      throw new RecordError('ENTROPY signal disagrees with memo entropy');
    }
    const z = t.z === null ? null : num(t.z, 'z');
    const hasZScoreSignal = t.signals.includes('ZSCORE');
    // FRAUDSCAN uses the unrounded z-score. A reported value at the threshold can go either way.
    if ((hasZScoreSignal && (z === null || Math.abs(z) < zThreshold)) ||
        (!hasZScoreSignal && z !== null && Math.abs(z) > zThreshold)) {
      throw new RecordError('ZSCORE signal disagrees with the reported z-score');
    }
    let fixedScore = hasZScoreSignal ? 35 : 0;
    if (t.signals.includes('STRUCTURING')) fixedScore += 30;
    if (t.signals.includes('VELOCITY')) fixedScore += 20;
    if (t.signals.includes('ENTROPY')) fixedScore += 25;

    // FRAUDSCAN scores the unrounded z, then writes six decimal places near bonus boundaries.
    const halfUnit = 0.0000005;
    const bonusAt = (absZ) => Math.min(25, Math.round(2 * (absZ - zThreshold)));
    const minScore = Math.min(100, fixedScore + (hasZScoreSignal ? bonusAt(Math.abs(z) - halfUnit) : 0));
    const maxScore = Math.min(100, fixedScore + (hasZScoreSignal ? bonusAt(Math.abs(z) + halfUnit) : 0));
    if (score < minScore || score > maxScore) throw new RecordError('risk score disagrees with signals');
    return {
      id: t.id,
      score,
      z,
      entropy,
      signals: [...t.signals],
    };
  });
  if (transactions.length !== n) throw new RecordError('risk transaction count does not match report');
  const flagged = count(risk.flagged, 'flagged');
  if (flagged > n) throw new RecordError('flagged count exceeds transaction count');
  const flaggedTransactions = transactions.filter((txn) => txn.signals.length > 0);
  if (flaggedTransactions.length !== flagged) throw new RecordError('flagged count does not match reported signals');
  // FRAUDSCAN flags every transfer in a qualifying sender window.
  const velocityCount = positive('velocityCount', count);
  const velocityFlags = flaggedTransactions.filter((txn) => txn.signals.includes('VELOCITY')).length;
  if (velocityFlags > 0 && velocityFlags < velocityCount) {
    throw new RecordError('too few signals for a velocity window');
  }
  const structuring = structuringBands(risk.thresholds?.structuring);
  const structured = flaggedTransactions.filter((txn) => txn.signals.includes('STRUCTURING')).length;
  if (structured > 0) {
    // Sender and currency are unavailable here. Count each rank once if
    // any band could cover it, reserving both endpoints and the odd median.
    const eligible = (low, high = low) => structuring.some(
      ({ lowCents, highCents }) => lowCents <= high && low < highCents);
    const innerHalf = Math.floor(n / 2) - 1;
    const capacity = Number(eligible(minCents)) + Number(eligible(maxCents))
      + (n % 2) * Number(eligible(medianCents))
      + innerHalf * (Number(eligible(minCents, medianCents)) + Number(eligible(medianCents, maxCents)));
    if (structured === 1 || structured > capacity) throw new RecordError('impossible structuring signals');
    if (madCents === 0 && !eligible(medianCents)) {
      // A strict majority must be at the median. Reserve any other
      // ineligible endpoints outside that majority as well.
      const unavailable = Math.floor(n / 2) + 1
        + Number(minCents !== medianCents && !eligible(minCents))
        + Number(maxCents !== medianCents && !eligible(maxCents));
      if (structured > n - unavailable) throw new RecordError('structuring signals disagree with zero MAD');
    }
    // A wide rank interval may span several empty bins. Count the rows
    // of each occupied bin at most once, allowing for rounded log edges.
    const binCapacity = counts.reduce((total, rows, i) => {
      if (!rows) return total;
      const low = i === 0 ? minCents : Math.max(minCents, binMin(i));
      const high = i === counts.length - 1 ? maxCents : Math.min(maxCents, binMax(i));
      return eligible(low, high) ? total + rows : total;
    }, 0);
    if (structured > binCapacity) throw new RecordError('structuring signals exceed histogram capacity');
  }
  const benfordN = count(b.n, 'benford n');
  const digitCounts = nums(b.counts, 9, 'benford counts', count);
  if (benfordN !== n) throw new RecordError('Benford sample size does not match the transaction count');
  if (digitCounts.reduce((total, digit) => total + digit, 0) !== benfordN) {
    throw new RecordError('Benford digit counts do not match the sample size');
  }
  // FRAUDSCAN counts the first digit of integer cents. The extrema and
  // an odd sample's middle rank are observed even when their values tie.
  if (n > 0) {
    const required = Array(9).fill(0);
    const index = (cents) => Number(String(cents)[0]) - 1;
    if (minCents === maxCents) {
      required[index(minCents)] = n;
    } else {
      required[index(minCents)]++;
      required[index(maxCents)]++;
      if (n % 2 === 1) required[index(medianCents)]++;
    }
    // Find the first interval [d * scale, (d + 1) * scale) that ends
    // above the minimum. Later intervals start at still larger amounts.
    const possible = (digit, low, high) => {
      let scale = 1;
      while ((digit + 1) * scale <= low) scale *= 10;
      return digit * scale <= high;
    };
    // Even when the midpoint rounds up, at least half the observations
    // must fit on each side of the reported median, including ties.
    const capacity = (low, high) => digitCounts.reduce((sum, seen, i) =>
      sum + (possible(i + 1, low, high) ? seen : 0), 0);
    if (digitCounts.some((seen, i) => seen < required[i] ||
        (seen > 0 && !possible(i + 1, minCents, maxCents))) ||
        capacity(minCents, medianCents) < n / 2 || capacity(medianCents, maxCents) < n / 2) {
      throw new RecordError('Benford counts disagree with observed amounts');
    }
    if (structured) {
      // A wide bin can include an eligible amount even if its leading
      // digit never occurs. Count each digit once across all currencies.
      const eligibleCount = digitCounts.reduce((sum, seen, i) => {
        const eligible = structuring.some(({ lowCents, highCents }) => {
          const low = Math.max(minCents, lowCents);
          const high = Math.min(maxCents, highCents - 1);
          return low <= high && possible(i + 1, low, high);
        });
        return eligible ? sum + seen : sum;
      }, 0);
      if (structured > eligibleCount) throw new RecordError('structuring signals exceed Benford counts');
    }
    // For four transfers, the same central pair must explain the
    // histogram, the rounded median and MAD, and the leading digits.
    if (n === 4) {
      const candidates = centralPairs.map(([left, right]) => [minCents, left, right, maxCents])
        .filter((amounts) => {
          const digits = Array(9).fill(0);
          for (const cents of amounts) digits[index(cents)]++;
          return digits.every((value, i) => value === digitCounts[i]);
        });
      if (!candidates.length) throw new RecordError('Benford counts disagree with the central amounts');
      // The same four amounts must also accommodate every structuring flag.
      const inBand = (cents) => structuring.some(({ lowCents, highCents }) => lowCents <= cents && cents < highCents);
      if (structured && !candidates.some((amounts) => amounts.filter(inBand).length >= structured)) {
        throw new RecordError('impossible structuring signals for the central amounts');
      }
    }
    // At least half the deviations fit within the MAD. If the true
    // median is a half-cent, those deviations are also half-cents,
    // leaving room for the rounded midpoint. Zero needs a strict majority.
    const near = capacity(Math.max(minCents, medianCents - madCents),
      Math.min(maxCents, medianCents + madCents));
    if (madCents === 0 ? near <= n / 2 : near < n / 2) {
      throw new RecordError('Benford counts disagree with MAD');
    }
    // An odd sample needs one observed middle deviation. An endpoint
    // can supply it directly. Otherwise try each possible amount in a free slot.
    const needsWitness = n % 2 === 1 && madCents > 0 &&
      medianCents - madCents !== minCents && medianCents + madCents !== maxCents;
    const witnesses = [];
    // For odd samples the median is exact. The two endpoints are
    // reserved below, and the middle observation has distance zero.
    const checkSpread = n % 2 === 1 && madCents > 0;
    const farEndpoints = Number(medianCents - minCents >= madCents) + Number(maxCents - medianCents >= madCents);
    const nearFixed = 1 + Number(medianCents - minCents <= madCents) + Number(maxCents - medianCents <= madCents);
    const farDemand = Array(1 << 9).fill(0);
    const nearDemand = Array(1 << 9).fill(0);
    // Bins compete for the same observations. Group each bin by the
    // leading digits it can use, allowing for rounded edges on both sides.
    const demand = Array(1 << 9).fill(0);
    let seen = 0;
    for (let i = 0; i < counts.length; i += 1) {
      if (!counts[i]) continue;
      const low = i === 0 ? minCents : Math.max(minCents, binMin(i));
      const high = i === counts.length - 1 ? maxCents : Math.min(maxCents, binMax(i));
      let mask = 0;
      if (low <= high) {
        for (let d = 0; d < 9; d += 1) {
          if (possible(d + 1, low, high)) mask |= 1 << d;
        }
      }
      // Fixed ranks consume their actual digit even in a wide bin.
      // Count distinct ranks once, including when all amounts tie.
      let free = counts[i];
      if (seen === 0) {
        demand[1 << index(minCents)]++;
        free--;
      }
      const middle = (n + 1) / 2;
      if (n > 1 && n % 2 === 1 && seen < middle && middle <= seen + counts[i]) {
        demand[1 << index(medianCents)]++;
        free--;
      }
      seen += counts[i];
      if (n > 1 && seen === n) {
        demand[1 << index(maxCents)]++;
        free--;
      }
      if (i === tiedBin) {
        // Count the odd middle rank and tied endpoints only once.
        const reserved = Number(minCents === medianCents) + Number(n > 1 && maxCents === medianCents)
          + Number(n > 1 && n % 2 === 1);
        const extra = Math.max(0, Math.floor(n / 2) + 1 - reserved);
        if (extra > free) throw new RecordError('histogram cannot support zero MAD');
        demand[1 << index(medianCents)] += extra;
        free -= extra;
      }
      if (checkSpread && free > 0) {
        const left = Math.min(high, medianCents - madCents);
        const right = Math.max(low, medianCents + madCents);
        const nearLow = Math.max(low, medianCents - madCents);
        const nearHigh = Math.min(high, medianCents + madCents);
        let nearMask = 0;
        let farMask = 0;
        for (let d = 0; d < 9; d += 1) {
          if (nearLow <= nearHigh && possible(d + 1, nearLow, nearHigh)) nearMask |= 1 << d;
          if ((low <= left && possible(d + 1, low, left)) ||
              (right <= high && possible(d + 1, right, high))) farMask |= 1 << d;
        }
        farDemand[farMask] += free;
        nearDemand[nearMask] += free;
      }
      if (needsWitness && free > 0) {
        for (const amount of [medianCents - madCents, medianCents + madCents]) {
          if (amount >= low && amount <= high) witnesses.push({ mask, digit: 1 << index(amount) });
        }
      }
      demand[mask] += free;
    }
    // Hall's condition over the 512 digit subsets. For each subset, sum
    // the demand of all bins restricted to it, including empty choices.
    for (let bit = 1; bit < demand.length; bit *= 2) {
      for (let mask = bit; mask < demand.length; mask += 1) {
        if (mask & bit) {
          demand[mask] += demand[mask ^ bit];
          if (checkSpread) {
            farDemand[mask] += farDemand[mask ^ bit];
            nearDemand[mask] += nearDemand[mask ^ bit];
          }
        }
      }
    }
    const full = [];
    let farSlots = n;
    let nearSlots = n;
    for (const [mask, needed] of demand.entries()) {
      const capacity = digitCounts.reduce((sum, seen, i) => sum + ((mask & (1 << i)) ? seen : 0), 0);
      if (needed > capacity) throw new RecordError('Benford counts disagree with histogram bins');
      if (needsWitness && needed === capacity) full.push(mask);
      if (checkSpread) {
        // Slots confined to this subset share its remaining digits.
        // Count every other free slot toward each bound independently.
        // An observation exactly at the MAD qualifies for both.
        const fixed = required.reduce((sum, used, i) => sum + ((mask & (1 << i)) ? used : 0), 0);
        const free = farDemand[farDemand.length - 1];
        farSlots = Math.min(farSlots, farEndpoints + free - farDemand[mask] + capacity - fixed);
        nearSlots = Math.min(nearSlots, nearFixed + free - nearDemand[mask] + capacity - fixed);
      }
    }
    // Fixing a slot to one digit adds demand to every subset containing
    // that digit unless the slot was already counted there.
    if (needsWitness && !witnesses.some(({ mask, digit }) =>
      full.every((subset) => !(subset & digit) || (subset & mask) === mask))) {
      throw new RecordError('MAD must be an observed deviation for an odd sample');
    }
    if (checkSpread && Math.min(farSlots, nearSlots) < n / 2) {
      throw new RecordError('histogram and leading digits cannot support the reported MAD');
    }
  }
  // FRAUDSCAN rounds ordinary JSON numbers to six decimal places.
  const roundingTolerance = 5e-7 + 1e-12;
  const observed = nums(b.observed, 9, 'benford observed', fraction);
  const observedProportions = digitCounts.map((digit) => benfordN ? digit / benfordN : 0);
  if (observed.some((value, i) => Math.abs(value - observedProportions[i]) > roundingTolerance)) {
    throw new RecordError('observed Benford proportions disagree with digit counts');
  }

  const expected = nums(b.expected, 9, 'benford expected', fraction);
  const expectedProportions = digitCounts.map((_, i) => Math.log10(1 + 1 / (i + 1)));
  if (expected.some((value, i) => Math.abs(value - expectedProportions[i]) > roundingTolerance)) {
    throw new RecordError('expected Benford proportions disagree with the first-digit distribution');
  }
  const chi2 = num(b.chi2, 'chi2');
  const mad = num(b.mad, 'mad');
  if (chi2 < 0 || mad < 0) throw new RecordError('bad Benford distance');

  const expectedChi2 = benfordN ? digitCounts.reduce((sum, digit, i) => {
    const expectedCount = benfordN * expectedProportions[i];
    return sum + (digit - expectedCount) ** 2 / expectedCount;
  }, 0) : 0;
  const expectedMad = expectedProportions.reduce((sum, value, i) =>
    sum + Math.abs(observedProportions[i] - value), 0) / expectedProportions.length;
  if (Math.abs(chi2 - expectedChi2) > roundingTolerance + 1e-12 * expectedChi2 ||
      Math.abs(mad - expectedMad) > roundingTolerance) {
    throw new RecordError('Benford distances disagree with digit counts');
  }

  // With eight degrees of freedom the survival function is Q(4, chi2 / 2).
  const halfChi2 = expectedChi2 / 2;
  const expectedPValue = Math.exp(-halfChi2) * (1 + halfChi2 + halfChi2 ** 2 / 2 + halfChi2 ** 3 / 6);
  const pValue = fraction(b.pValue, 'p-value');
  if (Math.abs(pValue - expectedPValue) > roundingTolerance) {
    throw new RecordError('Benford p-value disagrees with chi-square');
  }
  const verdictBasis = requireBasis(b.verdictBasis, b.verdict, benfordN);
  if (verdictBasis !== 'none') {
    // Allow roundoff at shared boundaries between the Fortran and JavaScript calculations.
    const tolerance = 1e-12;
    const bands = verdictBasis === 'chi2'
      ? { nonconforming: [0, 0.01], marginal: [0.01, 0.05], acceptable: [0.05, 1] }
      : { close: [0, 0.006], acceptable: [0.006, 0.012], marginal: [0.012, 0.015], nonconforming: [0.015, 1] };
    const [lower, upper] = bands[b.verdict];
    const value = verdictBasis === 'chi2' ? expectedPValue : expectedMad;
    if (value < lower - tolerance || value > upper + tolerance) {
      throw new RecordError('Benford verdict disagrees with the reported sample distribution');
    }
  }
  return {
    schema: risk.schema,
    n,
    benford: {
      n: benfordN,
      counts: digitCounts,
      observed,
      expected,
      chi2,
      pValue,
      mad,
      verdict: b.verdict,
      verdictBasis,
    },
    amounts: {
      medianCents, madCents, minCents, maxCents,
      histogram: { log10Edges: edges, counts },
    },
    thresholds: {
      z: zThreshold,
      zScaleFloor: positive('zScaleFloor', num),
      velocityCount,
      velocityWindowS: positive('velocityWindowS', count),
      entropyBits,
      entropyMinLength,
      structuring,
    },
    transactions,
    flagged,
  };
}
