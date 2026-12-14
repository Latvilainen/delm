import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { renderEntry, parseBoard } from './board.js';
import { runLenses, consensus } from './lenses.js';
import {
  RECEIPT_VERSION,
  RECEIPT_TYPE,
  makeReservedAnchor,
  canonicalJson,
  contentHash,
  buildReceipt,
  verifyReceipt,
} from './receipts.js';

function sampleBoard() {
  return parseBoard(
    [
      renderEntry('ITEM', { id: 't1', subject: 'carve', detail: 'do the thing' }),
      renderEntry('CLAIM', { item: 't1', agent: 'worker:t1' }),
      renderEntry('FACT', { text: 'fact one', scope: 'src', basis: 'ran tests', refs: 'src/board.js' }),
      renderEntry('FAIL', { item: 't1', text: 'approach two fails', scope: 'src', basis: 'exit 1', refs: 'src/claims.js' }),
      renderEntry('DONE', { item: 't1', summary: 'done', refs: 'src/board.js' }),
    ].join('\n'),
  );
}

async function sampleLenses(boardEntries) {
  return runLenses({
    goal: { name: 'carve', taskId: 't1', risk: 'implementation' },
    boardEntries,
    lensEvaluators: {
      tests: () => ({ pass: true, evidence: 'tests exit 0', note: 'clean' }),
      git: () => ({ pass: true, evidence: 'staged', note: 'clean' }),
      skeptic: () => ({ pass: true, evidence: 'claims hold', note: 'clean' }),
    },
  });
}

describe('DELM-CORE-CARVE-V1 — canonical JSON + content hash', () => {
  it('canonicalizes deterministically with recursively sorted keys', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(canonicalJson({ a: { c: 3, d: 2 }, b: 1 })).toBe(canonicalJson({ b: 1, a: { d: 2, c: 3 } }));
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson({ z: undefined, a: 1 })).toBe('{"a":1}');
    expect(canonicalJson({ a: [1, undefined, null] })).toBe('{"a":[1,null,null]}');
    expect(canonicalJson('x')).toBe('"x"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson({ n: Number.NaN })).toBe('{"n":null}');
  });

  it('contentHash is sha256 over canonical JSON, key-order stable', () => {
    const body = { b: [1, 2, { z: true, a: null }], a: 'text', n: 42 };
    const expected = createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
    expect(contentHash(body)).toBe(expected);
    expect(contentHash(body)).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ b: 2, a: 1 }));
    expect(contentHash({ a: 1 })).not.toBe(contentHash({ a: 2 }));
  });
});

describe('DELM-CORE-CARVE-V1 — receipt build + verify', () => {
  it('builds a board-derived receipt with contentHash and reserved anchor', async () => {
    const boardEntries = sampleBoard();
    const lensResult = await sampleLenses(boardEntries);
    const receipt = buildReceipt({
      runId: 'run-1',
      taskId: 't1',
      goalName: 'carve',
      boardEntries,
      verdicts: lensResult.verdicts,
      consensus: lensResult.consensus,
      issuedAt: '2026-12-14T00:00:00.000Z',
    });

    expect(receipt.version).toBe(RECEIPT_VERSION);
    expect(receipt.type).toBe(RECEIPT_TYPE);
    expect(receipt.runId).toBe('run-1');
    expect(receipt.taskId).toBe('t1');
    expect(receipt.goal).toBe('carve');
    expect(receipt.passed).toBe(true);
    expect(receipt.issuedAt).toBe('2026-12-14T00:00:00.000Z');
    expect(receipt.counts).toEqual({ facts: 1, fails: 1, dones: 1 });
    expect(receipt.entries.map((e) => e.kind)).toEqual(['ITEM', 'CLAIM', 'FACT', 'FAIL', 'DONE']);
    expect(receipt.verdicts.map((v) => v.lens)).toEqual(['tests', 'git', 'skeptic']);
    expect(receipt.verdicts.every((v) => v.pass === true)).toBe(true);
    expect(receipt.consensus).toEqual({ converged: true, defects: [] });

    expect(receipt.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(receipt.anchor).toEqual({ status: 'reserved', scheme: null, ref: null });
    expect(receipt.anchor).toEqual(makeReservedAnchor());

    const { contentHash: hash, anchor, ...body } = receipt;
    expect(hash).toBe(contentHash(body));

    const verified = verifyReceipt(receipt);
    expect(verified.valid).toBe(true);
    expect(verified.hashMatches).toBe(true);
    expect(verified.anchorPresent).toBe(true);
    expect(verified.expectedHash).toBe(receipt.contentHash);
    expect(verified.actualHash).toBe(receipt.contentHash);
    expect(verified.reason).toBe('ok');

    // JSON round-trip keeps the receipt verifiable.
    expect(verifyReceipt(JSON.parse(JSON.stringify(receipt))).valid).toBe(true);
  });

  it('verifyReceipt detects tampering and missing reserved anchor', async () => {
    const boardEntries = sampleBoard();
    const lensResult = await sampleLenses(boardEntries);
    const receipt = buildReceipt({
      runId: 'run-1',
      taskId: 't1',
      boardEntries,
      verdicts: lensResult.verdicts,
      consensus: consensus(lensResult.verdicts),
    });

    const tampered = { ...receipt, passed: false };
    const v1 = verifyReceipt(tampered);
    expect(v1.valid).toBe(false);
    expect(v1.hashMatches).toBe(false);
    expect(v1.reason).toMatch(/contentHash mismatch/);

    const badHash = { ...receipt, contentHash: '0'.repeat(64) };
    const v2 = verifyReceipt(badHash);
    expect(v2.valid).toBe(false);
    expect(v2.hashMatches).toBe(false);
    expect(v2.actualHash).toBe('0'.repeat(64));
    expect(v2.expectedHash).toBe(receipt.contentHash);

    const noAnchor = { ...receipt };
    delete noAnchor.anchor;
    const v3 = verifyReceipt(noAnchor);
    expect(v3.valid).toBe(false);
    expect(v3.hashMatches).toBe(true);
    expect(v3.anchorPresent).toBe(false);
    expect(v3.reason).toMatch(/anchor/);

    // The reserved anchor is OUTSIDE the body hash: an adapter can fill it later.
    const anchored = {
      ...receipt,
      anchor: { status: 'anchored', scheme: 'erc-8004', ref: 'proof-ref-1' },
    };
    const v4 = verifyReceipt(anchored);
    expect(v4.valid).toBe(true);
    expect(v4.hashMatches).toBe(true);

    expect(verifyReceipt(null).valid).toBe(false);
    expect(verifyReceipt('not-an-object').valid).toBe(false);
    expect(verifyReceipt({ ...receipt, anchor: 'bad' }).valid).toBe(false);
  });

  it('defaults the reserved anchor and accepts a caller-supplied anchor + extra body fields', () => {
    const custom = buildReceipt({
      runId: 'r',
      entries: [],
      verdicts: [],
      anchor: { status: 'anchored', scheme: 'erc-8004', ref: 'tx-1' },
      extra: { note: 'custom', version: 99, contentHash: 'evil', anchor: 'evil' },
    });
    expect(custom.anchor).toEqual({ status: 'anchored', scheme: 'erc-8004', ref: 'tx-1' });
    expect(custom.version).toBe(RECEIPT_VERSION);
    expect(custom.note).toBe('custom');
    expect(custom.contentHash).not.toBe('evil');
    expect(custom.passed).toBe(false); // no verdicts -> not passed
    expect(verifyReceipt(custom).valid).toBe(true);
    expect(() => buildReceipt(null)).toThrow(/options object/);
  });

  it('is deterministic across repeated builds and key-order variants', () => {
    const boardEntries = sampleBoard();
    const entryA = [{ kind: 'FACT', fields: { text: 'x', scope: 's', basis: 'b', refs: 'r' } }];
    const entryB = [{ kind: 'FACT', fields: { refs: 'r', basis: 'b', scope: 's', text: 'x' } }];
    const ra = buildReceipt({ runId: 'r', taskId: 't1', boardEntries: entryA, verdicts: [] });
    const rb = buildReceipt({ runId: 'r', taskId: 't1', boardEntries: entryB, verdicts: [] });
    expect(ra.contentHash).toBe(rb.contentHash);

    const base = buildReceipt({
      runId: 'r',
      taskId: 't1',
      boardEntries,
      verdicts: [{ lens: 'tests', pass: true, evidence: 'e', note: 'n' }],
    });
    const same = buildReceipt({
      runId: 'r',
      taskId: 't1',
      boardEntries: sampleBoard(),
      verdicts: [{ note: 'n', evidence: 'e', pass: true, lens: 'tests' }],
    });
    expect(same.contentHash).toBe(base.contentHash);

    const changed = buildReceipt({
      runId: 'r',
      taskId: 't1',
      boardEntries: sampleBoard(),
      verdicts: [{ lens: 'tests', pass: false, evidence: 'e', note: 'n' }],
    });
    expect(changed.contentHash).not.toBe(base.contentHash);
    expect(changed.passed).toBe(false);
  });

  it('scopes entries to the task (attributed + unattributed findings), excluding other tasks', () => {
    const boardEntries = parseBoard(
      [
        renderEntry('ITEM', { id: 't1', subject: 'one', detail: 'd' }),
        renderEntry('ITEM', { id: 't2', subject: 'two', detail: 'd' }),
        renderEntry('FACT', { text: 'global fact', scope: 's', basis: 'b', refs: 'r' }),
        renderEntry('FACT', { item: 't2', text: 't2 fact', scope: 's', basis: 'b', refs: 'r' }),
        renderEntry('DONE', { item: 't1', summary: 't1 done', refs: 'r' }),
        renderEntry('DONE', { item: 't2', summary: 't2 done', refs: 'r' }),
      ].join('\n'),
    );
    const t1 = buildReceipt({ taskId: 't1', boardEntries });
    expect(t1.entries.map((e) => e.kind)).toEqual(['ITEM', 'FACT', 'DONE']);
    expect(t1.entries.map((e) => e.fields.text || e.fields.summary || e.fields.subject)).toEqual([
      'one',
      'global fact',
      't1 done',
    ]);
    expect(t1.counts).toEqual({ facts: 1, fails: 0, dones: 1 });

    const all = buildReceipt({ boardEntries });
    expect(all.entries).toHaveLength(6);
    expect(all.counts).toEqual({ facts: 2, fails: 0, dones: 2 });
  });
});

describe('DELM-CORE-CARVE-V1 — receipts stay chain-free and network-free', () => {
  it('receipts.js has no chain/network dependency and keeps the reserved anchor field', async () => {
    const src = await readFile(new URL('./receipts.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"](ethers|viem|web3|node:https?|node:net|node:tls)['"]/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/learn|decay/i);
    expect(src).toMatch(/contentHash/);
    expect(src).toMatch(/anchor/i);
    expect(src).toMatch(/sha256/i);
  });
});
