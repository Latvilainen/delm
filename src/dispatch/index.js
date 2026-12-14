// PI-WORKER-DISPATCH-V1 — public dispatch API barrel.
//
// The pi transport over delm's protocol:
//   spawn-pool.js  concurrent headless pi worker-session spawn (JSON mode)
//   collector.js   JSONL event stream -> final text, stopReason, report
//   telemetry.js   per-session token/cost -> SPEND-GUARD-V1 choke point
//   failure.js     structured failure/retry/kill classification
//   delm-extension.ts  pi extension (board_append / submit_report / claim
//                      session_start hook) — loaded by pi as
//                      package.json pi.extensions, NOT imported by this JS
//                      barrel (Node cannot import .ts directly).

export {
  runSpawnPool,
  defaultSpawnImpl,
  buildPiInvocation,
  piBinary,
  DEFAULT_CONCURRENCY,
  PI_MODE_ARGS,
  PI_SPAWN_STDIO,
  DEFAULT_KILL_GRACE_MS,
} from './spawn-pool.js';

export {
  collectSession,
  collectStructuredReport,
  collectStructuredReports,
  collectRetries,
  collectSettled,
  parseEvents,
  parseReport,
  SUBMIT_REPORT_TOOL,
} from './collector.js';

export { usageFromEvents, normalizeUsage, recordSessionSpend } from './telemetry.js';

export {
  classifyDispatch,
  withRetries,
  isRetryableError,
  DISPATCH_STATUS,
} from './failure.js';
