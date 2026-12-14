import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile, utimes, stat, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SpendLedger, LedgerLockTimeoutError, createLedger } from './ledger.js';
import { SpendGate, SpendError, SpendDeniedError } from './gate.js';
import { DEFAULT_LENS_TIER, LENS_TIERS, resolveLensTier, isDefaultLensTier } from './lens-tier.js';
import * as publicApi from './index.js';

const dirs = [];

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delm-spend-test-'));
  dirs.push(dir);
  return dir;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeLedger(dir, overrides = {}) {
  return new SpendLedger({
    dir,
    pollMs: 2,
    lockWaitMs: 2000,
    lockStaleMs: 5000,
    ...overrides,
  });
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('SPEND-GUARD-V1 — TOCTOU and concurrency', () => {
  it('two concurrent spenders -> exactly one winner', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 100 });
    let actionsRun = 0;

    const attempts = [0, 1].map(() =>
      gate.run({ tag: 'decider', estimate: 100 }, async () => {
        actionsRun += 1;
        await sleep(30);
        return 100;
      }),
    );
    const settled = await Promise.allSettled(attempts);
    const winners = settled.filter((s) => s.status === 'fulfilled');
    const losers = settled.filter((s) => s.status === 'rejected');

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBeInstanceOf(SpendDeniedError);
    expect(losers[0].reason.reason).toBe('budget_exhausted');
    expect(actionsRun).toBe(1);

    const snap = await ledger.status();
    expect(snap.spent).toBe(100);
    expect(snap.held).toBe(0);
    expect(snap.records.filter((r) => r.recordedAt !== null)).toHaveLength(1);
  });

  it('ledger reserve check-and-record is atomic under concurrent callers', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);

    const [a, b] = await Promise.all([
      ledger.reserve({ amount: 50, tag: 'llm-tokens', ttlMs: 5000, limit: 50 }),
      ledger.reserve({ amount: 50, tag: 'llm-tokens', ttlMs: 5000, limit: 50 }),
    ]);

    const okCount = [a, b].filter((r) => r.ok).length;
    expect(okCount).toBe(1);
    const denied = [a, b].find((r) => !r.ok);
    expect(denied.reason).toBe('budget_exhausted');

    const snap = await ledger.status();
    expect(snap.held).toBe(50);
    expect(snap.reservedCount).toBe(1);
  });

  it('two concurrent fixed spends -> exactly one winner (atomic check-and-record)', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 25 });

    const settled = await Promise.allSettled([
      gate.spend({ tag: 'decider', amount: 25 }),
      gate.spend({ tag: 'decider', amount: 25 }),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const losers = settled.filter((s) => s.status === 'rejected');
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBeInstanceOf(SpendDeniedError);

    const snap = await ledger.status();
    expect(snap.spent).toBe(25);
    expect(snap.held).toBe(0);
  });
});

describe('SPEND-GUARD-V1 — TTL sweep and stale takeover', () => {
  it('stale-reservation takeover reclaims an expired hold', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir, { ttlMs: 30 });

    const first = await ledger.reserve({ amount: 50, tag: 'verify-lens', ttlMs: 30, limit: 50 });
    expect(first.ok).toBe(true);

    // While the hold is live, a concurrent spender is denied.
    const blocked = await ledger.reserve({ amount: 50, tag: 'verify-lens', ttlMs: 30, limit: 50 });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('budget_exhausted');

    await sleep(70);

    // Expired reservation is swept and its slot is taken over atomically.
    const taken = await ledger.takeover(first.reservation.id, { limit: 50, ttlMs: 5000 });
    expect(taken.ok).toBe(true);
    expect(taken.tookOver).toBe(first.reservation.id);
    expect(taken.reservation.id).not.toBe(first.reservation.id);
    expect(taken.reservation.tag).toBe('verify-lens');
    expect(taken.reservation.amount).toBe(50);

    const snap = await ledger.status();
    const oldRecord = snap.records.find((r) => r.id === first.reservation.id);
    expect(oldRecord.status).toBe('swept');
    expect(oldRecord.takenOverBy).toBe(taken.reservation.id);
    expect(snap.held).toBe(50);
    expect(snap.spent).toBe(0);

    // Releasing the stale reservation is a harmless no-op.
    const staleRelease = await ledger.release(first.reservation.id);
    expect(staleRelease.ok).toBe(true);
    expect(staleRelease.released).toBe(false);
    expect(staleRelease.status).toBe('swept');
  });

  it('a later reserve auto-sweeps an expired reservation and succeeds', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir, { ttlMs: 25 });

    const first = await ledger.reserve({ amount: 10, tag: 'decider', limit: 10 });
    expect(first.ok).toBe(true);
    await sleep(55);

    const second = await ledger.reserve({ amount: 10, tag: 'decider', limit: 10 });
    expect(second.ok).toBe(true);

    const snap = await ledger.status();
    expect(snap.records.find((r) => r.id === first.reservation.id).status).toBe('swept');
    expect(snap.held).toBe(10);
  });

  it('takes over a stale mkdir lock via mtime heartbeat staleness', async () => {
    const dir = await tempDir();
    const lockDir = path.join(dir, 'ledger.lock');
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    const hbPath = path.join(lockDir, 'hb');
    await writeFile(hbPath, 'crashed-peer:1', { mode: 0o600 });
    const old = new Date(Date.now() - 10_000);
    await utimes(hbPath, old, old);

    const ledger = makeLedger(dir, { lockStaleMs: 100, lockWaitMs: 1000, pollMs: 5 });
    const res = await ledger.reserve({ amount: 5, tag: 'decider', ttlMs: 5000, limit: 10 });
    expect(res.ok).toBe(true);

    const snap = await ledger.status();
    expect(snap.held).toBe(5);
    // Stale lock dir was renamed away and cleaned up; fresh lock is released.
    const entries = await readdir(dir);
    expect(entries.some((e) => e.startsWith('ledger.lock.taken-'))).toBe(false);
    expect(entries.includes('ledger.lock')).toBe(false);
  });
});

describe('SPEND-GUARD-V1 — idempotent release and record lifecycle', () => {
  it('double release is idempotent and never double-frees budget', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);

    const r = await ledger.reserve({ amount: 40, tag: 'llm-tokens', ttlMs: 5000, limit: 40 });
    expect(r.ok).toBe(true);

    const first = await ledger.release(r.reservation.id);
    expect(first.ok).toBe(true);
    expect(first.released).toBe(true);

    const second = await ledger.release(r.reservation.id);
    expect(second.ok).toBe(true);
    expect(second.released).toBe(false);
    expect(second.idempotent).toBe(true);

    // The full budget is back exactly once: a fresh 40-unit hold succeeds.
    const again = await ledger.reserve({ amount: 40, tag: 'llm-tokens', ttlMs: 5000, limit: 40 });
    expect(again.ok).toBe(true);
    const snap = await ledger.status();
    expect(snap.spent).toBe(0);
    expect(snap.held).toBe(40);
  });

  it('reserve -> record -> release keeps the honest actual spend; record is idempotent', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);

    const r = await ledger.reserve({ amount: 10, tag: 'verify-lens', ttlMs: 5000, limit: 10 });
    expect(r.ok).toBe(true);

    const rec = await ledger.record(r.reservation.id, { actualAmount: 4 });
    expect(rec.ok).toBe(true);
    expect(rec.idempotent).toBe(false);
    expect(rec.spent).toBe(4);

    // A second record never double-counts.
    const rec2 = await ledger.record(r.reservation.id, { actualAmount: 99 });
    expect(rec2.ok).toBe(true);
    expect(rec2.idempotent).toBe(true);

    const rel = await ledger.release(r.reservation.id);
    expect(rel.ok).toBe(true);
    expect(rel.settled).toBe(true);

    const snap = await ledger.status();
    expect(snap.spent).toBe(4);
    expect(snap.held).toBe(0);

    const usable = await ledger.reserve({ amount: 6, tag: 'decider', ttlMs: 5000, limit: 10 });
    expect(usable.ok).toBe(true);
    const denied = await ledger.reserve({ amount: 1, tag: 'decider', ttlMs: 5000, limit: 10 });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('budget_exhausted');
  });

  it('tracks reservation tags in status', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);

    const a = await ledger.reserve({ amount: 3, tag: 'decider:classify', ttlMs: 5000, limit: 100 });
    const b = await ledger.reserve({ amount: 5, tag: 'verify-lens', ttlMs: 5000, limit: 100 });
    expect(a.reservation.tag).toBe('decider:classify');
    expect(b.reservation.tag).toBe('verify-lens');

    const snap = await ledger.status();
    expect(snap.tags['decider:classify']).toEqual({ spent: 0, held: 3, reservations: 1 });
    expect(snap.tags['verify-lens']).toEqual({ spent: 0, held: 5, reservations: 1 });
  });
});

describe('SPEND-GUARD-V1 — SpendGate armed by default, fail closed, honest telemetry', () => {
  it('is armed by default and fails closed when spend cannot be reserved', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir, { lockWaitMs: 80, pollMs: 5, lockStaleMs: 60_000 });
    const gate = new SpendGate({ ledger, budget: 10, armed: false });
    expect(gate.armed).toBe(true);

    // Budget construct: amount above the constructor budget is denied, action never runs.
    let ran = 0;
    await expect(
      gate.run({ tag: 'decider', estimate: 11 }, async () => {
        ran += 1;
        return 11;
      }),
    ).rejects.toBeInstanceOf(SpendDeniedError);
    expect(ran).toBe(0);

    // Unreservable store: a live peer lock cannot be acquired within lockWaitMs.
    const lockDir = path.join(dir, 'ledger.lock');
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(lockDir, 'hb'), 'live-peer:1', { mode: 0o600 });

    const events = [];
    const gate2 = new SpendGate({ ledger, budget: 10, onEvent: (e) => events.push(e) });
    let ran2 = 0;
    await expect(
      gate2.run({ tag: 'verify-lens', estimate: 5 }, async () => {
        ran2 += 1;
        return { amount: 2 };
      }),
    ).rejects.toMatchObject({ name: 'SpendDeniedError', reason: 'unreservable' });
    expect(ran2).toBe(0);
    expect(events.some((e) => e.type === 'spend.denied' && e.reason === 'unreservable')).toBe(true);

    await rm(lockDir, { recursive: true, force: true });

    // Broken storage path (dir is a regular file) also fails closed.
    const badPath = path.join(dir, 'not-a-dir');
    await writeFile(badPath, 'x', { mode: 0o600 });
    const brokenLedger = new SpendLedger({ dir: badPath, pollMs: 2, lockWaitMs: 50 });
    const gate3 = new SpendGate({ ledger: brokenLedger, budget: 10 });
    let ran3 = 0;
    await expect(
      gate3.run({ tag: 'decider', estimate: 1 }, async () => {
        ran3 += 1;
        return 1;
      }),
    ).rejects.toMatchObject({ name: 'SpendDeniedError', reason: 'unreservable' });
    expect(ran3).toBe(0);
  });

  it('requires a budget constructor parameter', () => {
    const ledger = { reserve() {}, record() {}, release() {}, charge() {} };
    expect(() => new SpendGate({ ledger })).toThrow(SpendError);
    expect(() => new SpendGate({ ledger, budget: 0 })).toThrow(SpendError);
    expect(() => new SpendGate({ ledger, budget: Number.NaN })).toThrow(SpendError);
    expect(() => new SpendGate({ budget: 10 })).toThrow(SpendError);
  });

  it('emits honest telemetry: records the actual spend, not the estimate', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const events = [];
    const gate = new SpendGate({ ledger, budget: 10, onEvent: (e) => events.push(e) });
    expect(gate.lensTier).toBe('light');

    const out = await gate.run({ tag: 'decider', estimate: 10 }, async () => ({ amount: 3 }));
    expect(out.ok).toBe(true);
    expect(out.actual).toBe(3);
    expect(out.lensTier).toBe('light');

    expect(events.map((e) => e.type)).toEqual(['spend.reserved', 'spend.recorded', 'spend.released']);
    const recorded = events.find((e) => e.type === 'spend.recorded');
    expect(recorded.estimate).toBe(10);
    expect(recorded.actual).toBe(3);
    expect(recorded.lensTier).toBe('light');
    expect(recorded.overage).toBe(0);

    const snap = await ledger.status();
    expect(snap.spent).toBe(3);
    expect(snap.held).toBe(0);

    // The remaining 7 units are usable; the next spend is denied and reported.
    const ok = await gate.spend({ tag: 'decider', amount: 7 });
    expect(ok.ok).toBe(true);
    await expect(gate.spend({ tag: 'decider', amount: 1 })).rejects.toBeInstanceOf(SpendDeniedError);
    expect(gate.events.some((e) => e.type === 'spend.denied' && e.reason === 'budget_exhausted' && e.tag === 'decider')).toBe(true);
  });

  it('releases the hold and emits telemetry when the wrapped action throws', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const events = [];
    const gate = new SpendGate({ ledger, budget: 10, onEvent: (e) => events.push(e) });

    await expect(
      gate.run({ tag: 'decider', estimate: 6 }, async () => {
        throw new Error('action boom');
      }),
    ).rejects.toThrow('action boom');

    const snap = await ledger.status();
    expect(snap.spent).toBe(0);
    expect(snap.held).toBe(0);
    expect(events.map((e) => e.type)).toEqual(['spend.reserved', 'spend.released']);
    const released = events.find((e) => e.type === 'spend.released');
    expect(released.reason).toBe('action_failed');
    expect(released.releaseOk).toBe(true);
  });

  it('records an overage honestly when actual spend exceeds the estimate', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 10 });

    const out = await gate.run({ tag: 'decider', estimate: 4 }, async () => 9);
    expect(out.actual).toBe(9);
    const recorded = gate.events.find((e) => e.type === 'spend.recorded');
    expect(recorded.overage).toBe(5);

    const snap = await ledger.status();
    expect(snap.spent).toBe(9);
    await expect(gate.spend({ tag: 'decider', amount: 2 })).rejects.toBeInstanceOf(SpendDeniedError);
  });
});

describe('SPEND-GUARD-V1 — lens tier default and storage hygiene', () => {
  it('DEFAULT_LENS_TIER is light so the battery cannot multiply spend silently', () => {
    expect(DEFAULT_LENS_TIER).toBe('light');
    expect(resolveLensTier()).toBe('light');
    expect(resolveLensTier(undefined)).toBe('light');
    expect(isDefaultLensTier()).toBe(true);
    expect(LENS_TIERS).toContain('light');
    expect(() => resolveLensTier('ultra')).toThrow();
    expect(() => resolveLensTier('')).toThrow();
  });

  it('writes the ledger file with 0600 permissions and leaves no temp files', async () => {
    const dir = await tempDir();
    const ledger = makeLedger(dir);
    const r = await ledger.reserve({ amount: 2, tag: 'llm-tokens', ttlMs: 5000, limit: 10 });
    expect(r.ok).toBe(true);

    const file = path.join(dir, 'ledger.json');
    const st = await stat(file);
    expect(st.mode & 0o777).toBe(0o600);

    const entries = await readdir(dir);
    expect(entries).toContain('ledger.json');
    expect(entries.some((e) => e.endsWith('.tmp'))).toBe(false);
    expect(entries.includes('ledger.lock')).toBe(false);
  });

  it('exports the public API barrel', () => {
    expect(typeof publicApi.SpendLedger).toBe('function');
    expect(typeof publicApi.createLedger).toBe('function');
    expect(typeof publicApi.SpendGate).toBe('function');
    expect(typeof publicApi.resolveLensTier).toBe('function');
    expect(publicApi.DEFAULT_LENS_TIER).toBe('light');
    expect(typeof publicApi.SpendDeniedError).toBe('function');
    expect(typeof publicApi.LedgerLockTimeoutError).toBe('function');
    expect(createLedger({ dir: os.tmpdir() })).toBeInstanceOf(SpendLedger);
  });
});
