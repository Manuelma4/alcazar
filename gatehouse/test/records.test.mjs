// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RecordError, parseAccepted, parseLedgerck, parseRejected, parseRisk, parseSummary, txnInLines, txnInRecord,
} from '../src/records.mjs';

const TXN = {
  id: 'T-0001', timestamp: '20251020101500', from: 'FR7630006000011234567890189', to: 'DE89370400440532013000',
  amount: '125.00', currency: 'EUR', pan: '4111111111111111', channel: 'POS', memo: 'Groceries',
};

describe('TXNIN records', () => {
  it('pads every field to its column', () => {
    const record = txnInRecord(TXN);
    assert.equal(record.length, 200);
    assert.equal(record.slice(0, 12), 'T-0001      ');
    assert.equal(record.slice(26, 60).trimEnd(), TXN.from);
    assert.equal(record.slice(94, 112), '125.00            ');
    assert.equal(record.slice(115, 134).trimEnd(), TXN.pan);
    assert.equal(record.slice(137, 177).trimEnd(), 'Groceries');
  });

  it('sends one 200-byte record per line', () => {
    const lines = txnInLines([TXN, TXN]);
    assert.equal(lines.length, 402);
    assert.deepEqual([lines[200], lines[401]], [0x0a, 0x0a]);
    assert.equal(lines.indexOf(0x0a), 200);
  });

  it('refuses a field that does not fit or is not printable', () => {
    assert.throws(() => txnInRecord({ ...TXN, memo: 'x'.repeat(41) }));
    assert.throws(() => txnInRecord({ ...TXN, memo: 'a\nb' }));
  });
});

describe('legacy output parsers', () => {
  it('parses fixed-length ACCEPTED records', () => {
    const line = 'TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) + '000000004800000EURMOB';
    const [txn] = parseAccepted(`${line.padEnd(206)}\n`);
    assert.equal(txn.amountCents, '4800000');
    assert.equal(txn.panMasked, null);
    assert.equal(txn.memo, '');
  });

  it('rejects malformed ACCEPTED data, trimmed records included', () => {
    const line = 'TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) + '000000004800000EURMOB';
    assert.throws(() => parseAccepted(`${line}\n`), RecordError);
    assert.throws(() => parseAccepted('short\n'), RecordError);
    assert.throws(() => parseAccepted(line.padEnd(206)), RecordError);
  });

  it('parses fixed-length REJECTED records', () => {
    const [r] = parseRejected(`${'000013A??? -?? ?  E101TXN-ID      POS=002'.padEnd(64)}\n`);
    assert.deepEqual(r, { line: 13, legacyId: 'A??? -?? ?', code: 'E101', field: 'TXN-ID', detail: 'POS=002' });
    assert.throws(() => parseRejected('000013A??? -?? ?  E101TXN-ID      POS=002\n'), RecordError);
  });

  it('parses SUMMARY files and their per-currency totals', () => {
    const head = 'a'.repeat(64);
    const s = parseSummary(`ALZ-SUMMARY=1\nJOB=j-1\nRECORDS=2\nACCEPTED=1\nREJECTED=1\nTOTAL-EUR=12500\nLEDGER-ENTRIES=2\nLEDGER-HEAD=${head}\nSELFTEST=PASS\nRC=4\n`);
    assert.equal(s.records, 2);
    assert.deepEqual({ ...s.totalsByCurrency }, { EUR: '12500' });
    assert.equal(s.ledgerHead, head);
    assert.throws(() => parseSummary('RECORDS=2\n'), RecordError);
  });

  it('parses both LEDGERCK verdicts and nothing else', () => {
    const head = 'b'.repeat(64);
    assert.deepEqual(parseLedgerck(`ALZ-LEDGER|STATUS=OK|ENTRIES=000004|HEAD=${head}\n`),
      { valid: true, entries: 4, head, brokenAt: null, reason: null });
    assert.deepEqual(parseLedgerck('ALZ-LEDGER|STATUS=BROKEN|ENTRIES=000001|SEQ=000002|REASON=MAC-MISMATCH\n'),
      { valid: false, entries: 1, head: null, brokenAt: 2, reason: 'MAC-MISMATCH' });
    assert.throws(() => parseLedgerck('ALZ-LEDGER|STATUS=OK'), RecordError);
  });

  it('validates RISK.JSON against the contract', () => {
    const risk = {
      schema: 'alcazar.fraudscan/v1', n: 1,
      benford: { n: 1, counts: [1, 0, 0, 0, 0, 0, 0, 0, 0], observed: [1, 0, 0, 0, 0, 0, 0, 0, 0], expected: Array.from({ length: 9 }, (_, i) => Math.log10(1 + 1 / (i + 1))),
        chi2: 2.3, pValue: 0.97, mad: 0.1, verdict: 'insufficient', verdictBasis: 'none' },
      amounts: { medianCents: 100, madCents: 0, minCents: 100, maxCents: 100, histogram: { log10Edges: [0, 0.25], counts: [1] } },
      thresholds: { z: 3.5, zScaleFloor: 0.25, structuring: [{ currency: 'EUR', lowCents: 900000, highCents: 1000000 }], velocityCount: 5,
        velocityWindowS: 600, entropyBits: 4, entropyMinLength: 20 },
      transactions: [{ id: 'T-1', score: 0, z: null, entropy: 2.5, signals: [] }],
      flagged: 0,
    };
    assert.equal(parseRisk(JSON.stringify(risk)).transactions[0].id, 'T-1');
    const withEntropy = (entropy) => JSON.stringify({
      ...risk, transactions: [{ ...risk.transactions[0], entropy }],
    });
    for (const value of [null, 0, 2.5]) {
      assert.equal(parseRisk(withEntropy(value)).transactions[0].entropy, value);
    }
    assert.throws(() => parseRisk(withEntropy(-0.25)), /bad memo entropy/);
    const withBenford = (benford) => JSON.stringify({ ...risk, benford: { ...risk.benford, ...benford } });
    for (const pValue of [-0.01, 1.01]) {
      assert.throws(() => parseRisk(withBenford({ pValue })), /bad p-value/);
    }
    assert.throws(() => parseRisk(withBenford({ observed: [1.01, ...Array(8).fill(0)] })), /bad benford observed/);
    assert.throws(() => parseRisk(withBenford({ expected: [-0.01, ...Array(8).fill(0.1)] })), /bad benford expected/);
    for (const pValue of [0, 1]) assert.equal(parseRisk(withBenford({ pValue })).benford.pValue, pValue);
    for (const field of ['chi2', 'mad']) {
      assert.throws(() => parseRisk(withBenford({ [field]: -0.01 })), /bad Benford distance/);
      assert.equal(parseRisk(withBenford({ [field]: 0 })).benford[field], 0);
    }
    const uniform = Array(9).fill(1 / 9);
    assert.throws(() => parseRisk(withBenford({ expected: uniform })), /expected Benford proportions disagree/);
    const swapped = [0, 1, ...Array(7).fill(0)];
    assert.throws(() => parseRisk(withBenford({ observed: swapped })), /observed Benford proportions disagree/);
    const badSample = { ...risk.benford, n: 2, counts: [2, ...Array(8).fill(0)] };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, benford: badSample })), /Benford sample size/);
    const badTotal = { ...risk.benford, counts: Array(9).fill(0) };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, benford: badTotal })), /Benford digit counts/);
    const withScore = (score) => JSON.stringify({ ...risk, transactions: [{ ...risk.transactions[0], score }] });
    for (const score of [-1, 0.5, 101]) {
      assert.throws(() => parseRisk(withScore(score)), /bad risk score/);
    }
    const maximum = { ...risk.transactions[0], score: 100, signals: ['ZSCORE', 'STRUCTURING', 'VELOCITY', 'ENTROPY'] };
    assert.equal(parseRisk(JSON.stringify({ ...risk, transactions: [maximum], flagged: 1 })).transactions[0].score, 100);
    const withoutScore = { ...risk.transactions[0], signals: ['ZSCORE'] };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [withoutScore], flagged: 1 })), /risk score disagrees with signals/);
    const withoutSignals = { ...risk.transactions[0], score: 20 };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [withoutSignals] })), /risk score disagrees with signals/);
    const flagged = { ...risk.transactions[0], score: 41, z: 6.5, signals: ['ZSCORE'] };
    assert.equal(parseRisk(JSON.stringify({ ...risk, transactions: [flagged], flagged: 1 })).flagged, 1);
    const repeatedSignal = { ...flagged, signals: ['ZSCORE', 'ZSCORE'] };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [repeatedSignal], flagged: 1 })), /repeated risk signal/);
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [] })), /transaction count does not match/);
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, flagged: 1 })), /flagged count does not match/);
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [flagged] })), /flagged count does not match/);

    for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, n })), /bad n/);
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, flagged: n })), /bad flagged/);
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, benford: { ...risk.benford, n } })), /bad benford n/);
      const badCounts = { ...risk.benford, counts: [1, n, 0, 0, 0, 0, 0, 0, 0] };
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, benford: badCounts })), /bad benford counts/);
      const badAmounts = { ...risk.amounts, histogram: { ...risk.amounts.histogram, counts: [n] } };
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, amounts: badAmounts })), /bad histogram/);
    }

    for (const transactions of [undefined, null, {}, 7]) {
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions })), /bad risk transactions/);
    }
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, schema: 'other' })), RecordError);
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [{ ...risk.transactions[0], signals: ['EVIL'] }] })), RecordError);
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [{ ...risk.transactions[0], id: '<script>' }] })), RecordError);
    assert.throws(() => parseRisk('{'), RecordError);
    const hist = risk.amounts.histogram;
    const withHistogram = (histogram) => JSON.stringify({ ...risk, amounts: { ...risk.amounts, histogram } });
    assert.throws(() => parseRisk(withHistogram({ ...hist, counts: [2] })), /histogram count does not match/);
    assert.throws(() => parseRisk(withHistogram({ ...hist, log10Edges: [0.25, 0] })), /histogram edges must increase/);
    assert.throws(() => parseRisk(withHistogram({ ...hist, log10Edges: [0, 0] })), /histogram edges must increase/);
    for (const bounds of [{ maxCents: 90 }, { minCents: 110 }, { medianCents: 100.5 }, { madCents: -1 }]) {
      const badAmounts = { ...risk, amounts: { ...risk.amounts, ...bounds } };
      assert.throws(() => parseRisk(JSON.stringify(badAmounts)), /bad amount summary/);
    }
    const emptyAmounts = { medianCents: 0, madCents: 0, minCents: 0, maxCents: 0 };
    const emptyHistogram = { ...risk, n: 0, amounts: { ...emptyAmounts, histogram: { ...hist, counts: [0] } },
      benford: { ...risk.benford, n: 0, counts: Array(9).fill(0), observed: Array(9).fill(0) }, transactions: [] };
    const emptyResult = parseRisk(JSON.stringify(emptyHistogram));
    assert.deepEqual(emptyResult.amounts.histogram.counts, [0]);
    assert.deepEqual(emptyResult.transactions, []);
    const nonzeroEmpty = { ...emptyHistogram, amounts: { ...emptyHistogram.amounts, maxCents: 100 } };
    assert.throws(() => parseRisk(JSON.stringify(nonzeroEmpty)), /bad amount summary/);
    assert.deepEqual(parseRisk(JSON.stringify(risk)).thresholds.structuring, [{ currency: 'EUR', lowCents: 900000, highCents: 1000000 }]);
    for (const [field, value] of [['velocityCount', -1], ['velocityWindowS', 1.5], ['entropyMinLength', 20.25]]) {
      const badThreshold = { ...risk, thresholds: { ...risk.thresholds, [field]: value } };
      assert.throws(() => parseRisk(JSON.stringify(badThreshold)), (error) =>
        error instanceof RecordError && error.message === `bad ${field}`);
    }
    const band = (s) => JSON.stringify({ ...risk, thresholds: { ...risk.thresholds, structuring: s } });
    assert.throws(() => parseRisk(band([{ currency: 'eur', lowCents: 1, highCents: 2 }])), RecordError);
    assert.throws(() => parseRisk(band([{ currency: 'EUR', lowCents: 2, highCents: 1 }])), RecordError);
    assert.throws(() => parseRisk(band({ EUR: [1, 2] })), RecordError);
  });
});
