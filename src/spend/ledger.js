// SPEND-GUARD-V1 — atomic API-spend ledger.
//
// Tracks API spend units only (LLM tokens, decider calls, verify-lens runs).
// Amounts are abstract non-negative spend units, never currency.
//
// Storage is file-based: a ledger JSON file (mode 0600) guarded by a mkdir
// lock directory holding an mtime heartbeat file. Every mutation runs as one
// locked transaction: acquire lock -> read state -> sweep expired holds ->
// check budget -> record -> atomic rename write -> release lock. A stale
// lock (mtime heartbeat older than lockStaleMs) is taken over via atomic
// rename so a crashed writer cannot wedge the ledger forever.

import { mkdir, readFile, writeFile, rename, rm, stat, utimes, chmod } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const DATA_FILE = 'ledger.json';
const LOCK_DIR = 'ledger.lock';
const HB_FILE = 'hb';
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export const DEFAULT_TTL_MS = 60_000;
export const DEFAULT_LOCK_STALE_MS = 15_000;
export const DEFAULT_LOCK_WAIT_MS = 5_000;
export const DEFAULT_POLL_MS = 10;
export const DEFAULT_HEARTBEAT_MS = 1_000;

export class LedgerError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'LedgerError';
    if (options && options.cause !== undefined) this.cause = options.cause;
  }
}

export class LedgerLockTimeoutError extends LedgerError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'LedgerLockTimeoutError';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
}

function assertAmount(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new LedgerError(`${name} must be a finite non-negative number`);
  }
}

function assertTag(tag, name = 'tag') {
  if (typeof tag !== 'string' || tag.length === 0) {
    throw new LedgerError(`${name} must be a non-empty string`);
  }
}

function assertTtl(ttlMs) {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new LedgerError('ttlMs must be a positive finite number');
  }
}

async function pathAgeMs(target, now) {
  try {
    const st = await stat(target);
    return now - st.mtimeMs;
  } catch (err) {
    if (err && err.code === 'ENOENT') return Infinity;
    throw err;
  }
}

// Atomic mkdir lock with an mtime heartbeat and atomic stale takeover.
async function acquireLock(dir, opts) {
  const { lockStaleMs, lockWaitMs, pollMs, heartbeatMs } = opts;
  const lockPath = path.join(dir, LOCK_DIR);
  const hbPath = path.join(lockPath, HB_FILE);
  const owner = `${process.pid}:${Date.now()}:${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + lockWaitMs;

  for (;;) {
    let acquired = false;
    try {
      await mkdir(lockPath, { mode: DIR_MODE });
      acquired = true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw new LedgerError(`failed to acquire ledger lock: ${err && err.message ? err.message : err}`, { cause: err });
      }
    }

    if (acquired) {
      try {
        await writeFile(hbPath, owner, { mode: FILE_MODE, flag: 'wx' });
      } catch (err) {
        await rm(lockPath, { recursive: true, force: true });
        throw new LedgerError(`failed to write lock heartbeat: ${err && err.message ? err.message : err}`, { cause: err });
      }
      const timer = setInterval(() => {
        const now = new Date();
        utimes(hbPath, now, now).catch(() => {});
      }, heartbeatMs);
      if (typeof timer.unref === 'function') timer.unref();
      let released = false;
      return async function releaseLock() {
        if (released) return;
        released = true;
        clearInterval(timer);
        try {
          const current = await readFile(hbPath, 'utf8');
          if (current !== owner) return; // stolen by a stale-takeover peer: never delete their lock
        } catch {
          return;
        }
        try {
          await rm(lockPath, { recursive: true, force: true });
        } catch {
          // A peer may have taken the lock over between read and rm.
        }
      };
    }

    // Lock is held by someone else. Decide whether it is stale.
    const now = Date.now();
    const hbAge = await pathAgeMs(hbPath, now);
    const lockAge = hbAge === Infinity ? await pathAgeMs(lockPath, now) : hbAge;

    if (lockAge > lockStaleMs) {
      // Atomic same-filesystem rename: only one stealer can win.
      const takenPath = path.join(dir, `${LOCK_DIR}.taken-${now}-${randomBytes(4).toString('hex')}`);
      try {
        await rename(lockPath, takenPath);
        await rm(takenPath, { recursive: true, force: true });
      } catch {
        // Lost the takeover race (or the lock vanished); loop and re-check.
      }
      continue;
    }

    if (Date.now() >= deadline) {
      throw new LedgerLockTimeoutError(`ledger lock not acquired within ${lockWaitMs}ms`);
    }
    await sleep(Math.max(1, Math.min(pollMs, deadline - Date.now())));
  }
}

function emptyState() {
  return { version: 1, records: {} };
}

async function readState(dir) {
  const file = path.join(dir, DATA_FILE);
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return emptyState();
    throw new LedgerError(`failed to read ledger state: ${err && err.message ? err.message : err}`, { cause: err });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LedgerError(`corrupt ledger JSON: ${err && err.message ? err.message : err}`, { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.records || typeof parsed.records !== 'object') {
    throw new LedgerError('corrupt ledger state: missing records map');
  }
  return parsed;
}

async function writeState(dir, state) {
  const file = path.join(dir, DATA_FILE);
  const tmp = path.join(dir, `.${DATA_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  const body = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(tmp, body, { mode: FILE_MODE, flag: 'wx' });
  try {
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  // Defensive: keep the ledger file private even if the destination pre-existed.
  await chmod(file, FILE_MODE).catch(() => {});
}

function sweepExpired(state, now) {
  const swept = [];
  for (const rec of Object.values(state.records)) {
    if (rec.status === 'reserved' && rec.expiresAt <= now) {
      rec.status = 'swept';
      rec.sweptAt = now;
      swept.push(rec.id);
    }
  }
  return swept;
}

function summarize(state) {
  let spent = 0;
  let held = 0;
  let reservedCount = 0;
  const tags = {};
  for (const rec of Object.values(state.records)) {
    const tagKey = typeof rec.tag === 'string' ? rec.tag : 'default';
    if (!tags[tagKey]) tags[tagKey] = { spent: 0, held: 0, reservations: 0 };
    if (rec.recordedAt !== null && rec.recordedAt !== undefined) {
      const recorded = rec.recordedAmount !== null && rec.recordedAmount !== undefined ? rec.recordedAmount : 0;
      spent += recorded;
      tags[tagKey].spent += recorded;
    }
    if (rec.status === 'reserved') {
      held += rec.amount;
      reservedCount += 1;
      tags[tagKey].held += rec.amount;
      tags[tagKey].reservations += 1;
    }
  }
  return { spent, held, reservedCount, tags };
}

function cloneRecord(rec) {
  return { ...rec };
}

export class SpendLedger {
  constructor(options = {}) {
    const {
      dir,
      ttlMs = DEFAULT_TTL_MS,
      lockStaleMs = DEFAULT_LOCK_STALE_MS,
      lockWaitMs = DEFAULT_LOCK_WAIT_MS,
      pollMs = DEFAULT_POLL_MS,
      heartbeatMs = DEFAULT_HEARTBEAT_MS,
    } = options;
    if (typeof dir !== 'string' || dir.length === 0) {
      throw new LedgerError('SpendLedger requires a storage dir');
    }
    assertTtl(ttlMs);
    this.dir = path.resolve(dir);
    this.ttlMs = ttlMs;
    this.lockStaleMs = lockStaleMs;
    this.lockWaitMs = lockWaitMs;
    this.pollMs = pollMs;
    this.heartbeatMs = heartbeatMs;
  }

  async _locked(fn) {
    try {
      await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    } catch (err) {
      throw new LedgerError(`ledger storage unavailable: ${err && err.message ? err.message : err}`, { cause: err });
    }
    const release = await acquireLock(this.dir, {
      lockStaleMs: this.lockStaleMs,
      lockWaitMs: this.lockWaitMs,
      pollMs: this.pollMs,
      heartbeatMs: this.heartbeatMs,
    });
    try {
      const state = await readState(this.dir);
      const now = Date.now();
      const outcome = await fn(state, now);
      if (!outcome || outcome.write !== false) {
        await writeState(this.dir, state);
      }
      return outcome ? outcome.result : undefined;
    } finally {
      await release();
    }
  }

  // Atomic check-and-record: reserves `amount` against `limit` (optional) and
  // records the reservation in the same locked transaction.
  async reserve({ amount, tag = 'default', ttlMs = this.ttlMs, limit = null, meta = null } = {}) {
    assertAmount(amount, 'reserve amount');
    assertTag(tag);
    assertTtl(ttlMs);
    if (limit !== null && limit !== undefined) assertAmount(limit, 'limit');
    const effectiveLimit = limit === null || limit === undefined ? Infinity : limit;

    return this._locked((state, now) => {
      sweepExpired(state, now);
      const { spent, held } = summarize(state);
      if (spent + held + amount > effectiveLimit) {
        return {
          write: true,
          result: {
            ok: false,
            reason: 'budget_exhausted',
            amount,
            tag,
            limit: Number.isFinite(effectiveLimit) ? effectiveLimit : null,
            spent,
            held,
            available: Number.isFinite(effectiveLimit) ? Math.max(0, effectiveLimit - spent - held) : null,
          },
        };
      }
      const id = makeId('res');
      const reservation = {
        id,
        kind: 'reservation',
        tag,
        amount,
        status: 'reserved',
        createdAt: now,
        expiresAt: now + ttlMs,
        ttlMs,
        recordedAmount: null,
        recordedAt: null,
        releasedAt: null,
        sweptAt: null,
        meta,
      };
      state.records[id] = reservation;
      return {
        write: true,
        result: {
          ok: true,
          reservation: cloneRecord(reservation),
          spent,
          held: held + amount,
          remaining: Number.isFinite(effectiveLimit) ? Math.max(0, effectiveLimit - spent - held - amount) : null,
        },
      };
    });
  }

  // Atomic check-and-record for an immediate spend (no lingering hold).
  async charge({ amount, tag = 'default', limit = null, meta = null } = {}) {
    assertAmount(amount, 'charge amount');
    assertTag(tag);
    if (limit !== null && limit !== undefined) assertAmount(limit, 'limit');
    const effectiveLimit = limit === null || limit === undefined ? Infinity : limit;

    return this._locked((state, now) => {
      sweepExpired(state, now);
      const { spent, held } = summarize(state);
      if (spent + held + amount > effectiveLimit) {
        return {
          write: true,
          result: {
            ok: false,
            reason: 'budget_exhausted',
            amount,
            tag,
            limit: Number.isFinite(effectiveLimit) ? effectiveLimit : null,
            spent,
            held,
            available: Number.isFinite(effectiveLimit) ? Math.max(0, effectiveLimit - spent - held) : null,
          },
        };
      }
      const id = makeId('chg');
      const record = {
        id,
        kind: 'charge',
        tag,
        amount,
        status: 'recorded',
        createdAt: now,
        expiresAt: null,
        ttlMs: null,
        recordedAmount: amount,
        recordedAt: now,
        releasedAt: null,
        sweptAt: null,
        meta,
      };
      state.records[id] = record;
      const after = summarize(state);
      return {
        write: true,
        result: {
          ok: true,
          id,
          amount,
          tag,
          record: cloneRecord(record),
          spent: after.spent,
          held: after.held,
          remaining: Number.isFinite(effectiveLimit) ? Math.max(0, effectiveLimit - after.spent - after.held) : null,
        },
      };
    });
  }

  // Record the honest actual spend for a reservation. Idempotent: a second
  // record for the same id never double-counts.
  async record(id, { actualAmount } = {}) {
    if (typeof id !== 'string' || id.length === 0) throw new LedgerError('record requires a reservation id');
    if (actualAmount !== undefined) assertAmount(actualAmount, 'actualAmount');

    return this._locked((state, now) => {
      const rec = state.records[id];
      if (!rec) return { write: false, result: { ok: false, id, reason: 'unknown' } };
      if (rec.recordedAt !== null && rec.recordedAt !== undefined) {
        return { write: false, result: { ok: true, id, idempotent: true, record: cloneRecord(rec) } };
      }
      if (rec.status === 'released') {
        return { write: false, result: { ok: false, id, reason: 'released', record: cloneRecord(rec) } };
      }
      // 'reserved' or 'swept' (a stale hold whose action still completed):
      // record the actual spend honestly rather than dropping it.
      const amount = actualAmount === undefined ? rec.amount : actualAmount;
      rec.recordedAmount = amount;
      rec.recordedAt = now;
      rec.status = 'recorded';
      state.records[id] = rec;
      const { spent, held } = summarize(state);
      return {
        write: true,
        result: { ok: true, id, idempotent: false, record: cloneRecord(rec), spent, held },
      };
    });
  }

  // Idempotent release: frees a held reservation exactly once. Releasing an
  // already-released or swept reservation is a safe no-op; releasing a
  // recorded reservation settles it while keeping the recorded spend.
  async release(id) {
    if (typeof id !== 'string' || id.length === 0) throw new LedgerError('release requires a reservation id');

    return this._locked((state, now) => {
      const rec = state.records[id];
      if (!rec) return { write: false, result: { ok: false, id, reason: 'unknown', released: false } };
      if (rec.status === 'released') {
        return {
          write: false,
          result: { ok: true, id, released: false, idempotent: true, status: 'released', record: cloneRecord(rec) },
        };
      }
      if (rec.status === 'reserved') {
        rec.status = 'released';
        rec.releasedAt = now;
        state.records[id] = rec;
        const { spent, held } = summarize(state);
        return {
          write: true,
          result: { ok: true, id, released: true, idempotent: false, status: 'released', spent, held },
        };
      }
      if (rec.status === 'recorded') {
        rec.status = 'released';
        rec.releasedAt = now;
        state.records[id] = rec;
        const { spent, held } = summarize(state);
        return {
          write: true,
          result: { ok: true, id, released: false, settled: true, idempotent: false, status: 'released', spent, held },
        };
      }
      // swept: the hold is already gone; nothing to free.
      return {
        write: false,
        result: { ok: true, id, released: false, settled: true, status: rec.status },
      };
    });
  }

  // Explicit TTL sweep of expired reservations.
  async sweep() {
    return this._locked((state, now) => {
      const swept = sweepExpired(state, now);
      const { spent, held } = summarize(state);
      return { write: swept.length > 0, result: { ok: true, swept, spent, held } };
    });
  }

  // Stale-reservation takeover: after the TTL sweep, take over a swept
  // reservation's slot with a fresh reservation under the same (or supplied)
  // tag/amount, subject to the same atomic budget check.
  async takeover(id, { amount, tag, ttlMs = this.ttlMs, limit = null, meta = null } = {}) {
    if (typeof id !== 'string' || id.length === 0) throw new LedgerError('takeover requires a stale reservation id');
    if (amount !== undefined) assertAmount(amount, 'takeover amount');
    if (tag !== undefined) assertTag(tag);
    assertTtl(ttlMs);
    if (limit !== null && limit !== undefined) assertAmount(limit, 'limit');
    const effectiveLimit = limit === null || limit === undefined ? Infinity : limit;

    return this._locked((state, now) => {
      sweepExpired(state, now);
      const rec = state.records[id];
      if (!rec) return { write: false, result: { ok: false, id, reason: 'unknown' } };
      if (rec.status === 'reserved') {
        return {
          write: true,
          result: { ok: false, id, reason: 'not_stale', remainingMs: Math.max(0, rec.expiresAt - now) },
        };
      }
      if (rec.status !== 'swept') {
        return { write: false, result: { ok: false, id, reason: 'not_stale', status: rec.status } };
      }
      const wantedAmount = amount === undefined ? rec.amount : amount;
      const wantedTag = tag === undefined ? rec.tag : tag;
      const { spent, held } = summarize(state);
      if (spent + held + wantedAmount > effectiveLimit) {
        return {
          write: true,
          result: {
            ok: false,
            reason: 'budget_exhausted',
            id,
            tookOver: null,
            amount: wantedAmount,
            tag: wantedTag,
            limit: Number.isFinite(effectiveLimit) ? effectiveLimit : null,
            spent,
            held,
          },
        };
      }
      const newId = makeId('res');
      const reservation = {
        id: newId,
        kind: 'reservation',
        tag: wantedTag,
        amount: wantedAmount,
        status: 'reserved',
        createdAt: now,
        expiresAt: now + ttlMs,
        ttlMs,
        recordedAmount: null,
        recordedAt: null,
        releasedAt: null,
        sweptAt: null,
        meta,
      };
      state.records[newId] = reservation;
      rec.takenOverBy = newId;
      return {
        write: true,
        result: {
          ok: true,
          id: newId,
          reservation: cloneRecord(reservation),
          tookOver: id,
          spent,
          held: held + wantedAmount,
        },
      };
    });
  }

  // Read-only-ish status snapshot (sweeps expired holds in the same
  // transaction so reported held/spent always match reservation state).
  async status() {
    return this._locked((state, now) => {
      const swept = sweepExpired(state, now);
      const { spent, held, reservedCount, tags } = summarize(state);
      return {
        write: swept.length > 0,
        result: {
          spent,
          held,
          reservedCount,
          tags,
          swept,
          records: Object.values(state.records).map(cloneRecord),
        },
      };
    });
  }
}

export function createLedger(options) {
  return new SpendLedger(options);
}

export default SpendLedger;
