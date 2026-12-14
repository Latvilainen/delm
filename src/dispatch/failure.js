// PI-WORKER-DISPATCH-V1 — failure/retry/kill classification over STRUCTURED
// pi events (the kill-text replacement).
//
// pi facts encoded here (probe memo 2026-12-14, pinned pi 1.3.0 / CAP6):
//   - `--mode json`: a provider/billing/connection failure appears as an
//     assistant `message_end` with `stopReason: 'error'` and an `errorMessage`
//     (e.g. 'Connection error.'), zero usage, auto_retry_start ×3 (2/4/8 s)
//     and auto_retry_end {success:false, attempt:3, finalError}. EXIT CODE IS 0
//     in JSON mode even on that error — never treat exit 0 as success.
//   - print mode (`-p` without json): same failure -> exit 1, stderr
//     `Connection error.`, stdout empty (no event stream -> missing stopReason).
//   - `stopReason: 'aborted'` / `agent_settled {aborted:true}` -> killed.
//   - Error text lives in the structured `errorMessage` field, so provider
//     classes (402 / 429 / connection) are matched there — NEVER by scanning
//     the assistant's prose text with a string regex. The old Claude-Code-
//     specific kill-text regex from the reference engine is deliberately NOT
//     ported; this module has no kill-text pattern at all.
//
// `classifyDispatch(session, { exitCode, timedOut, requireReport = true })`
//   session = a collectSession(...) result (stopReason, errorMessage, settled,
//             aborted, report, reportRoute, reportTerminate, events, retries).
//   -> { status: 'ok' | 'failed' | 'timeout' | 'killed', evidence, retryable,
//        reason }
//   Rules (in order):
//     timedOut                       -> timeout (retryable)
//     stopReason === 'error'         -> failed, evidence = errorMessage;
//                                       retryable for 402/429/connection classes
//     stopReason === 'aborted' or
//       settled.aborted              -> killed (not retryable)
//     missing assistant message_end /
//       missing stopReason           -> failed (no-report)
//     stopReason === 'toolUse' +
//       structured submit_report report (terminate:true) +
//       agent_settled {aborted:false} -> Route-B terminal (accepted as ok)
//     stopReason !== 'stop'          -> failed (non-terminal stop, e.g. toolUse
//                                       without the Route-B evidence)
//     non-zero exitCode              -> failed
//     requireReport && !report       -> failed
//     otherwise                      -> ok
//   `ok` REQUIRES either (a) stopReason === 'stop' AND a valid report, or
//   (b) the renegotiated Route-B contract: terminal stopReason === 'toolUse'
//   with a structured submit_report report whose `result.terminate === true`
//   and an observed `agent_settled {aborted:false}` (the probe cap2_tool.jsonl
//   shape — pi ends the run right after the tool result, so no 'stop'
//   message exists). Exit code 0 alone is never success. `evidence` is a
//   string; for provider errors it is the structured errorMessage.
//
// `withRetries(fn, { maxRetries = 1, delayMs = 0, sleep })`
//   bounded retry over retryable outcomes: fn(attempt, attempts) returns a
//   classification-shaped result; it is retried while `retryable === true`,
//   at most maxRetries extra times (maxRetries+1 total calls), sleeping
//   delayMs between attempts (inject `sleep` in tests). Returns the final
//   outcome; throws propagate unchanged.

export const DISPATCH_STATUS = Object.freeze({
  OK: 'ok',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  KILLED: 'killed',
});

// Retryable provider error classes, matched ONLY against the structured
// errorMessage field (provider error text) — never assistant prose.
const RETRYABLE_ERROR_PATTERN =
  /\b(?:402|429)\b|connection|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|network|rate.?limit|temporarily unavailable|overloaded/i;

export function isRetryableError(errorMessage) {
  if (typeof errorMessage !== 'string' || errorMessage.length === 0) return false;
  return RETRYABLE_ERROR_PATTERN.test(errorMessage);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Route-B terminal evidence: the chosen report must be a structured
// submit_report report whose `tool_execution_end` carried `terminate: true`.
// collectSession records this as `reportTerminate`; a raw session carrying
// `events` is accepted too (scan the last submit_report structuredContent).
function hasTerminatingStructuredReport(s) {
  if (s.reportRoute !== 'structured') return false;
  if (typeof s.reportTerminate === 'boolean') return s.reportTerminate;
  if (!Array.isArray(s.events)) return false;
  let terminate = false;
  for (const ev of s.events) {
    if (!ev || ev.type !== 'tool_execution_end') continue;
    if (ev.toolName !== 'submit_report') continue;
    const result = ev.result && typeof ev.result === 'object' ? ev.result : null;
    const sc = result ? result.structuredContent : null;
    if (sc && typeof sc === 'object' && !Array.isArray(sc)) {
      terminate = result.terminate === true;
    }
  }
  return terminate;
}

export function classifyDispatch(session, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const s = session && typeof session === 'object' ? session : {};
  const timedOut = opts.timedOut === true;
  const requireReport = opts.requireReport === undefined ? true : opts.requireReport !== false;
  const exitCode = typeof opts.exitCode === 'number' && Number.isFinite(opts.exitCode) ? opts.exitCode : null;

  const stopReason = typeof s.stopReason === 'string' && s.stopReason.length > 0 ? s.stopReason : null;
  const errorMessage = typeof s.errorMessage === 'string' && s.errorMessage.length > 0 ? s.errorMessage : null;
  const retries = s.retries && typeof s.retries === 'object' ? s.retries : null;
  const settled = s.settled && typeof s.settled === 'object' ? s.settled : null;
  const settledSeen = !!(settled && settled.seen === true);
  const settledAborted = (settled && settled.aborted === true) || s.aborted === true;
  const report = s.report;
  const hasReport = report !== null && report !== undefined && report !== false;

  if (timedOut) {
    return { status: DISPATCH_STATUS.TIMEOUT, evidence: 'timedOut=true', retryable: true, reason: 'timeout' };
  }

  if (stopReason === 'error') {
    const evidence = errorMessage || (retries && typeof retries.finalError === 'string' && retries.finalError) || 'stopReason=error';
    return {
      status: DISPATCH_STATUS.FAILED,
      evidence,
      retryable: isRetryableError(evidence),
      reason: 'provider_error',
    };
  }

  if (stopReason === 'aborted' || settledAborted) {
    return {
      status: DISPATCH_STATUS.KILLED,
      evidence: stopReason === 'aborted' ? 'stopReason=aborted' : 'agent_settled aborted=true',
      retryable: false,
      reason: 'aborted',
    };
  }

  if (stopReason === null) {
    return {
      status: DISPATCH_STATUS.FAILED,
      evidence: 'missing assistant message_end / missing stopReason',
      retryable: false,
      reason: 'no_stop_reason',
    };
  }

  // Route-B (submit_report terminate:true) contract: the terminal assistant
  // message_end carries stopReason 'toolUse' because pi ends the run after
  // the tool result. Accept it as terminal when the structured submit_report
  // report is terminate:true and agent_settled reported aborted=false.
  const routeBTerminal =
    stopReason === 'toolUse' &&
    hasReport &&
    hasTerminatingStructuredReport(s) &&
    settledSeen &&
    !settledAborted;

  if (stopReason !== 'stop' && !routeBTerminal) {
    return {
      status: DISPATCH_STATUS.FAILED,
      evidence: `non-terminal stopReason=${stopReason}`,
      retryable: false,
      reason: 'unexpected_stop_reason',
    };
  }

  if (exitCode !== null && exitCode !== 0) {
    return {
      status: DISPATCH_STATUS.FAILED,
      evidence: `exitCode=${exitCode}`,
      retryable: false,
      reason: 'nonzero_exit',
    };
  }

  if (requireReport && !hasReport) {
    return {
      status: DISPATCH_STATUS.FAILED,
      evidence: 'missing report',
      retryable: false,
      reason: 'missing_report',
    };
  }

  if (routeBTerminal) {
    return {
      status: DISPATCH_STATUS.OK,
      evidence: 'toolUse + structured submit_report report (terminate:true) + agent_settled aborted=false',
      retryable: false,
      reason: 'ok',
    };
  }

  return {
    status: DISPATCH_STATUS.OK,
    evidence: hasReport ? 'stop + report' : 'stop (report not required)',
    retryable: false,
    reason: 'ok',
  };
}

export async function withRetries(fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('withRetries requires a function');
  const opts = options && typeof options === 'object' ? options : {};
  const rawMax = opts.maxRetries;
  const maxRetries =
    rawMax === undefined
      ? 1
      : typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
        ? Math.floor(rawMax)
        : 0;
  const delayMs =
    typeof opts.delayMs === 'number' && Number.isFinite(opts.delayMs) && opts.delayMs > 0 ? opts.delayMs : 0;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;

  let result;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    result = await fn(attempt, attempt + 1);
    const retryable = !!(result && typeof result === 'object' && result.retryable === true);
    if (!retryable) break;
    if (attempt === maxRetries) break;
    if (delayMs > 0) await sleep(delayMs);
  }
  return result;
}

export default classifyDispatch;
