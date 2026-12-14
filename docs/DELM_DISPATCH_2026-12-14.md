# PI-WORKER-DISPATCH-V1 — the pi transport record (2026-12-14)

**Goal:** GOAL 7 `PI-WORKER-DISPATCH-V1` — the transport layer over pi's
runtime (the last goal of the DeLM-on-pi program). Concurrent headless pi
worker-session spawn, structured verdict/result collection (the native
replacement for harness-injected StructuredOutput), per-session token/cost
telemetry feeding SPEND-GUARD-V1's choke point, structured failure/retry/kill
classification (the kill-text replacement), and extension-side board/claim
filesystem writes (the transport inversion).

**HARD GATE (satisfied):** capability probe continuation memo
`docs/research/DELM_PI_CAPABILITY_PROBE_CONTINUATION_2026-12-14.md` →
**VERDICT: GO** (CAP1 live 2026-10-16 + CAP2–CAP6 PASS on pinned pi 1.3.0).
The pi facts below are copied/derived from that memo and its probe artifacts,
not re-derived here.

**Port discipline:** only the declared edit sites were created/edited.
`src/spend/` (W2), `src/decide/` + `src/policy/` (W3), `src/board.js` +
`src/claims.js` + `src/lenses.js` + `src/receipts.js` (W4) and the live engine
were NOT modified. Node built-ins only + vitest; no new dependencies; no
network in `src/`; no TypeBox/zod/ajv import (the extension's `parameters`
are plain JSON-schema objects).

---

## 1. Module map

| file | role | pi facts encoded |
|---|---|---|
| `src/dispatch/index.js` | public API barrel (JS modules only — the `.ts` extension is loaded by pi, not by Node) | — |
| `src/dispatch/spawn-pool.js` | `runSpawnPool(tasks, options)` — concurrency-capped headless pi spawn | JSON mode invocation `--mode json -p <prompt>`, `stdio: ['ignore','pipe','pipe']`, `DELM_PI_BIN`, timeout SIGTERM + `timedOut`, spawn `error` -> `spawnError` |
| `src/dispatch/collector.js` | `collectSession(stdout)` + `parseReport(text)` + `collectStructuredReport(events)` | JSONL event stream, last assistant `message_end`, `stopReason`/`errorMessage`/`usage`, `auto_retry_*`, `agent_settled`, `tool_execution_end` `submit_report` `structuredContent` route + `reportTerminate` |
| `src/dispatch/telemetry.js` | `usageFromEvents(events)`, `normalizeUsage`, `recordSessionSpend(usage, gate-or-ledger, opts)` | `message_end.usage` incl. `cost.total` USD; `../spend/index.js` (`createLedger` / `SpendGate`) reserve -> record -> release, fail closed |
| `src/dispatch/failure.js` | `classifyDispatch(session, { exitCode, timedOut, requireReport })`, `withRetries(fn, opts)` | `stopReason: 'stop' | 'error' | 'aborted' | 'toolUse'` (Route-B ok), `errorMessage` evidence, JSON-mode exit-0-on-error trap, print-mode exit 1, `agent_settled.aborted`; NO kill-text regex |
| `src/dispatch/delm-extension.ts` | pi extension (default export `function (pi)`) | `session_start` hook (atomic claim `mkdirSync` + `hb`), `board_append` tool (append + hb mtime re-arm + `structuredContent`), `submit_report` tool (verdict JSON + `terminate: true`) |
| `src/dispatch/*.test.js` | 5 hermetic vitest suites (90 tests) | fake `spawnImpl` / fixtures / temp dirs + real SPEND-GUARD ledger; no network |

---

## 2. The pi facts the transport encodes

### 2.1 JSON-mode event stream

`pi --mode json -p '<prompt>'` writes one JSON object per line (JSONL) on
stdout; stderr is separate. Event types observed on pinned pi 1.3.0:
`session`, `agent_start`, `turn_start`, `message_start`, `message_update`
(deltas), `message_end`, `tool_execution_start`, `tool_execution_update`,
`tool_execution_end`, `turn_end`, `agent_end`, `agent_settled`,
`auto_retry_start` / `auto_retry_end`.

Assistant `message_end`:

```json
{
  "type": "message_end",
  "message": {
    "role": "assistant",
    "content": [ { "type": "thinking", "thinking": "…" }, { "type": "text", "text": "…" } ],
    "api": "…", "provider": "…", "model": "…",
    "usage": {
      "input": 137, "output": 5, "cacheRead": 6528, "cacheWrite": 0,
      "totalTokens": 6670,
      "cost": { "input": 0.000137, "output": 0.00001, "cacheRead": 0.0006528, "cacheWrite": 0, "total": 0.0007998 },
      "cacheWrite1h": 0, "reasoning": 0
    },
    "stopReason": "stop",
    "errorMessage": "… (only on stopReason=error)",
    "timestamp": 0, "responseId": "…", "rawStopReason": "…",
    "durationMs": 0, "thinkingLevel": "off"
  }
}
```

- `stopReason` is `'stop'` on success; on provider/billing/connection
  failure it is `'error'` + `errorMessage` (e.g. `'Connection error.'`) with
  zero usage, preceded by `auto_retry_start {attempt, delayMs}` ×3 (2/4/8 s)
  and `auto_retry_end {success:false, attempt:3, finalError:…}`.
- `agent_settled { aborted }` ends the run — the post-retry TERMINAL event,
  NOT `agent_end` (which also carries the full message list).

### 2.2 Mode cheat-sheet (observed on 1.3.0)

| mode | surface | success | failure | exit code |
|---|---|---|---|---|
| `-p` / `--print` (default when stdio piped) | final text on stdout | final response | error text on stderr, stdout empty | nonzero on `stopReason=error|aborted` (1) |
| `--mode json` | one-shot JSONL event stream | events | assistant `message_end` `stopReason:'error'` + `auto_retry_*` + `agent_settled` | **0 even on assistant error** — inspect the events |
| `--mode rpc` | long-lived command/response + events | — | — | follow-on, not implemented |
| TS SDK (`createAgentSession`) | in-process + extension tools | — | — | follow-on, not implemented |

Other runtime facts: Node ≥ 22.19.0 in `engines`; **Node ≥ 23.11.1 for real
pi** (23.3.0 lacks `zlib.createZstdDecompress` — not needed for hermetic
tests); `--no-extensions`/`-ne`, `--no-tools`, `--tools a,b`, `--session-dir`,
`PI_CODING_AGENT_DIR` isolate settings/models/packages. `--user 1000` in
Docker cannot traverse a root-owned `/root` (mount the agent dir under a
writable path).

### 2.3 The two structured-report routes (CAP2)

- **Route A — JSON mode + strict parse.** `--mode json -p '<prompt with the
  schema>'`; the last assistant `message_end` text is parsed with strict
  `JSON.parse` (`parseReport`) — `{ ok, value, error }`. NO fence stripping,
  no prefix/suffix scavenging: a fenced or decorated JSON block does not
  parse away. Validation/retry is the engine's (see `withRetries`).
- **Route B — extension custom tool `submit_report`.** pi validates the
  tool arguments (JSON schema), the tool persists the verdict JSON to
  `DELM_VERDICT_DIR/verdict-<timestamp>.json`, returns `structuredContent
  { accepted:true, verdictPath, status }` and `terminate: true` (ends the
  run). In the event stream this arrives as a `tool_execution_end` for
  `toolName: 'submit_report'` with `result.structuredContent` (an object)
  and `result.terminate: true`.

**Route-B stopReason nuance (probe cap2_tool.jsonl) — contract renegotiated
2026-12-14:** because `terminate:true` ends the run after the tool result,
the ONLY assistant `message_end` in a route-B stream carries
`stopReason: 'toolUse'` (not `'stop'`); the stream then has the toolResult
`message_end`, `turn_end` (`stopReason: 'toolUse'`), `agent_end`,
`agent_settled {aborted:false}`. `collector.js` extracts the structured
report in that case (`reportRoute: 'structured'`) and records the
termination evidence (`reportTerminate: true` when the chosen
`tool_execution_end`'s `result.terminate === true`). `classifyDispatch` now
ACCEPTS route B as `ok` when ALL of these hold:

- terminal assistant `message_end` has `stopReason === 'toolUse'`;
- a structured `submit_report` report is present (`reportRoute ===
  'structured'`, valid report, last `submit_report` tool result carried
  `result.terminate === true`);
- an `agent_settled` event was observed with `aborted: false`
  (`settled.seen === true && settled.aborted !== true`);
- the usual `exitCode === 0` / report-required / not-aborted / not-timed-out
  gates still pass.

Its classification is `{ status: 'ok', reason: 'ok', evidence: 'toolUse +
structured submit_report report (terminate:true) + agent_settled
aborted=false' }`. A `toolUse` terminal WITHOUT the terminating structured
report + non-aborted `agent_settled` still classifies `failed`
(`reason: 'unexpected_stop_reason'`), and `agent_settled {aborted:true}`
still classifies `killed`. Route A (a final `stop` message whose text is the
JSON report) is unchanged: `stop` + valid report -> `ok`.

### 2.4 Spawn gotchas

- pi hangs on an open non-TTY stdin pipe → spawn with
  `stdio: ['ignore', 'pipe', 'pipe']` (equivalent of `< /dev/null`).
  `PI_SPAWN_STDIO` pins this; `spawn-pool.js` enforces it in the spawn
  options passed to `spawnImpl`.
- Binary path: `DELM_PI_BIN` env (default `pi`); `options.command` overrides.
  `options.args` is a prefix of extra pi flags placed before
  `--mode json -p <prompt>` (e.g. `['--tools','submit_report,board_append']`).
- JSON mode exits 0 on assistant error → the collector/failure path, never
  the exit code, decides success. Print mode exits 1 on `error|aborted` but
  emits no event stream (stdout empty) → collector yields missing stopReason.

### 2.5 The kill-text replacement

The reference engine's Claude-Code-specific kill-text string regex is NOT
ported — `failure.js` has no kill-text pattern at all. Error classes come
from the structured `errorMessage` field (provider error text), never from
scanning assistant prose:

- `timedOut` → `timeout`, retryable.
- `stopReason === 'error'` → `failed`, `evidence = errorMessage` (fallback
  `auto_retry_end.finalError`); retryable for 402 / 429 / connection classes
  (`connection`, `ECONNRESET`, `ETIMEDOUT`, `socket hang up`, `network`,
  `rate limit`, `overloaded`, …) matched only against `errorMessage`.
- `stopReason === 'aborted'` or `agent_settled.aborted` → `killed`
  (not retryable).
- Missing assistant `message_end` / missing `stopReason` → `failed`
  (no-report) — this is the print-mode-error and empty-stream path.
- `stopReason === 'toolUse'` + structured `submit_report` report with
  `result.terminate === true` + observed `agent_settled {aborted:false}` →
  Route-B terminal, accepted as `ok` (renegotiated contract — see §2.3).
- `stopReason !== 'stop'` otherwise (e.g. `toolUse` without the Route-B
  evidence, `length`) → `failed`.
- Non-zero `exitCode` → `failed` (even on the Route-B path).
- `requireReport && !report` → `failed`.
- Otherwise (`stopReason === 'stop'` AND a valid report, OR the Route-B
  triplet above) → `ok`.

`withRetries(fn, { maxRetries = 1, delayMs = 0, sleep })` retries while
`fn(attempt, attempts)` returns `{ retryable: true }`, at most `maxRetries`
extra times (`maxRetries + 1` total calls), awaiting `sleep(delayMs)` between
attempts. Thrown errors propagate unchanged.

---

## 3. Module contracts (`src/dispatch/`)

### 3.1 `spawn-pool.js`

```js
runSpawnPool(tasks, { concurrency = 2, spawnImpl, command, args, cwd, env, timeoutMs, killGraceMs })
// -> [{ id, stdout, stderr, exitCode, timedOut, spawnError, durationMs }] in task order
```

- Concurrency-capped worker pool: at most `concurrency` pi sessions in
  flight; n ≥ 2 concurrent sessions are allowed; the queue drains as slots
  free; results stay in task order regardless of completion order.
- `spawnImpl(command, args, spawnOptions)` mirrors `child_process.spawn`
  (default: `defaultSpawnImpl = child_process.spawn`). The default builds
  `${DELM_PI_BIN || command || 'pi'} --mode json -p <prompt>` with
  `stdio: ['ignore','pipe','pipe']`.
- `timeoutMs` → `SIGTERM`, `timedOut: true`; after `killGraceMs` (default
  1000 ms) a still-open child gets `SIGKILL` and the task settles.
- A spawn `error` event, a synchronous `spawnImpl` throw, or a missing child
  becomes `spawnError` (never an unhandled crash).
- Exports: `runSpawnPool`, `defaultSpawnImpl`, `buildPiInvocation`,
  `piBinary`, `DEFAULT_CONCURRENCY`, `PI_MODE_ARGS`, `PI_SPAWN_STDIO`,
  `DEFAULT_KILL_GRACE_MS`.

### 3.2 `collector.js`

```js
collectSession(stdout) -> {
  events, finalText, stopReason, errorMessage, usage,
  retries, settled, aborted, structuredReports, malformedLines,
  report, reportRoute, reportTerminate, reportError, textReport, turnEnds
}
parseReport(text) -> { ok, value, error }          // strict JSON.parse only
collectStructuredReport(events) -> object | null   // last submit_report result.structuredContent
```

- Parses stdout as JSONL; malformed/non-object lines are counted
  (`malformedLines`) and never crash.
- `finalText` = text parts of the LAST assistant `message_end`, joined by
  `'\n'`; thinking/tool parts ignored. Non-assistant `message_end` events
  (user, toolResult) are ignored.
- `retries` = `{ count, starts:[{attempt, delayMs, errorMessage}],
  ends:[{attempt, success, finalError}], success, finalError }` from
  `auto_retry_start` / `auto_retry_end`.
- `settled` = `{ seen, aborted }` from the last `agent_settled`;
  `aborted` = `settled.aborted || stopReason === 'aborted'`.
- `structuredReports` = `structuredContent` objects from
  `tool_execution_end` events with `toolName === 'submit_report'` (last wins).
- `report` = last structured report, else the strict-parsed `finalText` JSON
  value when `parseReport` succeeds, else `null`; `reportRoute` is
  `'structured' | 'text' | null`; `reportError` carries the strict-parse
  error when no structured report exists.
- `reportTerminate` = `true` iff the chosen structured report came from a
  `submit_report` `tool_execution_end` whose `result.terminate === true`
  (Route-B terminal evidence); `false` otherwise (incl. text reports).

### 3.3 `telemetry.js`

```js
normalizeUsage(rawUsage) -> { input, output, cacheRead, cacheWrite, totalTokens, costUsd }
usageFromEvents(eventsOrSession) -> normalized usage from the LAST assistant message_end
recordSessionSpend(usage, gateOrLedger, { taskId, tag, unit, retries, meta })
```

- `costUsd` = `usage.cost.total` when declared; missing cost (or all-zero
  cost metadata without models.json cost info) → 0. `totalTokens` falls back
  to the sum of the four parts when absent.
- `recordSessionSpend` feeds **SPEND-GUARD-V1** (`../spend/index.js`,
  `createLedger` / `SpendGate`): the amount is the session's `totalTokens`
  (default unit `'tokens'`) or `costUsd` (`unit: 'usd'`) as the spend unit.
  - SpendGate path: `gate.run({ tag, estimate: amount }, async () => amount)`
    — reserve → record → release through the single choke point.
  - Raw SpendLedger path: `reserve({ amount, tag, meta })` → `record(id,
    { actualAmount })` → `release(id)`; `meta` carries
    `{ taskId, unit, retries, usage }`.
  - Faults fail closed: a denial throws `SpendDeniedError`; a ledger/storage
    error throws `SpendError` (cause attached); a failed record releases the
    hold before throwing. Gate errors propagate unchanged. `retries` accepts a
    number or a collector `retries` object (uses `.count`) and is reported on
    the result and the ledger record meta.
  - Default tag: `dispatch:<taskId>` (or `dispatch` without a taskId).

### 3.4 `failure.js`

See §2.5. Exports: `classifyDispatch`, `withRetries`, `isRetryableError`,
`DISPATCH_STATUS`. `classifyDispatch` returns
`{ status, evidence, retryable, reason }`. The `ok` gate accepts both the
original `stopReason === 'stop'` + report contract and the renegotiated
Route-B contract (`toolUse` terminal + structured `submit_report` report
with `terminate: true` + observed `agent_settled {aborted:false}` — see
§2.3); it reads `reportRoute` / `reportTerminate` from the collector (with
an `events` scan fallback when `reportTerminate` is absent).

### 3.5 `delm-extension.ts` (the transport inversion)

`export default function (pi)` registers:

- `pi.on('session_start', async () => …)` — reads `DELM_CLAIM_DIR` +
  `DELM_TASK_ID` (+ optional `DELM_CLAIM_AGENT`, default `worker:<taskId>`) →
  `mkdirSync(<claimDir>, {recursive:true})` for the parent only, then a
  NON-recursive `mkdirSync(<claimDir>/<taskId>.lock)` as the atomic
  first-claim-wins test (an `EEXIST` lock is left untouched — the claimer's
  `hb` is never overwritten); writes `hb` as `"<agent> <epochSeconds>\n"`.
  No claim env → no-op.
- Tool `board_append` — parameters `{ line: string minLength 1 maxLength
  2000 }` (plain JSON schema); appends the line to `DELM_BOARD` with
  `appendFileSync` (+ exactly one trailing `\n`), re-arms the claim heartbeat
  (`hb` mtime via `utimesSync`, creating `hb` if the lock dir exists but `hb`
  is missing), and returns `{ content:[{type:'text',…}], details:{appended:
  true, bytes}, structuredContent:{appended:true, bytes} }` where `bytes` is
  the exact UTF-8 byte length appended.
- Tool `submit_report` — parameters require `{ status: done|failed|blocked|
  claim-contested|lost-race, summary: non-empty string }` (optional `files`,
  `boardEntriesAppended`, `claimReleased`; extra fields preserved in the
  report JSON). Validates, creates `DELM_VERDICT_DIR`, writes
  `verdict-<monotonic-ms-timestamp>.json`, and returns `structuredContent
  { accepted:true, verdictPath, status }`, `details` mirroring it, and
  `terminate: true` (ends the run).

Environment read at call time (so tests and workers can inject it):
`DELM_CLAIM_DIR`, `DELM_TASK_ID`, `DELM_CLAIM_AGENT`, `DELM_BOARD`,
`DELM_VERDICT_DIR`. `package.json` `pi.extensions` →
`["src/dispatch/delm-extension.ts"]`. The extension imports only `node:fs`
and `node:path` — no TypeBox, no pi package import.

---

## 4. What is NOT implemented (follow-ons)

- **RPC mode** (`pi --mode rpc`, long-lived prompt/steer/follow_up/abort/
  get_state/get_session_stats JSONL protocol) — noted from the probe memo,
  not implemented in v1.
- **TS SDK embedding** (`createAgentSession`, `DefaultResourceLoader`,
  `SessionManager`, in-process extension tools) — noted, not implemented.
- **Error-event shape in RPC mode** — not probed, not encoded.

Route B `ok` classification is no longer a follow-on: the contract was
renegotiated 2026-12-14 and route-B dispatches classify `ok` (see §2.3).

## 5. Tests

`npx vitest run src` (all suites: 12 files, 225 tests) or
`npx vitest run src/dispatch` (5 files, 90 tests):

| suite | proves |
|---|---|
| `spawn-pool.test.js` | n≥2 genuinely concurrent (max in-flight === concurrency > 1), cap never exceeded, order preserved, timeout → SIGTERM + `timedOut`, SIGKILL grace, spawn error → `spawnError`, invocation shape (stdio ignore, `--mode json -p`), DELM_PI_BIN |
| `collector.test.js` | stop/error streams, retry sequence, submit_report `structuredContent`, JSON text route + strict parse refusal of fences, malformed lines counted, last assistant message_end wins, empty stream, agent_settled aborted |
| `telemetry.test.js` | usage normalizer (missing cost → 0, present cost → total), real temp `createLedger` + `SpendGate` record readable from the ledger, `SpendDeniedError` fail-closed on denied budget, raw ledger metadata + retry count, storage error → `SpendError`, release on record failure, usd unit |
| `failure.test.js` | every status path, exit 0 + stopReason=error NOT ok, exit 1 print-mode error → failed, structured retryable classes, no prose-text scan, Route-B ok classification (`toolUse` + terminating structured report + `agent_settled` aborted=false) and its negative gates (missing settled, aborted, non-terminating report, non-zero exit, `length`), `withRetries` bounds/sleep/integration |
| `delm-extension.test.js` | fake `pi` registration + plain JSON-schema params, session_start lock + hb, second session_start no-op, board_append line + bytes + hb mtime re-arm, submit_report verdict file + terminate:true, validation |

All hermetic: fake `spawnImpl` EventEmitters, JSONL fixtures, temp dirs;
no network, no real pi binary, no new dependencies.
