import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createLedger, SpendGate, SpendDeniedError, SpendError } from '../spend/index.js';
import { normalizeUsage, usageFromEvents, recordSessionSpend } from './telemetry.js';

const dirs = [];

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delm-dispatch-telemetry-'));
  dirs.push(dir);
  return dir;
}

async function makeLedger(dir, overrides = {}) {
  return createLedger({
    dir,
    pollMs: 1,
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

const COST_USAGE = {
  input: 137,
  output: 5,
  cacheRead: 6528,
  cacheWrite: 0,
  totalTokens: 6670,
  cost: { input: 0.000137, output: 0.00001, cacheRead: 0.0006528, cacheWrite: 0, total: 0.0007998 },
  cacheWrite1h: 0,
  reasoning: 0,
};

function assistantEnd(usage) {
  return {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage, stopReason: 'stop' },
  };
}

describe('PI-WORKER-DISPATCH-V1 — usage normalizer', () => {
  it('normalizes pi usage with declared cost (cost.total is USD)', () => {
    expect(normalizeUsage(COST_USAGE)).toEqual({
      input: 137,
      output: 5,
      cacheRead: 6528,
      cacheWrite: 0,
      totalTokens: 6670,
      costUsd: 0.0007998,
    });
  });

  it('missing cost object -> costUsd 0 (all-0 cost metadata case)', () => {
    const n = normalizeUsage({ input: 10, output: 4, cacheRead: 2, cacheWrite: 1, totalTokens: 17, cost: {} });
    expect(n).toEqual({ input: 10, output: 4, cacheRead: 2, cacheWrite: 1, totalTokens: 17, costUsd: 0 });
  });

  it('missing / null / empty usage -> all zeros', () => {
    const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0 };
    expect(normalizeUsage(undefined)).toEqual(zeros);
    expect(normalizeUsage(null)).toEqual(zeros);
    expect(normalizeUsage({})).toEqual(zeros);
  });

  it('derives totalTokens from parts when absent; accepts already-normalized usage', () => {
    expect(normalizeUsage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }).totalTokens).toBe(10);
    const normalized = normalizeUsage(COST_USAGE);
    expect(normalizeUsage(normalized)).toEqual(normalized);
  });

  it('usageFromEvents takes the LAST assistant message_end (ignores non-assistant, tolerates no events)', () => {
    const events = [
      { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } },
      assistantEnd({ input: 1, output: 1, totalTokens: 2 }),
      { type: 'message_end', message: { role: 'toolResult', toolName: 'x' } },
      assistantEnd(COST_USAGE),
    ];
    expect(usageFromEvents(events)).toEqual({
      input: 137,
      output: 5,
      cacheRead: 6528,
      cacheWrite: 0,
      totalTokens: 6670,
      costUsd: 0.0007998,
    });
    expect(usageFromEvents([])).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costUsd: 0,
    });
    // Accepts a collectSession-shaped object too.
    expect(usageFromEvents({ events }).totalTokens).toBe(6670);
  });
});

describe('PI-WORKER-DISPATCH-V1 — telemetry -> SPEND-GUARD-V1 choke point', () => {
  it('records session spend through SpendGate: readable from the real ledger', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 10000 });
    const usage = usageFromEvents([assistantEnd(COST_USAGE)]);

    const res = await recordSessionSpend(usage, gate, {
      taskId: 'w0g0',
      tag: 'dispatch:w0g0',
      retries: { count: 3, starts: [{}, {}, {}], ends: [] },
    });

    expect(res.ok).toBe(true);
    expect(res.route).toBe('gate');
    expect(res.unit).toBe('tokens');
    expect(res.amount).toBe(6670);
    expect(res.taskId).toBe('w0g0');
    expect(res.tag).toBe('dispatch:w0g0');
    expect(res.retries).toBe(3);
    expect(res.reservationId).toBeTruthy();
    expect(res.usage.costUsd).toBe(0.0007998);

    const snap = await ledger.status();
    expect(snap.spent).toBe(6670);
    expect(snap.held).toBe(0);
    expect(snap.records).toHaveLength(1);
    expect(snap.records[0].recordedAmount).toBe(6670);
    expect(snap.records[0].tag).toBe('dispatch:w0g0');
  });

  it('defaults the tag to dispatch:<taskId> and counts numeric retries', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 1000 });
    const res = await recordSessionSpend({ totalTokens: 120, costUsd: 0.01 }, gate, {
      taskId: 't9',
      retries: 2,
    });
    expect(res.tag).toBe('dispatch:t9');
    expect(res.retries).toBe(2);
    expect(res.amount).toBe(120);
    const snap = await ledger.status();
    const rec = snap.records[0];
    expect(rec.tag).toBe('dispatch:t9');
    expect(rec.recordedAmount).toBe(120);
  });

  it('budget-denied gate fails closed with SpendDeniedError (nothing recorded)', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 100 });
    let caught;
    try {
      await recordSessionSpend({ totalTokens: 500, costUsd: 0.2 }, gate, { taskId: 't1', tag: 'dispatch:t1' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpendDeniedError);
    expect(caught.reason).toBe('budget_exhausted');
    expect(caught.tag).toBe('dispatch:t1');

    const snap = await ledger.status();
    expect(snap.spent).toBe(0);
    expect(snap.held).toBe(0);
    expect(snap.records).toHaveLength(0);
    expect(gate.events.some((e) => e.type === 'spend.denied')).toBe(true);
  });

  it('raw ledger path: reserve -> record -> release, metadata readable from the ledger', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const res = await recordSessionSpend(COST_USAGE, ledger, { taskId: 't2', retries: 2 });
    expect(res.ok).toBe(true);
    expect(res.route).toBe('ledger');
    expect(res.amount).toBe(6670);
    expect(res.retries).toBe(2);
    expect(res.released).toBe(true);

    const snap = await ledger.status();
    expect(snap.spent).toBe(6670);
    expect(snap.held).toBe(0);
    expect(snap.records).toHaveLength(1);
    const rec = snap.records[0];
    expect(rec.tag).toBe('dispatch:t2');
    expect(rec.recordedAmount).toBe(6670);
    expect(rec.status).toBe('released');
    expect(rec.meta.taskId).toBe('t2');
    expect(rec.meta.retries).toBe(2);
    expect(rec.meta.unit).toBe('tokens');
    expect(rec.meta.usage.costUsd).toBe(0.0007998);
  });

  it('unit=usd records costUsd as the spend unit', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const res = await recordSessionSpend(COST_USAGE, ledger, { taskId: 't3', unit: 'usd', tag: 'dispatch-usd' });
    expect(res.unit).toBe('usd');
    expect(res.amount).toBe(0.0007998);
    const snap = await ledger.status();
    expect(snap.spent).toBeCloseTo(0.0007998, 12);
    expect(snap.records[0].tag).toBe('dispatch-usd');
    expect(snap.records[0].meta.unit).toBe('usd');
  });

  it('zero-usage sessions still record an honest 0 spend unit', async () => {
    const dir = await tempDir();
    const ledger = await makeLedger(dir);
    const gate = new SpendGate({ ledger, budget: 50 });
    const res = await recordSessionSpend(normalizeUsage(null), gate, { taskId: 't0' });
    expect(res.amount).toBe(0);
    const snap = await ledger.status();
    expect(snap.spent).toBe(0);
    expect(snap.records).toHaveLength(1);
    expect(snap.records[0].recordedAmount).toBe(0);
  });

  it('raw ledger denial fails closed with SpendDeniedError (record never called)', async () => {
    const record = vi.fn();
    const release = vi.fn();
    const fakeLedger = {
      reserve: async () => ({ ok: false, reason: 'budget_exhausted', spent: 90, held: 10 }),
      record,
      release,
    };
    let caught;
    try {
      await recordSessionSpend({ totalTokens: 50 }, fakeLedger, { taskId: 'deny' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpendDeniedError);
    expect(caught.reason).toBe('budget_exhausted');
    expect(record).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('raw ledger storage error fails closed with SpendError (cause attached)', async () => {
    const boom = new Error('storage down');
    const fakeLedger = {
      reserve: async () => {
        throw boom;
      },
      record: vi.fn(),
      release: vi.fn(),
    };
    let caught;
    try {
      await recordSessionSpend({ totalTokens: 10 }, fakeLedger, { taskId: 'err' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpendError);
    expect(caught.message).toContain('storage down');
    expect(caught.cause).toBe(boom);
    expect(fakeLedger.record).not.toHaveBeenCalled();
  });

  it('record failure releases the hold and throws SpendError', async () => {
    const release = vi.fn(async () => ({ ok: true }));
    const fakeLedger = {
      reserve: async () => ({ ok: true, reservation: { id: 'res_1' } }),
      record: async () => ({ ok: false, reason: 'record_failed' }),
      release,
    };
    await expect(recordSessionSpend({ totalTokens: 10 }, fakeLedger, { taskId: 'recfail' })).rejects.toBeInstanceOf(
      SpendError,
    );
    expect(release).toHaveBeenCalledWith('res_1');
  });

  it('record throw releases the hold and throws SpendError', async () => {
    const release = vi.fn(async () => ({ ok: true }));
    const boom = new Error('disk full');
    const fakeLedger = {
      reserve: async () => ({ ok: true, reservation: { id: 'res_2' } }),
      record: async () => {
        throw boom;
      },
      release,
    };
    let caught;
    try {
      await recordSessionSpend({ totalTokens: 10 }, fakeLedger, { taskId: 'recthrow' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SpendError);
    expect(caught.cause).toBe(boom);
    expect(release).toHaveBeenCalledWith('res_2');
  });

  it('rejects a target that is neither a gate nor a ledger', async () => {
    await expect(recordSessionSpend({ totalTokens: 1 }, {}, { taskId: 'x' })).rejects.toBeInstanceOf(SpendError);
    await expect(recordSessionSpend({ totalTokens: 1 }, null, { taskId: 'x' })).rejects.toBeInstanceOf(SpendError);
  });
});
