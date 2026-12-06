// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnchorError, anchorSigner, signAnchor, verifyAnchor } from '../src/anchor.mjs';

test('signed sealing time must round-trip as a real UTC calendar instant', () => {
  const signer = anchorSigner(Buffer.alloc(32, 7));
  const fields = { job: 'fixture', entries: 0, head: '0'.repeat(64) };
  const sealedAt = '2024-02-29T23:59:59.999Z';
  const valid = signAnchor(signer, { ...fields, sealedAt });
  assert.equal(verifyAnchor(valid, signer.publicKey).sealedAt, sealedAt);

  for (const invalid of ['2025-02-29T23:59:59.999Z', '2024-04-31T12:00:00.000Z', '2024-01-01T24:00:00.000Z']) {
    const record = signAnchor(signer, { ...fields, sealedAt: invalid });
    assert.throws(() => verifyAnchor(record, signer.publicKey), (error) => error instanceof AnchorError && error.message === 'bad sealing time');
  }
});
