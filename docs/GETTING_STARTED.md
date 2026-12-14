# Getting started

**delm makes an agent's work checkable.** A shared board records what was
done, a claim says who is doing it, independent lenses decide whether it
passed, and a receipt hashes the result. Small library, Node built-ins only,
no network, no chain.

> New here? Read this page top to bottom — it takes about five minutes, and
> you'll have run a full cycle by the end.

## The loop

```mermaid
flowchart LR
    G["goal<br/>a task you want done"]:::goal --> B["board<br/>append-only file"]:::board
    B --> C{"claim<br/>first claim wins"}:::worker
    C --> W["worker<br/>does the work"]:::worker
    W -->|"FACT · FAIL · DONE"| B
    B --> L["lenses<br/>tests · git · skeptic"]:::lens
    L -->|"all pass"| R["receipt<br/>content hash"]:::consensus
    L -->|"a lens fails"| F["remediation"]:::fail
    F --> W

    classDef goal fill:#4f46e5,stroke:#4338ca,color:#fff
    classDef worker fill:#2563eb,stroke:#1d4ed8,color:#fff
    classDef lens fill:#d97706,stroke:#b45309,color:#fff
    classDef consensus fill:#7c3aed,stroke:#6d28d9,color:#fff
    classDef fail fill:#dc2626,stroke:#b91c1c,color:#fff
    classDef board fill:#475569,stroke:#334155,color:#fff
```

## The five words you need

| Word | Plain meaning | Where it lives |
|---|---|---|
| **Board** | An append-only markdown file. One line per entry: `[ITEM]` · `[CLAIM]` · `[FACT]` · `[FAIL]` · `[DONE]` · `[FLAG]` · `[ABORT]`. Lines are never rewritten or deleted. | [src/board.js](../src/board.js) |
| **Claim** | A lock that says "I am on this task". It is a directory (`mkdir` — first one wins) with a heartbeat file whose mtime must stay fresh. A claim whose heartbeat is older than 900 s can be taken over. | [src/claims.js](../src/claims.js) |
| **Lens** | An independent check on the work, run *after* the worker claims done. A lens is just a function you supply that returns `{ pass, evidence, note }`. | [src/lenses.js](../src/lenses.js) |
| **Consensus** | All lenses pass → the task passes. Any lens fails → the task fails (and is handed back for remediation). | [src/lenses.js](../src/lenses.js) |
| **Receipt** | A small JSON object with a sha256 `contentHash` over the board entries + verdicts, and a reserved `anchor` field (chain-free). Anyone can re-verify it. | [src/receipts.js](../src/receipts.js) |

A lens battery is chosen by the **risk tier** of the goal:

| `risk` | lenses that fire |
|---|---|
| `mechanical` | `tests` · `git` |
| `implementation` | `tests` · `git` · `skeptic` |
| `prod` | `tests` · `deploy` · `git` · `skeptic` (×2 — two independent runs) |

## Try it in 30 seconds

Requires **Node ≥ 22.19**. No install, no key, no network:

```bash
git clone https://github.com/Latvilainen/delm
cd delm
node examples/agent.example.js
```

That runs one full cycle — seed the board → take the claim → append a FACT →
lens verdicts → consensus → receipt → release — and prints:

```text
delm core example
  board entries: 4 (3 attributed to w0g0)
  claim: claimed
  lens verdicts: tests=pass, git=pass, skeptic=pass
  consensus: converged=true defects=0
  receipt contentHash: 6d559296fb257f5863d3ce2c8b3f3ad2d535a7672fc7a9b57dd49b471194b8ab
  receipt anchor: {"status":"reserved","scheme":null,"ref":null}
  receipt verified: true
  claim released
```

Run the test suite (225 tests, 12 files):

```bash
npm install
npx vitest run
```

## Your first run, step by step

The example above is the whole protocol in ~40 lines. Here is the same thing
told as five steps.

### 1 · Seed the board with an ITEM

```js
import { appendEntry } from './src/board.js';

await appendEntry('board.md', 'ITEM', {
  id: 'w0g0',
  subject: 'demo task',
  detail: 'seed board -> claim -> FACT -> lens verdict -> receipt',
});
```

### 2 · Take the claim

```js
import { ClaimStore, CLAIM_STATUS } from './src/claims.js';

const claims = new ClaimStore({ dir: 'claims', runId: 'run-1' });
const claim = await claims.claim('w0g0', 'worker:w0g0');
// claim.status: 'claimed' | 'contested' | 'lost-race'
if (claim.status !== CLAIM_STATUS.CLAIMED) throw new Error('someone else holds it');

// keep the heartbeat fresh while you work; every board append re-arms it
await claims.heartbeat('w0g0');
```

### 3 · Do the work, writing FACT / FAIL / DONE to the board

```js
await appendEntry('board.md', 'FACT', {
  text: 'the walkthrough ran end to end',
  scope: 'examples',
  basis: 'example stub evaluators returned pass verdicts',
  refs: 'examples/agent.example.js, src/board.js',
});
await appendEntry('board.md', 'DONE', {
  item: 'w0g0',
  summary: 'task complete',
  refs: 'examples/agent.example.js',
});
```

`FACT` — a finding, supported by an observation · `FAIL` — a contradicted
approach (the next worker must not repeat it) · `DONE` — the task is complete.
Field limits: FACT/FAIL `text` ≤ 400, `scope` ≤ 120, `basis` ≤ 200; DONE
`summary` ≤ 800. Longer values are clipped.

### 4 · Run the lens battery

```js
import { readBoard } from './src/board.js';
import { runLenses, consensus } from './src/lenses.js';

const boardEntries = await readBoard('board.md');
const lensResult = await runLenses({
  goal: { name: 'demo task', taskId: 'w0g0', risk: 'implementation' },
  boardEntries,
  lensEvaluators: {
    tests:  () => ({ pass: true, evidence: 'exit 0', note: 'clean' }),
    git:    () => ({ pass: true, evidence: 'staged', note: 'clean' }),
    skeptic: ({ boardEntries: grounding }) => ({
      pass: grounding.some((e) => e.kind === 'FACT'),
      evidence: `${grounding.length} board entries`,
      note: 'clean',
    }),
  },
});
const consensusResult = consensus(lensResult.verdicts);
console.log(lensResult.passed, consensusResult.converged); // true true
```

A lens evaluator is a plain function. Give it a real check and it is a real
check — the example uses stubs only so it can run anywhere.

### 5 · Build and verify the receipt, release the claim

```js
import { buildReceipt, verifyReceipt } from './src/receipts.js';

const receipt = buildReceipt({
  runId: 'run-1',
  taskId: 'w0g0',
  goalName: 'demo task',
  boardEntries,
  verdicts: lensResult.verdicts,
  consensus: consensusResult,
  issuedAt: '2026-12-14T00:00:00.000Z',
});
verifyReceipt(receipt); // { valid: true, … } — recomputes the contentHash
await claims.release('w0g0');
```

## Using delm in your own loop (no pi needed)

**The core is harness-neutral.** Board, claims, lenses, receipts, spend,
decide and policy are Node built-ins only — bring whatever runner you have
(your own script, a cron job, CI, Claude Code, pi, …).

A real lens evaluator can shell out to anything — for example:

```js
import { execFileSync } from 'node:child_process';

const tests = () => {
  try {
    execFileSync('npx', ['vitest', 'run'], { stdio: 'pipe' });
    return { pass: true, evidence: 'vitest exit 0', note: 'clean' };
  } catch (e) {
    return { pass: false, evidence: String(e.stderr).slice(0, 400), note: 'tests failed' };
  }
};
```

Two optional modules round out the loop:

- **`src/spend/`** — SPEND-GUARD-V1: a file-based atomic spend ledger and one
  `SpendGate` choke point (`createLedger`, `SpendGate`, `SpendDeniedError`),
  armed by default, fail-closed.
- **`src/decide/`** — `decide()` typed questions (`noul` → yes/no probability,
  `choice` → pick one, `score` → ordered level). Default adapter is SubQ
  Snap (`SUBQ_API_KEY` env var); with no key it falls back to a no-key
  heuristic / honest `UNSCORED`. Never a silent guess.
- **`src/policy/`** — a fail-closed policy evaluator stub:

  ```js
  import { evaluatePolicy } from './src/policy/eval.js';
  const r = evaluatePolicy(policy, request, context);
  // { verdict: 'allow' | 'block', allowed: boolean, code, reason }
  ```
  No policy → blocked. Unparseable policy → blocked.

## Running workers on pi (the built-in transport)

`src/dispatch/` is the one harness-specific piece: it spawns **pi** worker
sessions and reads their JSON event stream. If you use pi:

```bash
# install delm as a pi package (registers src/dispatch/delm-extension.ts)
pi install git:github.com/Latvilainen/delm
```

The extension gives a pi session three hooks: `session_start` (takes the
claim lock), the `board_append` tool (append one line + re-arm the
heartbeat), and the `submit_report` tool (write the verdict JSON, end the
run). It reads its paths from env:

| variable | meaning |
|---|---|
| `DELM_CLAIM_DIR` | claim base dir — the lock is `<DELM_CLAIM_DIR>/<DELM_TASK_ID>.lock` |
| `DELM_TASK_ID` | the task id the session works on |
| `DELM_CLAIM_AGENT` | optional heartbeat label (default `worker:<taskId>`) |
| `DELM_BOARD` | the board file to append lines to |
| `DELM_VERDICT_DIR` | directory for `verdict-<ts>.json` |

Or drive pi yourself from code:

```js
import { runSpawnPool, collectSession, classifyDispatch, usageFromEvents } from './src/dispatch/index.js';

const [s] = await runSpawnPool([{ id: 'w0g0', prompt: 'do the task' }], { concurrency: 2 });
const c = collectSession(s.stdout);        // last assistant message_end + report
classifyDispatch(c, { exitCode: s.exitCode, timedOut: s.timedOut }); // ok | failed | timeout | killed
usageFromEvents(c.events);                 // { input, output, cacheRead, cacheWrite, totalTokens, costUsd }
```

`ok` requires `stopReason === 'stop'` **and** a valid report — never trust
the exit code (`--mode json` exits 0 even when the assistant errored).
Full detail: [DELM_DISPATCH_2026-12-14.md](DELM_DISPATCH_2026-12-14.md).

> Other harnesses: the core above works with any runner — only
> `src/dispatch/` is pi-shaped today.

## API map — what is where

| I want to… | Import from |
|---|---|
| write / read the board | `src/board.js` → `appendEntry`, `readBoard`, `parseBoard`, `listEntriesByItem` |
| take a claim / heartbeat / release / takeover | `src/claims.js` → `ClaimStore`, `CLAIM_STATUS` |
| run the verify lenses / consensus | `src/lenses.js` → `runLenses`, `consensus`, `LENS_SETS` |
| build or verify a receipt | `src/receipts.js` → `buildReceipt`, `verifyReceipt`, `contentHash` |
| guard a spend budget | `src/spend/index.js` → `createLedger`, `SpendGate`, `SpendDeniedError` |
| ask a typed question (noul / choice / score) | `src/decide/index.js` → `decide`, `QUESTION_TYPES` |
| gate a request on a policy | `src/policy/eval.js` → `evaluatePolicy`, `VERDICT` |
| spawn / collect / classify / telemetry a pi worker | `src/dispatch/index.js` → `runSpawnPool`, `collectSession`, `classifyDispatch`, `usageFromEvents` |

## FAQ

**Do I need pi?** No. Only `src/dispatch/` talks to pi; the core runs on
plain Node.

**Do I need an API key or network?** No. The core is files + Node built-ins.
Only the `decide()` SubQ adapter needs `SUBQ_API_KEY` (and without it you get
the honest no-key fallback).

**Do I need a blockchain / wallet?** No. Anti-scope: no trade adapters, no
token, no chain dependency.

**What are the field limits?** FACT/FAIL `text` ≤ 400, `scope` ≤ 120,
`basis` ≤ 200; DONE `summary` ≤ 800 — longer values are clipped.

**What happens if a lens dies?** A deterministic lens (`tests`, `git`,
`deploy`) that cannot run is fail-closed — no verdict means no pass. The
`skeptic` lens is advisory.

## Read more

- [README.md](../README.md) — the short version + what is here today
- [DELM_CORE_CARVE_2026-12-14.md](DELM_CORE_CARVE_2026-12-14.md) — how the
  core maps to the DeLM paper's protocol
- [DELM_DISPATCH_2026-12-14.md](DELM_DISPATCH_2026-12-14.md) — the pi
  transport (event stream, exit codes, report routes)
- [DELM_DECIDER_PROBE_2026-12-14.md](DELM_DECIDER_PROBE_2026-12-14.md) — the
  SubQ Snap decider probe
- [DELM_OSS_POLICY_SKETCH_2026-12-14.md](DELM_OSS_POLICY_SKETCH_2026-12-14.md)
  — policy-not-authority
- [CHARTER.md](../CHARTER.md) — identity, anti-scope, upstream-pinning policy
