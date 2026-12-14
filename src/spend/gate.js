// SPEND-GUARD-V1 — the single SpendGate choke point.
//
// Every API-spend-adjacent action (LLM token spend, decider call,
// verify-lens run) passes through one gate instance. The budget is a
// first-class constructor parameter — never an injected global — and the
// gate is armed by default: when a spend cannot be reserved (budget
// exhausted, lock unavailable, storage broken) the gate FAILS CLOSED and the
// wrapped action never runs.
//
// Telemetry events are honest: they report the actual recorded spend, every
// denial (including unreservable failures), and failures/overages — never a
// fabricated success.

import { DEFAULT_LENS_TIER, resolveLensTier } from './lens-tier.js';

export class SpendError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SpendError';
    for (const [key, value] of Object.entries(details)) {
      if (key !== 'name' && key !== 'message') this[key] = value;
    }
  }
}

export class SpendDeniedError extends SpendError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'SpendDeniedError';
  }
}

function extractActual(outcome) {
  if (typeof outcome === 'number' && Number.isFinite(outcome) && outcome >= 0) return outcome;
  if (outcome && typeof outcome === 'object') {
    for (const key of ['actual', 'amount', 'cost', 'spend']) {
      const value = outcome[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    }
  }
  return undefined;
}

export class SpendGate {
  constructor(options = {}) {
    const { ledger, budget, lensTier = DEFAULT_LENS_TIER, onEvent = null } = options;
    if (
      !ledger ||
      typeof ledger.reserve !== 'function' ||
      typeof ledger.record !== 'function' ||
      typeof ledger.release !== 'function' ||
      typeof ledger.charge !== 'function'
    ) {
      throw new SpendError('SpendGate requires a ledger with reserve/record/release/charge');
    }
    if (typeof budget !== 'number' || !Number.isFinite(budget) || budget <= 0) {
      throw new SpendError('SpendGate requires a positive finite budget constructor parameter');
    }
    this.ledger = ledger;
    this.budget = budget;
    this.lensTier = resolveLensTier(lensTier);
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this.events = [];
  }

  // Armed by default and deliberately not disarmable: no flag can turn the
  // choke point into a pass-through.
  get armed() {
    return true;
  }

  _emit(event) {
    const full = { ts: Date.now(), armed: this.armed, budget: this.budget, ...event };
    this.events.push(full);
    if (this.onEvent) {
      try {
        this.onEvent(full);
      } catch {
        // Telemetry observers must never break the spend path.
      }
    }
    return full;
  }

  // Reserve `estimate` atomically, run the action, record the honest actual
  // spend, then close the reservation (release). Fails closed: if the
  // reservation cannot be made, the action is never invoked.
  async run(options, action) {
    if (typeof action !== 'function') throw new SpendError('SpendGate.run requires an action function');
    const opts = options ?? {};
    const { tag = 'default', estimate, ttlMs } = opts;
    if (typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate < 0) {
      throw new SpendError('SpendGate.run requires a finite non-negative estimate');
    }
    const lensTier = resolveLensTier(opts.lensTier === undefined ? this.lensTier : opts.lensTier);

    let reservation;
    try {
      const reserved = await this.ledger.reserve({ amount: estimate, tag, ttlMs, limit: this.budget });
      if (!reserved.ok) {
        this._emit({
          type: 'spend.denied',
          tag,
          estimate,
          lensTier,
          reason: reserved.reason,
          spent: reserved.spent ?? null,
          held: reserved.held ?? null,
          available: reserved.available ?? null,
        });
        throw new SpendDeniedError(`spend denied (${reserved.reason}) for ${tag}`, {
          reason: reserved.reason,
          tag,
          estimate,
          budget: this.budget,
          spent: reserved.spent,
          held: reserved.held,
        });
      }
      reservation = reserved.reservation;
      this._emit({
        type: 'spend.reserved',
        tag,
        estimate,
        lensTier,
        reservationId: reservation.id,
        expiresAt: reservation.expiresAt,
        spent: reserved.spent,
        held: reserved.held,
        remaining: reserved.remaining,
      });
    } catch (err) {
      if (err instanceof SpendDeniedError) throw err;
      // Fail closed: unreservable spend means the action must not run.
      const message = err && err.message ? err.message : String(err);
      this._emit({
        type: 'spend.denied',
        tag,
        estimate,
        lensTier,
        reason: 'unreservable',
        error: message,
      });
      throw new SpendDeniedError(`spend unreservable for ${tag}: ${message}`, {
        reason: 'unreservable',
        tag,
        estimate,
        budget: this.budget,
        cause: err,
      });
    }

    let outcome;
    try {
      outcome = await action();
    } catch (actionErr) {
      let releaseOk = false;
      try {
        const released = await this.ledger.release(reservation.id);
        releaseOk = !!(released && released.ok);
      } catch {
        releaseOk = false;
      }
      this._emit({
        type: 'spend.released',
        tag,
        estimate,
        lensTier,
        reservationId: reservation.id,
        amount: estimate,
        reason: 'action_failed',
        releaseOk,
        error: actionErr && actionErr.message ? actionErr.message : String(actionErr),
      });
      throw actionErr;
    }

    const reported = extractActual(outcome);
    const actual = reported === undefined ? estimate : reported;
    const actualReported = reported !== undefined;

    let recorded;
    try {
      recorded = await this.ledger.record(reservation.id, { actualAmount: actual });
    } catch (recordErr) {
      recorded = { ok: false, reason: 'record_failed', error: recordErr && recordErr.message ? recordErr.message : String(recordErr) };
    }
    if (!recorded || !recorded.ok) {
      // Honest telemetry: never claim the spend was recorded when it was not.
      let releaseOk = false;
      try {
        const released = await this.ledger.release(reservation.id);
        releaseOk = !!(released && released.ok);
      } catch {
        releaseOk = false;
      }
      const reason = recorded && recorded.reason ? recorded.reason : 'record_failed';
      this._emit({
        type: 'spend.record_failed',
        tag,
        estimate,
        actual,
        actualReported,
        lensTier,
        reservationId: reservation.id,
        reason,
        releaseOk,
      });
      throw new SpendError(`failed to record spend for ${tag}: ${reason}`, {
        tag,
        estimate,
        actual,
        reservationId: reservation.id,
        reason,
      });
    }
    this._emit({
      type: 'spend.recorded',
      tag,
      estimate,
      actual,
      actualReported,
      overage: Math.max(0, actual - estimate),
      lensTier,
      reservationId: reservation.id,
      spent: recorded.spent,
      held: recorded.held,
    });

    // Close the reservation after recording (idempotent; recorded spend is kept).
    let releaseResult = null;
    try {
      releaseResult = await this.ledger.release(reservation.id);
    } catch (releaseErr) {
      releaseResult = { ok: false, reason: 'release_failed', error: releaseErr && releaseErr.message ? releaseErr.message : String(releaseErr) };
    }
    this._emit({
      type: 'spend.released',
      tag,
      estimate,
      actual,
      lensTier,
      reservationId: reservation.id,
      released: !!(releaseResult && releaseResult.released),
      status: releaseResult && releaseResult.status ? releaseResult.status : null,
      releaseOk: !!(releaseResult && releaseResult.ok),
      reason: 'settled',
    });

    return {
      ok: true,
      reservationId: reservation.id,
      tag,
      estimate,
      actual,
      actualReported,
      lensTier,
      spent: recorded.spent,
      held: recorded.held,
      result: outcome,
    };
  }

  // Direct fixed-amount spend: one atomic check-and-record call through the
  // ledger's charge primitive. Fails closed with SpendDeniedError.
  async spend({ tag = 'default', amount, lensTier } = {}) {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      throw new SpendError('SpendGate.spend requires a finite non-negative amount');
    }
    const tier = resolveLensTier(lensTier === undefined ? this.lensTier : lensTier);
    let charged;
    try {
      charged = await this.ledger.charge({ amount, tag, limit: this.budget });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      this._emit({ type: 'spend.denied', tag, amount, estimate: amount, lensTier: tier, reason: 'unreservable', error: message });
      throw new SpendDeniedError(`spend unreservable for ${tag}: ${message}`, {
        reason: 'unreservable',
        tag,
        amount,
        budget: this.budget,
        cause: err,
      });
    }
    if (!charged.ok) {
      this._emit({
        type: 'spend.denied',
        tag,
        amount,
        estimate: amount,
        lensTier: tier,
        reason: charged.reason,
        spent: charged.spent ?? null,
        held: charged.held ?? null,
        available: charged.available ?? null,
      });
      throw new SpendDeniedError(`spend denied (${charged.reason}) for ${tag}`, {
        reason: charged.reason,
        tag,
        amount,
        budget: this.budget,
        spent: charged.spent,
        held: charged.held,
      });
    }
    this._emit({
      type: 'spend.recorded',
      tag,
      amount,
      estimate: amount,
      actual: amount,
      actualReported: true,
      overage: 0,
      lensTier: tier,
      recordId: charged.id,
      spent: charged.spent,
      held: charged.held,
    });
    return { ...charged, lensTier: tier };
  }

  async status() {
    const snap = await this.ledger.status();
    const rawAvailable = this.budget - snap.spent - snap.held;
    return {
      armed: this.armed,
      budget: this.budget,
      lensTier: this.lensTier,
      spent: snap.spent,
      held: snap.held,
      available: Math.max(0, rawAvailable),
      overBudget: rawAvailable < 0,
      reservedCount: snap.reservedCount,
      tags: snap.tags,
      records: snap.records,
    };
  }
}

export default SpendGate;
