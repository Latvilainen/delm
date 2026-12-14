// DECIDER-IFACE-GUARDED — daily budget guard at the decider adapter choke point.
//
// Reuses SPEND-GUARD-V1 (../spend/): every decider request goes through the
// SpendGate reserve -> action -> record -> release transaction, armed by
// default and failing closed. The budget is DAILY: each UTC calendar day gets
// its own ledger directory under `<dir>/<YYYY-MM-DD>/`, so the day boundary
// rolls the budget over automatically and every day's spend stays auditable
// on disk (one SPEND-GUARD ledger file per day, mode 0600).
//
// Amounts are abstract non-negative spend units. For the decider adapter the
// unit is one outbound request attempt (a retry is another request).

import { createLedger, SpendGate, SpendDeniedError, SpendError } from '../spend/index.js';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DAILY_BUDGET = 1000; // request units per UTC day (self-imposed ceiling)
export const DEFAULT_TAG = 'decider';
export const SPEND_UNIT = 'request';

export function defaultSpendDir(env = process.env) {
  if (env && typeof env.DELM_SPEND_DIR === 'string' && env.DELM_SPEND_DIR.trim().length > 0) {
    return env.DELM_SPEND_DIR.trim();
  }
  return path.join(os.homedir(), '.delm', 'spend');
}

// UTC day key used to bucket the ledger: YYYY-MM-DD.
export function utcDateKey(now = Date.now()) {
  const ms = now instanceof Date ? now.getTime() : now;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new SpendError('utcDateKey requires a finite timestamp');
  }
  return new Date(ms).toISOString().slice(0, 10);
}

export class DailyBudgetGuard {
  constructor(options = {}) {
    const {
      dir,
      dailyBudget = DEFAULT_DAILY_BUDGET,
      tag = DEFAULT_TAG,
      now = () => Date.now(),
      ledgerOptions = {},
      onEvent = null,
    } = options;
    if (typeof dir !== 'string' || dir.trim().length === 0) {
      throw new SpendError('DailyBudgetGuard requires a spend dir');
    }
    if (typeof dailyBudget !== 'number' || !Number.isFinite(dailyBudget) || dailyBudget <= 0) {
      throw new SpendError('DailyBudgetGuard requires a positive finite dailyBudget');
    }
    if (typeof tag !== 'string' || tag.length === 0) {
      throw new SpendError('DailyBudgetGuard requires a non-empty tag');
    }
    if (typeof now !== 'function') {
      throw new SpendError('DailyBudgetGuard requires a now() clock function');
    }
    this.dir = path.resolve(dir);
    this.dailyBudget = dailyBudget;
    this.tag = tag;
    this.now = now;
    this.ledgerOptions = ledgerOptions;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._gates = new Map();
  }

  dayDir(dateKey) {
    return path.join(this.dir, dateKey);
  }

  _gateFor(dateKey) {
    let entry = this._gates.get(dateKey);
    if (!entry) {
      const ledger = createLedger({ dir: this.dayDir(dateKey), ...this.ledgerOptions });
      const gate = new SpendGate({ ledger, budget: this.dailyBudget, onEvent: this.onEvent });
      entry = { dateKey, ledger, gate };
      this._gates.set(dateKey, entry);
    }
    return entry;
  }

  // Run `action` through the current UTC day's SpendGate. Fails closed: a
  // SpendDeniedError is thrown when the daily budget is exhausted or the
  // ledger is unavailable; the action never runs in that case.
  async run(action, { tag = this.tag, estimate = 1, ttlMs } = {}) {
    if (typeof action !== 'function') {
      throw new SpendError('DailyBudgetGuard.run requires an action function');
    }
    if (typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate <= 0) {
      throw new SpendError('DailyBudgetGuard.run requires a positive finite estimate');
    }
    const dateKey = utcDateKey(this.now());
    const { gate } = this._gateFor(dateKey);
    return gate.run({ tag, estimate, ttlMs }, action);
  }

  // Non-throwing variant for adapters: resolves { allowed: false, ... } when
  // the spend is denied so the caller can surface an honest unavailable state.
  async tryRun(action, opts) {
    try {
      const outcome = await this.run(action, opts);
      return { allowed: true, ...outcome };
    } catch (err) {
      if (err instanceof SpendDeniedError) {
        return {
          allowed: false,
          reason: err.reason ?? 'denied',
          error: err.message,
          estimate: err.estimate ?? null,
          budget: err.budget ?? this.dailyBudget,
          spent: err.spent ?? null,
          held: err.held ?? null,
        };
      }
      throw err;
    }
  }

  async status(now = this.now()) {
    const dateKey = utcDateKey(now);
    const { gate } = this._gateFor(dateKey);
    const snap = await gate.status();
    return {
      dateKey,
      unit: SPEND_UNIT,
      tag: this.tag,
      dailyBudget: this.dailyBudget,
      ...snap,
    };
  }
}

export function createDailyBudgetGuard(options) {
  return new DailyBudgetGuard(options);
}
