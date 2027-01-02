// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RecordError, parseAccepted, parseLedgerck, parseRejected, parseRisk, parseSeal, parseSummary, txnInLines, txnInRecord,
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

  it('requires a positive cent amount in ACCEPTED records as TXNGUARD does', () => {
    const read = (amount) => parseAccepted(('TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) +
      amount + 'EURMOB').padEnd(206) + '\n');
    assert.equal(read('000000000000001')[0].amountCents, '1');
    assert.throws(() => read('000000000000000'), RecordError);
    assert.throws(() => read('-00000000000001'), RecordError);
  });

  it('rejects unmasked or missing account data in either ACCEPTED field', () => {
    const mask = 'DE89**************3000';
    const read = (from, to) => parseAccepted(('TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      from.padEnd(34) + to.padEnd(34) + '000000004800000EURMOB').padEnd(206) + '\n');
    assert.equal(read(mask, 'GB82**************AB12')[0].toMasked, 'GB82**************AB12');
    for (const bad of ['', mask.replace('*', '1'), mask.slice(0, -1) + '*', 'DE89******3000']) {
      assert.throws(() => read(bad, mask), RecordError);
      assert.throws(() => read(mask, bad), RecordError);
    }
  });

  it('accepts only channels allowed by TI-CHANNEL-VALID', () => {
    const read = (channel) => parseAccepted(('TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) +
      '000000004800000EUR' + channel).padEnd(206) + '\n');
    for (const channel of ['ATM', 'WEB', 'POS', 'BRN', 'MOB', 'API']) {
      assert.equal(read(channel)[0].channel, channel);
    }
    assert.throws(() => read('XYZ'), RecordError);
  });

  it('checks ACCEPTED timestamps against the ALZDATE calendar and clock range', () => {
    const read = (stamp) => parseAccepted(('TX-0015     ' + stamp + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) +
      '000000004800000EURMOB').padEnd(206) + '\n');
    for (const stamp of ['16010101000000', '20000229235959', '99991231235959']) {
      assert.equal(read(stamp)[0].timestamp, stamp);
    }
    for (const stamp of ['16001231235959', '19000229000000', '20250230000000', '20250101240000',
      '20250101006000', '20250101000060']) {
      assert.throws(() => read(stamp), RecordError);
    }
  });

  it('requires the ALZMASK card layout on both sides of the 15-digit boundary', () => {
    const read = (pan) => parseAccepted(('TX-0015     20251020102900' + '23183b3f60a528b1' + '8916d2ad45793711' +
      'ES91****************1332'.padEnd(34) + 'DE89**************3000'.padEnd(34) +
      '000000004800000EURMOB' + pan).padEnd(206) + '\n');
    for (const width of [12, 14, 15, 19]) {
      const prefix = width >= 15 ? '123456' : '';
      const mask = prefix + '*'.repeat(width - prefix.length - 4) + '7890';
      assert.equal(read(mask)[0].panMasked, mask);
      assert.throws(() => read(mask.replace('*', '1')), RecordError);
      assert.throws(() => read(mask.slice(0, -1) + '*'), RecordError);
    }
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

  it('keeps REJECTED line numbers in input order within the TXNGUARD batch', () => {
    const row = (n) => (String(n).padStart(6, '0') + 'T-1         E101TXN-ID      POS=002').padEnd(64) + '\n';
    assert.deepEqual(parseRejected(row(1) + row(1000)).map((r) => r.line), [1, 1000]);
    for (const bad of [row(0), row(1001), row(2) + row(2), row(3) + row(2)]) {
      assert.throws(() => parseRejected(bad), RecordError);
    }
  });

  it('requires one decision and one sealed entry per summary record', () => {
    const summary = [
      'ALZ-SUMMARY=1', 'JOB=j-example', 'RECORDS=2', 'ACCEPTED=1', 'REJECTED=1',
      'TOTAL-EUR=1200', 'LEDGER-ENTRIES=2', `LEDGER-HEAD=${'a'.repeat(64)}`, 'SELFTEST=PASS',
    ].join('\n');
    for (const field of ['ACCEPTED', 'REJECTED', 'LEDGER-ENTRIES']) {
      const bad = summary.replace(new RegExp(`${field}=\\d+`), `${field}=0`);
      assert.throws(() => parseSummary(bad + '\n'), /summary counts/);
    }
  });

  it('enforces the TXNGUARD batch limit even when summary and seal counts agree', () => {
    const head = 'a'.repeat(64);
    const summary = (n) => parseSummary([
      'ALZ-SUMMARY=1', 'JOB=j-example', 'RECORDS=' + n, 'ACCEPTED=0', 'REJECTED=' + n,
      'LEDGER-ENTRIES=' + n, 'LEDGER-HEAD=' + head, 'SELFTEST=PASS', 'RC=4', '',
    ].join('\n'));
    const seal = (n) => parseSeal(`ALZ-SEAL|ENTRIES=${String(n).padStart(6, '0')}|HEAD=${head}\n`);
    assert.equal(summary(1000).records, 1000);
    assert.equal(seal(1000).entries, 1000);
    assert.throws(() => summary(1001), RecordError);
    assert.throws(() => seal(1001), RecordError);
  });

  it('requires the TXNGUARD return code to agree with the decisions and process exit', () => {
    const read = (rejected, rc, exit) => parseSummary([
      'ALZ-SUMMARY=1', 'JOB=j-example', 'RECORDS=1', 'ACCEPTED=' + (1 - rejected), 'REJECTED=' + rejected,
      'LEDGER-ENTRIES=1', 'LEDGER-HEAD=' + 'a'.repeat(64), 'SELFTEST=PASS', rc, '',
    ].join('\n'), exit);
    assert.equal(read(0, 'RC=0', 0).accepted, 1);
    assert.equal(read(1, 'RC=4', 4).rejected, 1);
    for (const [rejected, rc, exit] of [[0, 'RC=4', 4], [1, 'RC=0', 0], [1, 'RC=4', 0],
      [0, 'RC=0', 4], [0, 'RC=8', 0], [1, '', 4]]) {
      assert.throws(() => read(rejected, rc, exit), RecordError);
    }
  });

  it('parses SUMMARY files and their per-currency totals', () => {
    const head = 'a'.repeat(64);
    const s = parseSummary(`ALZ-SUMMARY=1\nJOB=j-1\nRECORDS=2\nACCEPTED=1\nREJECTED=1\nTOTAL-EUR=12500\nLEDGER-ENTRIES=2\nLEDGER-HEAD=${head}\nSELFTEST=PASS\nRC=4\n`);
    assert.equal(s.records, 2);
    assert.deepEqual({ ...s.totalsByCurrency }, { EUR: '12500' });
    assert.equal(s.ledgerHead, head);
    const repeated = `ALZ-SUMMARY=1\nJOB=j-1\nRECORDS=2\nACCEPTED=1\nREJECTED=1\nTOTAL-EUR=12500\nLEDGER-ENTRIES=2\nLEDGER-HEAD=${head}\nSELFTEST=PASS\n`;
    assert.throws(() => parseSummary(repeated + 'TOTAL-EUR=1\n'), /duplicate summary field TOTAL-EUR/);
    assert.throws(() => parseSummary(repeated + 'SELFTEST=PASS\n'), /duplicate summary field SELFTEST/);
    assert.equal(s.selftest, 'PASS');
    const incomplete = `ALZ-SUMMARY=1\nJOB=j-1\nRECORDS=2\nACCEPTED=1\nREJECTED=1\nLEDGER-ENTRIES=2\nLEDGER-HEAD=${head}\n`;
    assert.throws(() => parseSummary(incomplete), /bad summary self-test/);
    assert.throws(() => parseSummary(`${incomplete}SELFTEST=FAIL\n`), /bad summary self-test/);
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

  it('requires LEDGERCK to identify the first unverified entry and a known failure', () => {
    const broken = 'ALZ-LEDGER|STATUS=BROKEN|ENTRIES=000000|SEQ=000001|REASON=';
    for (const reason of ['SEQ-GAP', 'CHAIN-BREAK', 'FORMAT', 'MAC-MISMATCH', 'RECORD-MISMATCH', 'KERNEL']) {
      assert.equal(parseLedgerck(broken + reason).brokenAt, 1);
    }
    assert.throws(() => parseLedgerck(broken + 'UNKNOWN'), RecordError);
    for (const seq of ['000000', '000001', '000003']) {
      assert.throws(() => parseLedgerck(
        'ALZ-LEDGER|STATUS=BROKEN|ENTRIES=000001|SEQ=' + seq + '|REASON=SEQ-GAP'), RecordError);
    }
  });

  it('validates RISK.JSON against the contract', () => {
    const risk = {
      schema: 'alcazar.fraudscan/v1', n: 1,
      benford: { n: 1, counts: [1, 0, 0, 0, 0, 0, 0, 0, 0], observed: [1, 0, 0, 0, 0, 0, 0, 0, 0], expected: [0.301030, 0.176091, 0.124939, 0.096910, 0.079181, 0.066947, 0.057992, 0.051153, 0.045757],
        chi2: 2.321928, pValue: 0.969518, mad: 0.155327, verdict: 'insufficient', verdictBasis: 'none' },
      amounts: { medianCents: 100, madCents: 0, minCents: 100, maxCents: 100, histogram: { log10Edges: [0, 0.25], counts: [1] } },
      thresholds: { z: 3.5, zScaleFloor: 0.25, structuring: [{ currency: 'EUR', lowCents: 900000, highCents: 1000000 }], velocityCount: 5,
        velocityWindowS: 600, entropyBits: 4, entropyMinLength: 20 },
      transactions: [{ id: 'T-1', score: 0, z: null, entropy: 2.5, signals: [] }],
      flagged: 0,
    };
    // The ACCEPTED amount occupies columns 127 through 141.
    const singleAmount = (cents) => JSON.stringify({ ...risk, amounts: {
      ...risk.amounts, minCents: cents, maxCents: cents, medianCents: cents,
    } });
    assert.equal(parseRisk(singleAmount(100_000_000_000_000)).amounts.maxCents, 100_000_000_000_000);
    assert.throws(() => parseRisk(singleAmount(1_000_000_000_000_000)), /bad amount summary/);
    assert.equal(parseRisk(JSON.stringify(risk)).transactions[0].id, 'T-1');
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, flagged: 2 })), /flagged count exceeds/);
    const withEntropy = (entropy) => JSON.stringify({
      ...risk, transactions: [{ ...risk.transactions[0], entropy }],
    });
    // A 19-byte token with distinct bytes rounds to 4.247928 bits.
    for (const value of [null, 0, 2.5, 4, 4.247928]) {
      assert.equal(parseRisk(withEntropy(value)).transactions[0].entropy, value);
    }
    // A 40-byte token with one distinct outlier has the smallest positive entropy.
    assert.equal(parseRisk(withEntropy(0.168661)).transactions[0].entropy, 0.168661);
    assert.throws(() => parseRisk(withEntropy(0.168660)), /bad memo entropy/);
    assert.throws(() => parseRisk(withEntropy(-0.25)), /bad memo entropy/);
    assert.throws(() => parseRisk(withEntropy(5.321929)), /bad memo entropy/);
    const withEntropySignal = (entropy) => JSON.stringify({
      ...risk, flagged: 1, transactions: [{ ...risk.transactions[0], score: 25, entropy, signals: ['ENTROPY'] }],
    });
    for (const value of [null, 3.99]) {
      assert.throws(() => parseRisk(withEntropySignal(value)), /ENTROPY signal disagrees with memo entropy/);
    }
    assert.equal(parseRisk(withEntropySignal(4)).flagged, 1);
    for (const value of [4.321928, 5.321928]) {
      assert.throws(() => parseRisk(withEntropy(value)), /ENTROPY signal disagrees with memo entropy/);
      assert.equal(parseRisk(withEntropySignal(value)).flagged, 1);
    }
    // Distinct 39-byte and 40-byte tokens bracket an impossible interval.
    assert.equal(parseRisk(withEntropySignal(5.285402)).flagged, 1);
    assert.equal(parseRisk(withEntropySignal(5.271928)).flagged, 1); // One pair among 40 bytes.
    for (const value of [5.285403, 5.3, 5.321927]) {
      assert.throws(() => parseRisk(withEntropySignal(value)), /bad memo entropy/);
    }
    const withZScore = (z, signalled) => JSON.stringify({
      ...risk, flagged: Number(signalled),
      transactions: [{ ...risk.transactions[0], score: signalled ? 35 : 0, z, signals: signalled ? ['ZSCORE'] : [] }],
    });
    for (const [value, signalled] of [[null, true], [3.49, true], [-3.49, true], [3.51, false], [-3.51, false]]) {
      assert.throws(() => parseRisk(withZScore(value, signalled)), /ZSCORE signal disagrees with the reported z-score/);
    }
    for (const [value, signalled] of [[null, false], [3.5, true], [-3.5, false], [-3.51, true]]) {
      assert.equal(parseRisk(withZScore(value, signalled)).flagged, Number(signalled));
    }
    const withBenford = (benford) => JSON.stringify({ ...risk, benford: { ...risk.benford, ...benford } });
    for (const benford of [
      { verdictBasis: 'chi2', verdict: 'acceptable' },
      { verdictBasis: 'mad', verdict: 'nonconforming' },
      { verdictBasis: 'none', verdict: 'acceptable' },
    ]) {
      assert.throws(() => parseRisk(withBenford(benford)), /Benford verdict or basis disagrees with sample size/);
    }
    assert.throws(() => parseRisk(withBenford({ pValue: 0.05 })), /p-value disagrees with chi-square/);
    for (const pValue of [-0.01, 1.01]) {
      assert.throws(() => parseRisk(withBenford({ pValue })), /bad p-value/);
    }
    assert.throws(() => parseRisk(withBenford({ observed: [1.01, ...Array(8).fill(0)] })), /bad benford observed/);
    assert.throws(() => parseRisk(withBenford({ expected: [-0.01, ...Array(8).fill(0.1)] })), /bad benford expected/);
    assert.equal(parseRisk(withBenford({ pValue: 0.969518 })).benford.pValue, 0.969518);
    for (const field of ['chi2', 'mad']) {
      assert.throws(() => parseRisk(withBenford({ [field]: -0.01 })), /bad Benford distance/);
    }
    assert.throws(() => parseRisk(withBenford({ chi2: 99 })), /Benford distances disagree/);
    assert.throws(() => parseRisk(withBenford({ mad: 0.21 })), /Benford distances disagree/);
    // Four amounts with one leading digit. The smallest MAD for
    // endpoints 100 and 150 and median 125 occurs at [100, 125, 125, 150].
    const fourAmounts = (medianCents, madCents) => JSON.stringify({
      ...risk, n: 4,
      transactions: Array.from({ length: 4 }, (_, i) => ({ ...risk.transactions[0], id: String(i) })),
      amounts: { ...risk.amounts, medianCents, madCents, maxCents: 150,
        histogram: { log10Edges: [0, 0.25], counts: [4] } },
      benford: { ...risk.benford, n: 4, counts: [4, ...Array(8).fill(0)], chi2: 9.287712, pValue: 0.318609 },
    });
    assert.equal(parseRisk(fourAmounts(125, 13)).amounts.madCents, 13);
    assert.throws(() => parseRisk(fourAmounts(125, 12)), /bad amount summary/);
    assert.equal(parseRisk(fourAmounts(112, 6)).amounts.madCents, 6);
    assert.throws(() => parseRisk(fourAmounts(112, 5)), /bad amount summary/);
    // The middle bin spans about 100.23 to 100.46 cents.
    const narrow = JSON.parse(fourAmounts(125, 13));
    narrow.amounts.histogram = { log10Edges: [0, 0.001, 0.002, 0.2], counts: [1, 0, 3] };
    assert.equal(parseRisk(JSON.stringify(narrow)).amounts.medianCents, 125);
    narrow.amounts.histogram.counts = [1, 1, 2];
    assert.throws(() => parseRisk(JSON.stringify(narrow)), /whole cent/);
    // Both middle amounts can land exactly on the lower edge at 125 cents.
    narrow.amounts.histogram = { log10Edges: [0, Math.log10(1.25), 0.097, 0.2], counts: [1, 2, 1] };
    assert.equal(parseRisk(JSON.stringify(narrow)).amounts.medianCents, 125);
    // [100, 125, 125, 200] has one leading 2. Lowering the maximum by
    // one cent rules that digit out without changing either middle rank.
    const mixed = JSON.parse(fourAmounts(125, 13));
    mixed.amounts.histogram.log10Edges = [0, 0.5];
    mixed.amounts.maxCents = 200;
    mixed.benford = {
      ...mixed.benford, counts: [3, 1, ...Array(7).fill(0)], observed: [0.75, 0.25, ...Array(7).fill(0)],
      chi2: 4.894057, mad: 0.116195, pValue: 0.768837,
    };
    assert.deepEqual(parseRisk(JSON.stringify(mixed)).benford.counts, mixed.benford.counts);
    // With a 220-cent maximum, a median of 190 and MAD 15 can come
    // from [100, 190, 190, 220]. MAD 30 forces a second leading 2.
    const distinct = structuredClone(mixed);
    Object.assign(distinct.amounts, { medianCents: 190, maxCents: 220, madCents: 15 });
    assert.equal(parseRisk(JSON.stringify(distinct)).amounts.madCents, 15);
    distinct.amounts.madCents = 30;
    assert.throws(() => parseRisk(JSON.stringify(distinct)), /Benford/);
    // [100, 100, 199, 200] rounds to the same median and MAD as
    // [100, 100, 200, 200], but only one amount can start with 2.
    const byDigit = structuredClone(mixed);
    byDigit.amounts.medianCents = 150;
    byDigit.amounts.madCents = 50;
    byDigit.amounts.histogram = { log10Edges: [0, Math.log10(1.995), 0.5], counts: [3, 1] };
    assert.equal(parseRisk(JSON.stringify(byDigit)).amounts.medianCents, 150);
    byDigit.amounts.histogram.counts = [2, 2];
    assert.throws(() => parseRisk(JSON.stringify(byDigit)), /Benford/);
    // Two amounts per bin put the central pair on opposite sides of 177.83 cents.
    const split = (medianCents, madCents) => JSON.stringify({
      ...mixed, amounts: { ...mixed.amounts, medianCents, madCents,
        histogram: { log10Edges: [0, 0.25, 0.5], counts: [2, 2] } },
    });
    // [100, 100, 178, 200] and [100, 177, 199, 200].
    assert.equal(parseRisk(split(139, 39)).amounts.medianCents, 139);
    assert.equal(parseRisk(split(188, 12)).amounts.medianCents, 188);
    // A median of 150 forces the lower middle amount to at most 122.
    // Even the closest amounts are at least 28 cents from the midpoint.
    assert.equal(parseRisk(split(150, 39)).amounts.madCents, 39); // 100, 122, 178, 200
    assert.throws(() => parseRisk(split(150, 25)), /MAD/);
    // The second middle deviation comes from an endpoint. With these bins,
    // a central deviation of 28 and endpoint distance of 50 give MAD 39.
    assert.throws(() => parseRisk(split(150, 38)), /MAD/);
    assert.equal(parseRisk(split(150, 50)).amounts.madCents, 50); // 100, 100, 199, 200
    assert.throws(() => parseRisk(split(138, 38)), /median bin/);
    assert.throws(() => parseRisk(split(190, 10)), /median bin/);
    // The central bin allows 140 through 160 cents. With endpoints
    // 100 and 200, even the widest central pair gives MAD 30.
    const central = (madCents) => JSON.stringify({
      ...mixed, amounts: { ...mixed.amounts, medianCents: 150, madCents,
        histogram: { log10Edges: [0, Math.log10(1.395), Math.log10(1.605), 0.5], counts: [1, 2, 1] } },
    });
    assert.equal(parseRisk(central(30)).amounts.madCents, 30);
    assert.equal(parseRisk(central(25)).amounts.madCents, 25);
    assert.throws(() => parseRisk(central(31)), /MAD/);
    // Three leading ones force both central observations below 200 cents.
    // [100, 199, 199, 200] rounds the median absolute deviation up to one.
    mixed.amounts.medianCents = 199;
    mixed.amounts.madCents = 1;
    assert.equal(parseRisk(JSON.stringify(mixed)).amounts.medianCents, 199);
    mixed.amounts.medianCents = 200;
    mixed.amounts.madCents = 0;
    assert.throws(() => parseRisk(JSON.stringify(mixed)), /Benford counts disagree/);
    mixed.amounts.medianCents = 125;
    mixed.amounts.madCents = 13;
    mixed.amounts.maxCents = 199;
    assert.throws(() => parseRisk(JSON.stringify(mixed)), /Benford counts disagree with observed amounts/);
    // These values come from FRAUDSCAN on three synthetic amounts: 100, 200 and 300 cents.
    const threeAmounts = {
      ...risk,
      n: 3,
      transactions: ['T-1', 'T-2', 'T-3'].map((id) => ({ ...risk.transactions[0], id })),
      amounts: {
        ...risk.amounts, medianCents: 200, madCents: 100, maxCents: 300,
        histogram: { log10Edges: [0, 3], counts: [3] },
      },
      benford: {
        ...risk.benford, n: 3, counts: [1, 1, 1, ...Array(6).fill(0)],
        observed: [0.333333, 0.333333, 0.333333, ...Array(6).fill(0)],
        chi2: 2.668241, mad: 0.088431, pValue: 0.953424,
      },
    };
    assert.deepEqual(parseRisk(JSON.stringify(threeAmounts)).benford.counts, threeAmounts.benford.counts);
    // Keep the Benford report internally consistent while changing the amounts.
    for (const changes of [
      { maxCents: 400 },
      { maxCents: 1000 },
      { medianCents: 150, madCents: 50 },
      { minCents: 200, madCents: 0 },
      { minCents: 200, maxCents: 200, madCents: 0 },
    ]) {
      const altered = { ...threeAmounts, amounts: { ...threeAmounts.amounts, ...changes } };
      assert.throws(() => parseRisk(JSON.stringify(altered)), /Benford counts disagree with observed amounts/);
    }
    // With three transfers, the smaller gap to the median fixes the MAD.
    const asymmetric = { ...threeAmounts.amounts, maxCents: 320 };
    assert.equal(parseRisk(JSON.stringify({ ...threeAmounts, amounts: asymmetric })).amounts.madCents, 100);
    for (const madCents of [99, 101]) {
      const bad = { ...threeAmounts, amounts: { ...asymmetric, madCents } };
      assert.throws(() => parseRisk(JSON.stringify(bad)), /bad amount summary/);
    }
    // The middle observation in an odd sample must be in the median bin.
    const histogram = { log10Edges: [0, 0.25, 0.5], counts: [1, 2] };
    const amounts = { ...threeAmounts.amounts, histogram };
    assert.equal(parseRisk(JSON.stringify({ ...threeAmounts, amounts })).amounts.medianCents, 200);
    histogram.counts = [2, 1];
    assert.throws(() => parseRisk(JSON.stringify({ ...threeAmounts, amounts })), /median bin/);
    // A report with the same amounts can change verdict basis as the sample grows.
    for (const [n, verdictBasis] of [[51, 'chi2'], [50, 'chi2'], [1000, 'mad'], [1001, 'mad']]) {
      const expected = risk.benford.expected.map((_, i) => Math.log10(1 + 1 / (i + 1)));
      const chi2 = n * (1 / expected[0] - 1);
      const halfChi2 = chi2 / 2;
      const pValue = Math.exp(-halfChi2) * (1 + halfChi2 + halfChi2 ** 2 / 2 + halfChi2 ** 3 / 6);
      const concentrated = {
        ...risk, n,
        transactions: Array.from({ length: n }, (_, i) => ({ ...risk.transactions[0], id: String(i) })),
        amounts: { ...risk.amounts, histogram: { log10Edges: [0, 0.25], counts: [n] } },
        benford: { ...risk.benford, n, counts: [n, ...Array(8).fill(0)], chi2, pValue,
          verdictBasis, verdict: 'nonconforming' },
      };
      if (n > 1000) {
        assert.throws(() => parseRisk(JSON.stringify(concentrated)), /FRAUDSCAN capacity/);
        continue;
      }
      assert.equal(parseRisk(JSON.stringify(concentrated)).benford.verdict, 'nonconforming');
      if (n === 51) {
        // A leading one restricts the middle bin to 121–199 cents.
        // 100, 24 × 125, 150, 24 × 199 and 1000 give MAD 49.
        const limitedSpread = (madCents, first) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, medianCents: 150, maxCents: 1000, madCents,
            histogram: { log10Edges: [0, 0.08, 0.7, 1.25], counts: [first, 50 - first, 1] } },
        });
        assert.equal(parseRisk(limitedSpread(49, 1)).amounts.madCents, 49);
        // 25 × 100, 25 × 150 and 1000 can reach MAD 50.
        assert.equal(parseRisk(limitedSpread(50, 25)).amounts.madCents, 50);
        assert.throws(() => parseRisk(limitedSpread(50, 1)), /MAD/);
        // A leading one puts the entire upper bin at 1000 cents.
        // Only the middle bin can then supply amounts within 185–205.
        const nearMedian = (middle) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, medianCents: 195, maxCents: 1000, madCents: 10,
            histogram: { log10Edges: [0, 0.25, 0.3, 1.25], counts: [1, middle, 50 - middle] } },
        });
        // 100, 24 × 185, 2 × 195 and 24 × 1000 have MAD 10.
        assert.equal(parseRisk(nearMedian(26)).amounts.madCents, 10);
        assert.throws(() => parseRisk(nearMedian(25)), /MAD/);
        const tiedMinimum = (first) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, maxCents: 1000,
            histogram: { log10Edges: [-0.1, 0, 1.25], counts: [first, n - first] } },
        });
        assert.equal(parseRisk(tiedMinimum(26)).amounts.madCents, 0);
        assert.throws(() => parseRisk(tiedMinimum(1)), /zero MAD/);
        // The first bin includes the minimum, 25 cents from the median.
        // 100, 25 × 125, 135 and 24 × 150 give a MAD of ten cents.
        const spread = (first) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, medianCents: 125, maxCents: 150, madCents: 10,
            histogram: { log10Edges: [0, 0.15, 0.25], counts: [first, n - first] } },
        });
        assert.equal(parseRisk(spread(27)).amounts.madCents, 10);
        assert.throws(() => parseRisk(spread(26)), /reported MAD/);
        // 24 × 100, 191, 195, 24 × 199 and 1000 have MAD 4.
        // MAD 10 needs 185 (empty bin) or 205 (absent leading digit).
        const gap = (madCents) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, medianCents: 195, maxCents: 1000, madCents,
            histogram: { log10Edges: [0, 0.25, 0.28, 1.25], counts: [24, 0, 27] } },
        });
        assert.equal(parseRisk(gap(4)).amounts.madCents, 4);
        assert.throws(() => parseRisk(gap(10)), /observed deviation/);
        // 180, 24 × 191, 195, 24 × 199 and 1000 have MAD 4.
        // Only the minimum can occupy the first bin, ruling out 185.
        const reserved = (madCents) => JSON.stringify({
          ...concentrated, amounts: { ...risk.amounts, minCents: 180, medianCents: 195, maxCents: 1000, madCents,
            histogram: { log10Edges: [0, 0.28, 1.25], counts: [1, 50] } },
        });
        assert.equal(parseRisk(reserved(4)).amounts.madCents, 4);
        assert.throws(() => parseRisk(reserved(10)), /observed deviation/);
        // The minimum itself can supply the middle deviation.
        assert.equal(parseRisk(reserved(15)).amounts.madCents, 15);
        const singleTwo = JSON.parse(gap(4));
        singleTwo.amounts.maxCents = 210;
        Object.assign(singleTwo.benford, {
          counts: [50, 1, ...Array(7).fill(0)], observed: [50 / n, 1 / n, ...Array(7).fill(0)],
          chi2: 111.950963, mad: 0.150969, pValue: 0,
        });
        assert.equal(parseRisk(JSON.stringify(singleTwo)).amounts.madCents, 4);
        // A single leading two can supply just one additional far amount,
        // even if two bins can each contain amounts starting with two.
        for (const split of [false, true]) {
          const spread = JSON.parse(limitedSpread(50, 24));
          spread.benford = singleTwo.benford;
          if (split) spread.amounts.histogram = {
            log10Edges: [0, 0.08, 0.32, 0.4, 1.25], counts: [24, 25, 1, 1],
          };
          // 24 × 100, 25 × 150, 200 (220 when split) and 1000.
          assert.equal(parseRisk(JSON.stringify(spread)).amounts.madCents, 50);
          spread.amounts.histogram.counts[0]--;
          spread.amounts.histogram.counts[1]++;
          assert.throws(() => parseRisk(JSON.stringify(spread)), /MAD/);
          spread.amounts.madCents = 49;
          assert.equal(parseRisk(JSON.stringify(spread)).amounts.madCents, 49);
        }
        singleTwo.amounts.madCents = 10; // 210 already consumes the only leading two.
        assert.throws(() => parseRisk(JSON.stringify(singleTwo)), /observed deviation/);
        // 23 × 100, 2 × 191, 195, 23 × 199, 220 and 1000 have MAD 4.
        // The 209–251 bin needs the only leading two. Using it for 205
        // would leave that bin empty, and 185 is in an empty bin.
        const competing = structuredClone(singleTwo);
        Object.assign(competing.amounts, {
          maxCents: 1000, madCents: 4,
          histogram: { log10Edges: [0, 0.25, 0.28, 0.32, 0.4, 1.25], counts: [23, 0, 26, 1, 1] },
        });
        assert.equal(parseRisk(JSON.stringify(competing)).amounts.madCents, 4);
        competing.amounts.madCents = 10;
        assert.throws(() => parseRisk(JSON.stringify(competing)), /observed deviation/);
        // 24 × 100, 191, 195, 23 × 199, 205 and 1000 have MAD 10.
        competing.amounts.histogram.counts = [24, 0, 26, 0, 1];
        assert.equal(parseRisk(JSON.stringify(competing)).amounts.madCents, 10);
        continue;
      }
      // Both 100 and 1000 start with 1. They can straddle 250, but no
      // amount starting with 1 is within ten cents of that median.
      const dispersed = (medianCents, madCents) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, medianCents, madCents, maxCents: 1000,
          histogram: { log10Edges: [0, 1.25], counts: [n] } },
      });
      for (const mad of [0, 10]) {
        assert.equal(parseRisk(dispersed(150, mad)).amounts.madCents, mad);
        assert.throws(() => parseRisk(dispersed(250, mad)), /Benford counts disagree with MAD/);
      }
      // Each cut allows leading ones on both sides, but the interior
      // bin between 2.24 and 8.91 units cannot contain a leading one.
      const interior = (middle) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, maxCents: 1000,
          histogram: { log10Edges: [0, 0.35, 0.95, 1.25], counts: [n - middle - 1, middle, 1] } },
      });
      assert.equal(parseRisk(interior(0)).amounts.maxCents, 1000);
      assert.throws(() => parseRisk(interior(1)), /Benford counts disagree with histogram bins/);
      if (n === 50) {
        // 48 × 100, 240 and 1000 cents. Both middle bins admit only
        // leading twos, so they cannot each use the single observed two.
        const shared = structuredClone(concentrated);
        Object.assign(shared.benford, {
          counts: [49, 1, ...Array(7).fill(0)], observed: [0.98, 0.02, ...Array(7).fill(0)],
          chi2: 109.632565, mad: 0.150882, pValue: 0,
        });
        shared.amounts.maxCents = 1000;
        // [225, 250) can only contain amounts starting with 2.
        // Overlapping bands cannot both claim the single such observation.
        const flags = structuredClone(shared);
        flags.thresholds.structuring = ['EUR', 'GBP'].map((currency) =>
          ({ currency, lowCents: 225, highCents: 250 }));
        flags.flagged = 2;
        for (const row of flags.transactions.slice(0, 2)) {
          Object.assign(row, { score: 30, signals: ['STRUCTURING'] });
        }
        flags.amounts.histogram = { log10Edges: [0, 1.25], counts: [50] };
        assert.throws(() => parseRisk(JSON.stringify(flags)), /structuring signals/);
        flags.thresholds.structuring.push({ currency: 'USD', lowCents: 99, highCents: 110 });
        assert.equal(parseRisk(JSON.stringify(flags)).flagged, 2);
        // A zero MAD fixes at least 26 observations at 100 cents.
        // Only the first bin also admits the one observed leading two.
        shared.amounts.histogram = { log10Edges: [0, 0.4, 0.99, 1.25], counts: [27, 0, 23] };
        assert.equal(parseRisk(JSON.stringify(shared)).amounts.madCents, 0);
        shared.amounts.histogram.counts = [26, 0, 24];
        assert.throws(() => parseRisk(JSON.stringify(shared)), /Benford counts disagree with histogram bins/);
        shared.amounts.histogram = { log10Edges: [0, 0.35, 0.40, 0.45, 1.25], counts: [48, 1, 0, 1] };
        assert.equal(parseRisk(JSON.stringify(shared)).amounts.maxCents, 1000);
        shared.amounts.histogram.log10Edges[4] = 1.4;
        // The last bin admits a leading one or two, but a maximum of
        // 2000 must consume the only two, leaving none for 224 to 251 cents.
        shared.amounts.maxCents = 2000;
        assert.throws(() => parseRisk(JSON.stringify(shared)), /Benford counts disagree with histogram bins/);
        shared.amounts.maxCents = 1000;
        assert.equal(parseRisk(JSON.stringify(shared)).amounts.maxCents, 1000);
        shared.amounts.histogram.counts = [47, 1, 1, 1];
        assert.throws(() => parseRisk(JSON.stringify(shared)), /Benford counts disagree with histogram bins/);
      }
      // Rounding can put 100 cents in either of the first two bins,
      // but equal amounts cannot occupy both. A wider bin admits 101.
      const adjacent = (edge) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, maxCents: 102,
          histogram: { log10Edges: [-0.1, 0, edge, 0.1], counts: [n - 2, 1, 1] } },
      });
      assert.equal(parseRisk(adjacent(0.006)).amounts.maxCents, 102);
      assert.throws(() => parseRisk(adjacent(0.001)), /distinct cent/);
      // A boundary amount always maps to the same bin, even if the
      // report rounds its edge to exactly the observed log amount.
      const splitTies = { ...concentrated, amounts: { ...risk.amounts,
        histogram: { log10Edges: [-0.25, 0, 0.25], counts: [1, n - 1] } } };
      assert.throws(() => parseRisk(JSON.stringify(splitTies)), /histogram bins disagree/);
      // If both middle values fall in the first bin, the median cannot be in the second.
      const split = n / 2;
      // A reported zero MAD needs more than half the amounts at 125 cents.
      // Both middle ranks still fall in the middle bin with exactly half.
      const ties = (middle) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, medianCents: 125, maxCents: 150,
          histogram: { log10Edges: [0, 0.05, 0.15, 0.25], counts: [1, middle, n - middle - 1] } },
      });
      assert.equal(parseRisk(ties(split + 1)).amounts.madCents, 0);
      assert.throws(() => parseRisk(ties(split)), /zero MAD/);
      // Only the first bin intersects [99, 110). Two currencies with
      // identical bands cannot turn one observation into two signals.
      const bandHits = (first) => {
        const report = JSON.parse(ties(split + 1));
        report.amounts.histogram.counts = [first, split + 1, n - first - split - 1];
        report.thresholds.structuring = ['EUR', 'USD'].map((currency) =>
          ({ currency, lowCents: 99, highCents: 110 }));
        report.flagged = 2;
        for (const row of report.transactions.slice(0, 2)) {
          Object.assign(row, { score: 30, signals: ['STRUCTURING'] });
        }
        return JSON.stringify(report);
      };
      assert.equal(parseRisk(bandHits(2)).flagged, 2);
      assert.throws(() => parseRisk(bandHits(1)), /structuring signals/);
      // Both tails together can hold at most 24 of 50 observations
      // when the other 26 must equal the median of 125 cents.
      const tails = (hits) => {
        const report = JSON.parse(ties(split + 1));
        report.amounts.histogram = { log10Edges: [0, 0.25], counts: [n] };
        report.thresholds.structuring = [
          { currency: 'EUR', lowCents: 99, highCents: 110 },
          { currency: 'USD', lowCents: 135, highCents: 151 },
        ];
        report.flagged = hits;
        for (const row of report.transactions.slice(0, hits)) {
          Object.assign(row, { score: 30, signals: ['STRUCTURING'] });
        }
        return JSON.stringify(report);
      };
      assert.equal(parseRisk(tails(split - 1)).flagged, split - 1);
      assert.throws(() => parseRisk(tails(split)), /structuring signals/);
      // The middle bin covers 113 through 141 cents. With a median
      // of 125, only the outer bins can supply a deviation of 20.
      const spread = (outer, madCents) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, medianCents: 125, maxCents: 150, madCents,
          histogram: { log10Edges: [0, 0.05, 0.15, 0.25], counts: [outer, n - 2 * outer, outer] } },
      });
      assert.equal(parseRisk(spread(1, 10)).amounts.madCents, 10);
      assert.equal(parseRisk(spread(split - 1, 20)).amounts.madCents, 20);
      assert.throws(() => parseRisk(spread(1, 20)), /histogram.*MAD/);
      assert.throws(() => parseRisk(spread(split - 1, 10)), /histogram.*MAD/);
      const report = (left) => JSON.stringify({
        ...concentrated,
        amounts: { ...risk.amounts, maxCents: 1000, medianCents: 550, madCents: 450,
          histogram: { log10Edges: [0, 0.25, 0.5], counts: [left, n - left] } },
      });
      assert.equal(parseRisk(report(split)).amounts.medianCents, 550);
      assert.throws(() => parseRisk(report(split + 1)), /median bin/);
      // Even if all values have the same first digit, dispersion must
      // still fit the shorter distance from the median to an endpoint.
      const narrow = (medianCents, madCents) => JSON.stringify({
        ...concentrated, amounts: { ...risk.amounts, medianCents, madCents, maxCents: 150,
          histogram: { log10Edges: [0, 0.25], counts: [n] } },
      });
      assert.equal(parseRisk(narrow(101, 1)).amounts.madCents, 1);
      assert.throws(() => parseRisk(narrow(101, 2)), /bad amount summary/);
      // A true median of 149.5 and MAD of 0.5 both round up.
      assert.equal(parseRisk(narrow(150, 1)).amounts.madCents, 1);
      assert.throws(() => parseRisk(narrow(150, 2)), /bad amount summary/);
      concentrated.benford.verdict = 'acceptable';
      assert.throws(() => parseRisk(JSON.stringify(concentrated)), /Benford verdict disagrees with/);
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
    const signalReport = (transaction, hits, highCents = 110) => {
      const report = JSON.parse(fourAmounts(125, 13));
      report.thresholds.velocityCount = 4;
      report.thresholds.structuring = [{ currency: 'EUR', lowCents: Math.trunc(highCents / 10) * 9, highCents }];
      Object.assign(report.amounts, { medianCents: 100, madCents: 0, maxCents: 100 });
      report.flagged = hits;
      report.transactions = report.transactions.map((row, i) => i < hits ? { ...transaction, id: row.id } : row);
      return JSON.stringify(report);
    };
    const fast = { ...risk.transactions[0], score: 20, signals: ['VELOCITY'] };
    assert.equal(parseRisk(signalReport(fast, 0)).flagged, 0);
    for (const hits of [1, 2, 3]) {
      assert.throws(() => parseRisk(signalReport(fast, hits)), /velocity window/);
    }
    assert.equal(parseRisk(signalReport(fast, 4)).flagged, 4);
    const structured = { ...risk.transactions[0], score: 30, signals: ['STRUCTURING'] };
    assert.equal(parseRisk(signalReport(structured, 2)).flagged, 2);
    assert.throws(() => parseRisk(signalReport(structured, 1)), /structuring signals/);
    // All four amounts are 100 cents. Bands exclude their upper endpoint.
    for (const limit of [100, 120]) {
      assert.throws(() => parseRisk(signalReport(structured, 2, limit)), /structuring signals/);
    }
    // With amounts 100, 100, 150, 150 only the lower half can fall in
    // [99, 110). Neither endpoint is in the middle band [117, 130).
    const rangedSignals = (hits, high, mad = 25) => {
      const report = JSON.parse(signalReport(structured, hits, high));
      report.amounts = JSON.parse(fourAmounts(125, mad)).amounts;
      return JSON.stringify(report);
    };
    assert.equal(parseRisk(rangedSignals(2, 110)).flagged, 2);
    assert.equal(parseRisk(rangedSignals(2, 160)).flagged, 2);
    // MAD 13 permits [100, 125, 125, 150]. MAD 25 forces both
    // middle amounts outside the band, despite the same median.
    assert.equal(parseRisk(rangedSignals(2, 130, 13)).flagged, 2);
    assert.throws(() => parseRisk(rangedSignals(2, 130)), /structuring signals/);
    assert.throws(() => parseRisk(rangedSignals(3, 110)), /structuring signals/);
    assert.throws(() => parseRisk(rangedSignals(3, 160)), /structuring signals/);
    assert.throws(() => parseRisk(rangedSignals(3, 130)), /structuring signals/);
    const maximum = { ...risk.transactions[0], score: 100, z: 6.5, entropy: 4, signals: ['ZSCORE', 'STRUCTURING', 'VELOCITY', 'ENTROPY'] };
    assert.equal(parseRisk(signalReport(maximum, 4)).transactions[0].score, 100);
    const withoutScore = { ...risk.transactions[0], z: 3.75, signals: ['ZSCORE'] };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [withoutScore], flagged: 1 })), /risk score disagrees with signals/);
    const withoutSignals = { ...risk.transactions[0], score: 20 };
    assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [withoutSignals] })), /risk score disagrees with signals/);
    const flagged = { ...risk.transactions[0], score: 41, z: 6.5, signals: ['ZSCORE'] };
    assert.equal(parseRisk(JSON.stringify({ ...risk, transactions: [flagged], flagged: 1 })).flagged, 1);
    for (const [signals, score, z] of [
      [['STRUCTURING'], 29, null],
      [['VELOCITY'], 21, null],
      [['ENTROPY'], 24, null],
      [['ZSCORE'], 40, 6.5],
      [['ZSCORE'], 34, 3.75],
      [['ZSCORE'], 37, 3.75],
      [['ZSCORE'], 36, 3.749999],
      [['ZSCORE', 'ENTROPY'], 84, -50],
    ]) {
      const wrong = { ...risk.transactions[0], signals, score, z, entropy: 4 };
      assert.throws(() => parseRisk(JSON.stringify({ ...risk, transactions: [wrong], flagged: 1 })),
        /risk score disagrees with signals/);
    }
    const combined = { ...flagged, signals: ['ZSCORE', 'VELOCITY'], score: 80, z: -50 };
    assert.equal(parseRisk(signalReport(combined, 4)).transactions[0].score, 80);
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
    assert.throws(() => parseRisk(withHistogram({ log10Edges: [0, 0.25, 0.5], counts: [0, 1] })),
      /histogram bins disagree with the amount range/);
    const upperBin = {
      ...risk,
      amounts: {
        ...risk.amounts, minCents: 10000, medianCents: 10000, maxCents: 10000,
        histogram: { log10Edges: [0, 0.25, 0.5], counts: [0, 1] },
      },
    };
    assert.deepEqual(parseRisk(JSON.stringify(upperBin)).amounts.histogram.counts, [0, 1]);
    assert.throws(() => parseRisk(withHistogram({ ...hist, counts: [2] })), /histogram count does not match/);
    assert.throws(() => parseRisk(withHistogram({ ...hist, log10Edges: [0.25, 0] })), /histogram edges must increase/);
    assert.throws(() => parseRisk(withHistogram({ ...hist, log10Edges: [0, 0] })), /histogram edges must increase/);
    for (const bounds of [{ maxCents: 90 }, { minCents: 110 }, { medianCents: 100.5 }, { madCents: -1 }]) {
      const badAmounts = { ...risk, amounts: { ...risk.amounts, ...bounds } };
      assert.throws(() => parseRisk(JSON.stringify(badAmounts)), /bad amount summary/);
    }
    for (const bounds of [{ minCents: 99 }, { maxCents: 101 }]) {
      const singleton = { ...risk, amounts: { ...risk.amounts, ...bounds } };
      assert.throws(() => parseRisk(JSON.stringify(singleton)), /bad amount summary/);
    }
    for (const bounds of [{ minCents: 0 }, { madCents: 101 }]) {
      const badSample = { ...threeAmounts, amounts: { ...threeAmounts.amounts, ...bounds } };
      assert.throws(() => parseRisk(JSON.stringify(badSample)), /bad amount summary/);
    }
    const badDispersion = { ...risk, amounts: { ...risk.amounts, madCents: 1 } };
    assert.throws(() => parseRisk(JSON.stringify(badDispersion)), /bad amount summary/);
    const emptyAmounts = { medianCents: 0, madCents: 0, minCents: 0, maxCents: 0 };
    const emptyHistogram = { ...risk, n: 0, amounts: { ...emptyAmounts, histogram: { ...hist, counts: [0] } },
      benford: { ...risk.benford, n: 0, counts: Array(9).fill(0), observed: Array(9).fill(0), chi2: 0, mad: 0.111111, pValue: 1 }, transactions: [] };
    const emptyResult = parseRisk(JSON.stringify(emptyHistogram));
    assert.deepEqual(emptyResult.amounts.histogram.counts, [0]);
    assert.deepEqual(emptyResult.transactions, []);
    const nonzeroEmpty = { ...emptyHistogram, amounts: { ...emptyHistogram.amounts, maxCents: 100 } };
    assert.throws(() => parseRisk(JSON.stringify(nonzeroEmpty)), /bad amount summary/);
    assert.deepEqual(parseRisk(JSON.stringify(risk)).thresholds.structuring, [{ currency: 'EUR', lowCents: 900000, highCents: 1000000 }]);
    for (const [field, value] of [
      ['velocityCount', -1], ['velocityWindowS', 1.5], ['entropyMinLength', 20.25],
      ['z', -1], ['zScaleFloor', 0], ['velocityWindowS', 0], ['velocityCount', 0],
      ['entropyBits', -1], ['entropyBits', 6], ['entropyMinLength', 0], ['entropyMinLength', 41],
    ]) {
      const badThreshold = { ...risk, thresholds: { ...risk.thresholds, [field]: value } };
      assert.throws(() => parseRisk(JSON.stringify(badThreshold)), (error) =>
        error instanceof RecordError && error.message === `bad ${field}`);
    }
    const band = (s) => JSON.stringify({ ...risk, thresholds: { ...risk.thresholds, structuring: s } });
    assert.throws(() => parseRisk(band([{ currency: 'eur', lowCents: 1, highCents: 2 }])), RecordError);
    assert.throws(() => parseRisk(band([{ currency: 'EUR', lowCents: 2, highCents: 1 }])), RecordError);
    assert.throws(() => parseRisk(band({ EUR: [1, 2] })), RecordError);
    const eur = { currency: 'EUR', lowCents: 900000, highCents: 1000000 };
    // FRAUDSCAN divides by ten before multiplying by nine.
    const rounded = { ...eur, highCents: 1000009 };
    assert.deepEqual(parseRisk(band([rounded])).thresholds.structuring, [rounded]);
    for (const lowCents of [899999, 900001, 900008]) {
      assert.throws(() => parseRisk(band([{ ...rounded, lowCents }])), /bad structuring band/);
    }
    const sek = { currency: 'SEK', lowCents: 9000000, highCents: 10000000 };
    assert.deepEqual(parseRisk(band([eur, sek])).thresholds.structuring, [eur, sek]);
    assert.throws(() => parseRisk(band([eur, { ...eur, highCents: 1100000 }])), /duplicate structuring currency/);
    assert.throws(() => parseRisk(band([{ currency: 'EUR', lowCents: 0.5, highCents: 2 }])), /bad structuring band/);
    assert.throws(() => parseRisk(band([{ currency: 'EUR', lowCents: 1, highCents: 2.5 }])), /bad structuring band/);
    assert.throws(() => parseRisk(band([{ currency: 'EUR', lowCents: 1, highCents: Number.MAX_SAFE_INTEGER + 1 }])),
      /bad structuring band/);
  });
});


it('rejects repeated fields in a legacy job summary', () => {
  const valid = [
    'ALZ-SUMMARY=1', 'JOB=j-example', 'RECORDS=2', 'ACCEPTED=1', 'REJECTED=1',
    'TOTAL-EUR=1200', 'LEDGER-ENTRIES=2', `LEDGER-HEAD=${'a'.repeat(64)}`, 'SELFTEST=PASS', 'RC=4',
  ].join('\n');
  for (const repeated of ['RECORDS=2', 'RECORDS=999', 'TOTAL-EUR=3']) {
    assert.throws(() => parseSummary(`${valid}\n${repeated}\n`), /duplicate summary field/i);
  }
  assert.equal(parseSummary(`${valid}\n`).totalsByCurrency.EUR, '1200');
});
