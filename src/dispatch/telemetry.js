// PI-WORKER-DISPATCH-V1 — per-session token/cost telemetry adapter feeding
// SPEND-GUARD-V1's choke point.
//
// pi facts encoded here (probe memo 2026-12-14, pinned pi 1.3.0 / CAP3):
//   - The assistant `message_end` carries
//       usage: { input, output, cacheRead, cacheWrite, totalTokens,
//                cost: { input, output, cacheRead, cacheWrite, total },
//                cacheWrite1h, reasoning }
//     `cost.total` is USD when the model declares cost metadata (exact USD
//     arithmetic when supplied). Without models.json cost metadata pi emits
//     an all-0 cost object — the normalizer then reports costUsd 0.
//   - Telemetry is recorded AT the SPEND-GUARD-V1 choke point
//     (../spend/index.js: createLedger / SpendGate): reserve -> record ->
//     release in one atomic ledger transaction. The spend unit is the
//     session's totalTokens (default) or costUsd (options.unit = 'usd').
//     A ledger denial or error FAILS CLOSED — SpendError / SpendDeniedError
//     from the spend module propagate unchanged (the gate is armed by
//     default and not disarmable).
//
// API:
//   normalizeUsage(rawUsage) -> { input, output, cacheRead, cacheWrite,
//                                 totalTokens, costUsd }
//   usageFromEvents(eventsOrSession) -> normalized usage from the LAST
//     assistant message_end.usage (arrays of events, a collectSession result,
//     or a JSONL string are accepted). Missing usage -> all zeros.
//   recordSessionSpend(usage, gateOrLedger, { taskId, tag, unit, retries, meta })
//     -> { ok, route, taskId, tag, unit, amount, retries, reservationId,
//          spent, held, usage, ... }
//     - `gateOrLedger` is a SpendGate (has run) or a SpendLedger (has
//       reserve/record/release). The amount is totalTokens by default, or
//       costUsd when unit is 'usd'.
//     - `retries` may be a number or a collector `retries` object (uses its
//       `.count`) — counted into the result and the ledger record meta.
//     - Fail closed: a denied reservation throws SpendDeniedError; a broken
//       ledger/storage error throws SpendError (cause attached); nothing is
//       fabricated and no partial hold is left behind.

import { SpendError, SpendDeniedError } from '../spend/index.js';
import { parseEvents } from './collector.js';

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function normalizeUsage(raw) {
  const usage = raw && typeof raw === 'object' ? raw : {};
  const input = finiteNumber(usage.input);
  const output = finiteNumber(usage.output);
  const cacheRead = finiteNumber(usage.cacheRead);
  const cacheWrite = finiteNumber(usage.cacheWrite);
  const totalTokens =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? usage.totalTokens
      : input + output + cacheRead + cacheWrite;

  let costUsd = 0;
  if (usage.cost && typeof usage.cost === 'object') {
    if (typeof usage.cost.total === 'number' && Number.isFinite(usage.cost.total)) {
      costUsd = usage.cost.total;
    } else {
      costUsd =
        finiteNumber(usage.cost.input) +
        finiteNumber(usage.cost.output) +
        finiteNumber(usage.cost.cacheRead) +
        finiteNumber(usage.cost.cacheWrite);
    }
  } else if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
    // Already-normalized usage object passed back in.
    costUsd = usage.costUsd;
  }

  return { input, output, cacheRead, cacheWrite, totalTokens, costUsd };
}

function eventsFrom(input) {
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object' && Array.isArray(input.events)) return input.events;
  if (typeof input === 'string') return parseEvents(input).events;
  return [];
}

export function usageFromEvents(input) {
  const events = eventsFrom(input);
  let lastAssistant = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev && ev.type === 'message_end' && ev.message && ev.message.role === 'assistant') {
      lastAssistant = ev.message;
      break;
    }
  }
  return normalizeUsage(lastAssistant ? lastAssistant.usage : null);
}

function resolveRetries(retries) {
  if (typeof retries === 'number' && Number.isFinite(retries) && retries > 0) return Math.floor(retries);
  if (retries && typeof retries === 'object') {
    if (typeof retries.count === 'number' && Number.isFinite(retries.count) && retries.count > 0) {
      return Math.floor(retries.count);
    }
    if (Array.isArray(retries.starts)) return retries.starts.length;
  }
  return 0;
}

function resolveUnit(unit) {
  if (unit === 'usd' || unit === 'cost' || unit === 'costUsd') return 'usd';
  return 'tokens';
}

export async function recordSessionSpend(usage, gateOrLedger, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const normalized = normalizeUsage(usage);
  const unit = resolveUnit(opts.unit);
  const amount = unit === 'usd' ? normalized.costUsd : normalized.totalTokens;
  const taskId = opts.taskId === undefined || opts.taskId === null ? null : String(opts.taskId);
  let tag = typeof opts.tag === 'string' && opts.tag.length > 0 ? opts.tag : null;
  if (!tag) tag = taskId ? `dispatch:${taskId}` : 'dispatch';
  const retries = resolveRetries(opts.retries);
  const extraMeta = opts.meta && typeof opts.meta === 'object' ? opts.meta : {};
  const meta = { ...extraMeta, taskId, unit, retries, usage: normalized };

  if (!gateOrLedger || typeof gateOrLedger !== 'object') {
    throw new SpendError('recordSessionSpend requires a SpendGate or SpendLedger instance');
  }

  // SpendGate path: the single choke point — reserve -> action -> record ->
  // release. Denials/errors throw SpendDeniedError / SpendError unchanged.
  if (typeof gateOrLedger.run === 'function') {
    const outcome = await gateOrLedger.run({ tag, estimate: amount }, async () => amount);
    return {
      ok: true,
      route: 'gate',
      taskId,
      tag,
      unit,
      amount,
      retries,
      reservationId: outcome && outcome.reservationId !== undefined ? outcome.reservationId : null,
      spent: outcome ? outcome.spent : null,
      held: outcome ? outcome.held : null,
      usage: normalized,
      gateResult: outcome,
    };
  }

  // Raw ledger path: reserve -> record -> release with the same fail-closed
  // discipline; denials throw SpendDeniedError, ledger errors become SpendError.
  if (
    typeof gateOrLedger.reserve === 'function' &&
    typeof gateOrLedger.record === 'function' &&
    typeof gateOrLedger.release === 'function'
  ) {
    const ledger = gateOrLedger;
    let reserved;
    try {
      reserved = await ledger.reserve({ amount, tag, meta });
    } catch (err) {
      if (err instanceof SpendError) throw err;
      throw new SpendError(`ledger reserve failed for ${tag}: ${err && err.message ? err.message : String(err)}`, {
        tag,
        estimate: amount,
        amount,
        cause: err,
      });
    }
    if (!reserved || reserved.ok !== true) {
      const reason = reserved && reserved.reason ? reserved.reason : 'unknown';
      throw new SpendDeniedError(`spend denied (${reason}) for ${tag}`, {
        reason,
        tag,
        estimate: amount,
        amount,
        ...(reserved && typeof reserved === 'object'
          ? { spent: reserved.spent, held: reserved.held, budget: reserved.limit, available: reserved.available }
          : {}),
      });
    }
    const reservationId = reserved.reservation && reserved.reservation.id ? reserved.reservation.id : null;
    if (!reservationId) {
      throw new SpendError(`ledger reserve returned no reservation id for ${tag}`, { tag, amount });
    }

    let recorded;
    try {
      recorded = await ledger.record(reservationId, { actualAmount: amount });
    } catch (err) {
      try {
        await ledger.release(reservationId);
      } catch {
        // best-effort release before surfacing the fail-closed error
      }
      if (err instanceof SpendError) throw err;
      throw new SpendError(`ledger record failed for ${tag}: ${err && err.message ? err.message : String(err)}`, {
        tag,
        reservationId,
        estimate: amount,
        amount,
        cause: err,
      });
    }
    if (!recorded || recorded.ok !== true) {
      try {
        await ledger.release(reservationId);
      } catch {
        // best-effort release
      }
      const reason = recorded && recorded.reason ? recorded.reason : 'record_failed';
      throw new SpendError(`failed to record spend for ${tag}: ${reason}`, {
        tag,
        reservationId,
        estimate: amount,
        amount,
        reason,
      });
    }

    let released;
    try {
      released = await ledger.release(reservationId);
    } catch (err) {
      if (err instanceof SpendError) throw err;
      throw new SpendError(`ledger release failed for ${tag}: ${err && err.message ? err.message : String(err)}`, {
        tag,
        reservationId,
        cause: err,
      });
    }

    return {
      ok: true,
      route: 'ledger',
      taskId,
      tag,
      unit,
      amount,
      retries,
      reservationId,
      spent: recorded.spent,
      held: recorded.held,
      released: !!(released && released.ok),
      usage: normalized,
      record: recorded.record || null,
    };
  }

  throw new SpendError('recordSessionSpend requires a SpendGate (run) or SpendLedger (reserve/record/release)');
}

export default recordSessionSpend;
