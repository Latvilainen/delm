// DELM-CORE-CARVE-V1 — the receipts export (frozen-copy port; chain-free).
//
// A receipt is a deterministic, board-derived record of one run/task:
//
//   - `contentHash` is sha256 over the CANONICAL JSON of the receipt body
//     (object keys sorted recursively; deterministic and key-order stable).
//   - `anchor` is a RESERVED object field, ready for a future external
//     anchoring adapter (an ERC-8004 adapter is a MAY-stub — NOT implemented
//     here). This module carries NO chain dependency: no ethers/viem, no
//     network, no keys. The `anchor` field is deliberately OUTSIDE the content
//     hash so an adapter can attach a proof later without invalidating the
//     body hash.
//
// Receipt body (everything except `contentHash` and `anchor`):
//
//   { version, type: 'delm-receipt', runId, taskId, goal,
//     entries: [{ kind, fields }],          // task board entries, board order
//     counts: { facts, fails, dones },      // derived from those entries
//     verdicts: [{ lens, pass, ... }],      // lens verdicts, dispatch order
//     consensus: { converged, defects } | null,
//     passed, issuedAt }
//
// API: buildReceipt(options), verifyReceipt(receipt), and the small hash
// helpers canonicalJson(value) / contentHash(value).

import { createHash } from 'node:crypto';
import { selectTaskEntries } from './board.js';

export const RECEIPT_VERSION = 1;
export const RECEIPT_TYPE = 'delm-receipt';

// Reserved anchor placeholder: the receipt carries hash + this object ONLY.
export function makeReservedAnchor() {
  return { status: 'reserved', scheme: null, ref: null };
}

// Canonical JSON: recursively sorted object keys, JSON scalar encoding,
// undefined / function / symbol object properties omitted (JSON semantics),
// array holes rendered as null. Deterministic for any JSON-shaped value.
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'bigint') return JSON.stringify(value.toString());
  if (t === 'undefined' || t === 'function' || t === 'symbol') return 'null';
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalJson(item),
    );
    return `[${items.join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter((k) => {
        const v = value[k];
        return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol';
      })
      .sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${pairs.join(',')}}`;
  }
  return JSON.stringify(String(value));
}

// The small hash helper: sha256 hex over the canonical JSON of `value`.
export function contentHash(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

const VERDICT_KEYS = [
  'lens',
  'pass',
  'evidence',
  'note',
  'severity',
  'abstain',
  'advisory',
  'failClosed',
  'alignment',
  'score',
  'confidence',
  'instance',
];

function normalizeVerdict(verdict) {
  if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) return null;
  const out = {};
  for (const key of VERDICT_KEYS) {
    if (verdict[key] !== undefined) out[key] = verdict[key];
  }
  out.pass = verdict.pass === true;
  return out;
}

function normalizeConsensus(consensusInput) {
  if (!consensusInput || typeof consensusInput !== 'object' || Array.isArray(consensusInput)) {
    return null;
  }
  return {
    converged: consensusInput.converged === true,
    defects: Array.isArray(consensusInput.defects) ? consensusInput.defects : [],
  };
}

// Build a receipt from a board + lens verdicts.
//
// Options:
//   runId, taskId, goalName (or goal: string | { name }), issuedAt
//   boardEntries  parsed board entries (task entries selected via taskId)
//   entries       explicit entry list (overrides boardEntries selection)
//   verdicts      lens verdicts (normalized to known fields)
//   consensus     { converged, defects } | null
//   passed        explicit boolean override; else derived from verdicts+consensus
//   anchor        explicit anchor object; else the reserved placeholder
//   extra         extra body fields (never overrides built-in keys/anchor/hash)
//
// Deterministic: no clock is read here — pass issuedAt explicitly if wanted.
export function buildReceipt(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('buildReceipt requires an options object');
  }
  const {
    runId = null,
    taskId = null,
    goalName = null,
    goal = null,
    boardEntries = [],
    entries = null,
    verdicts = [],
    consensus: consensusInput = null,
    passed: passedInput,
    issuedAt = null,
    anchor: anchorInput = undefined,
    extra = null,
  } = input;

  const goalLabel =
    goalName !== null && goalName !== undefined
      ? goalName
      : goal && typeof goal === 'object'
        ? goal.name !== undefined
          ? goal.name
          : null
        : goal !== undefined
          ? goal
          : null;

  const selected = Array.isArray(entries) ? entries : selectTaskEntries(boardEntries, taskId);
  const normalizedEntries = selected
    .filter((e) => e && typeof e === 'object' && typeof e.kind === 'string' && e.kind !== 'UNKNOWN')
    .map((e) => ({ kind: e.kind, fields: { ...(e.fields || {}) } }));
  const counts = {
    facts: normalizedEntries.filter((e) => e.kind === 'FACT').length,
    fails: normalizedEntries.filter((e) => e.kind === 'FAIL').length,
    dones: normalizedEntries.filter((e) => e.kind === 'DONE').length,
  };
  const normalizedVerdicts = (Array.isArray(verdicts) ? verdicts : [])
    .map(normalizeVerdict)
    .filter(Boolean);
  const consensusNorm = normalizeConsensus(consensusInput);
  let passed;
  if (typeof passedInput === 'boolean') {
    passed = passedInput;
  } else {
    passed =
      normalizedVerdicts.length > 0 &&
      normalizedVerdicts.every((v) => v.pass === true) &&
      (!consensusNorm || consensusNorm.converged === true);
  }

  const body = {
    version: RECEIPT_VERSION,
    type: RECEIPT_TYPE,
    runId: runId === undefined ? null : runId,
    taskId: taskId === undefined ? null : taskId,
    goal: goalLabel === undefined ? null : goalLabel,
    entries: normalizedEntries,
    counts,
    verdicts: normalizedVerdicts,
    consensus: consensusNorm,
    passed,
    issuedAt: issuedAt === undefined ? null : issuedAt,
  };
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (key === 'contentHash' || key === 'anchor' || key in body) continue;
      if (value !== undefined) body[key] = value;
    }
  }
  const hash = contentHash(body);
  const anchor =
    anchorInput && typeof anchorInput === 'object' && !Array.isArray(anchorInput)
      ? { ...anchorInput }
      : makeReservedAnchor();
  return { ...body, contentHash: hash, anchor };
}

// Verify a receipt: recompute the content hash over the body (everything
// except `contentHash` and the reserved `anchor`) and check the reserved
// anchor object is present. Returns
// { valid, expectedHash, actualHash, hashMatches, anchorPresent, reason }.
export function verifyReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      valid: false,
      expectedHash: null,
      actualHash: null,
      hashMatches: false,
      anchorPresent: false,
      reason: 'not-a-receipt-object',
    };
  }
  const { contentHash: actualHash, anchor, ...body } = receipt;
  const anchorPresent =
    !!anchor && typeof anchor === 'object' && !Array.isArray(anchor);
  const expectedHash = contentHash(body);
  const actual = typeof actualHash === 'string' ? actualHash : null;
  const hashMatches = actual !== null && actual === expectedHash;
  let reason = 'ok';
  if (!hashMatches) reason = 'contentHash mismatch';
  else if (!anchorPresent) reason = 'reserved anchor object missing';
  return {
    valid: hashMatches && anchorPresent,
    expectedHash,
    actualHash: actual,
    hashMatches,
    anchorPresent,
    reason,
  };
}
