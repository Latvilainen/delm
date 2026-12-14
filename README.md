# delm

[![tests](https://github.com/Latvilainen/delm/actions/workflows/ci.yml/badge.svg)](https://github.com/Latvilainen/delm/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The decision protocol for agent crews.

**Every run ships a graded, spend-audited, policy-pinned receipt. Never
holds your keys. Built on [pi](https://github.com/earendil-works/pi).**

**New here? → [Getting started](docs/GETTING_STARTED.md)** — the five-minute
guide: the loop with a picture, the first run step by step, and the API map.

## Try it in 30 seconds

Node ≥ 22.19. No install, no network, no key:

```bash
git clone https://github.com/Latvilainen/delm && cd delm
node examples/agent.example.js
```

That runs one full protocol cycle — seed the board → take the claim →
append a FACT → lens verdicts → consensus → receipt hash → release:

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

Run the test suite: `npm install && npx vitest run` → 12 files, 225 tests.

## What is here today

| piece | what it does |
|---|---|
| [`src/board.js`](src/board.js) | append-only board: `ITEM · CLAIM · FACT · FAIL · DONE · FLAG · ABORT` |
| [`src/claims.js`](src/claims.js) | file-lock claims: atomic `mkdir`, mtime heartbeat, 900 s stale takeover |
| [`src/lenses.js`](src/lenses.js) | refute-first, board-grounded lens runner by risk tier + consensus |
| [`src/receipts.js`](src/receipts.js) | receipt export: sha256 `contentHash` + reserved `anchor` (chain-free) |
| [`src/spend/`](src/spend/) | SPEND-GUARD-V1 — atomic spend ledger, one `SpendGate` choke point, fail-closed |
| [`src/decide/`](src/decide/) | the `decide()` interface — typed questions → probabilities, tri-state; SubQ Snap adapter |
| [`src/policy/`](src/policy/) | fail-closed policy-eval stub — no policy → blocked |
| [`src/dispatch/`](src/dispatch/) | the pi transport — spawn pool · collector · telemetry · failure · `delm-extension.ts` |
| [`examples/agent.example.js`](examples/agent.example.js) | the runnable walkthrough above |
| [`docs/GETTING_STARTED.md`](docs/GETTING_STARTED.md) | the five-minute guide — the loop, the first run step by step, the API map |
| [`docs/`](docs/) | the design records: core carve · dispatch · decider probe · policy sketch |
| [`CHARTER.md`](CHARTER.md) | repo identity, brand-invisibility law, anti-scope, upstream-pinning, sandbox policy |
| [`PROVENANCE.md`](PROVENANCE.md) | provenance sign-off — derivation from a private production system, unnamed by design |
| [`UPGRADE.md`](UPGRADE.md) | the pinned-SHA upgrade ritual for the pi runtime dependency |
| [`scripts/check-brand-invisible.sh`](scripts/check-brand-invisible.sh) | the gate that enforces the identity law (`--self-test` proves the gate bites) |

```bash
bash scripts/check-brand-invisible.sh            # exit 0 = clean
bash scripts/check-brand-invisible.sh --self-test
```

## Status

v1 shipped in five waves: charter + pi capability probe (GO) → spend guard →
decider interface (SubQ Snap) → core (board · claims · lenses · receipts) →
pi worker dispatch. **225 tests.** See [`CHARTER.md`](CHARTER.md) for what v1
is and is not — the anti-scope still stands: no trade adapters, no token, no
chain dependency.

## Quickstart — the delm core

The portable core is four modules — Node built-ins only, no network, no chain:

| module | what it does |
|---|---|
| [`src/board.js`](src/board.js) | append-only board: parse / render / append `ITEM · CLAIM · FACT · FAIL · DONE · FLAG · ABORT` entries, list by item, engine field limits |
| [`src/claims.js`](src/claims.js) | file-lock claims: atomic `mkdir` lock dir, mtime heartbeat, 900 s stale takeover (`mv` + fresh `mkdir`), release |
| [`src/lenses.js`](src/lenses.js) | refute-first, board-grounded lens runner by risk tier (`mechanical` · `implementation` · `prod` ×2 skeptic) with injectable evaluators and deterministic consensus |
| [`src/receipts.js`](src/receipts.js) | receipt export: canonical-JSON sha256 `contentHash` + reserved `anchor` object (chain-free) |

```js
import { appendEntry, readBoard } from './src/board.js';
import { ClaimStore } from './src/claims.js';
import { runLenses } from './src/lenses.js';
import { buildReceipt, verifyReceipt } from './src/receipts.js';

await appendEntry('board.md', 'ITEM', { id: 'w0g0', subject: 'my task', detail: 'goal text' });
const claims = new ClaimStore({ dir: '.claims', runId: 'run-1' });
const claim = await claims.claim('w0g0', 'worker:w0g0'); // claimed | contested | lost-race
await appendEntry('board.md', 'FACT', { text: 'finding', scope: 'area', basis: 'observation', refs: 'src/' });
await claims.heartbeat('w0g0');

const boardEntries = await readBoard('board.md');
const lensResult = await runLenses({
  goal: { name: 'my task', taskId: 'w0g0', risk: 'implementation' },
  boardEntries,
  lensEvaluators: {
    tests: () => ({ pass: true, evidence: 'exit 0', note: 'clean' }),
    git: () => ({ pass: true, evidence: 'staged', note: 'clean' }),
    skeptic: ({ boardEntries: grounding }) => ({ pass: grounding.length > 0, evidence: 'board-grounded', note: 'clean' }),
  },
});

const receipt = buildReceipt({ runId: 'run-1', taskId: 'w0g0', boardEntries, verdicts: lensResult.verdicts, consensus: lensResult.consensus });
verifyReceipt(receipt); // { valid: true, … }
await claims.release('w0g0');
```

Run the full walkthrough end to end: `node examples/agent.example.js`.
See [`docs/DELM_CORE_CARVE_2026-12-14.md`](docs/DELM_CORE_CARVE_2026-12-14.md)
for the carve record (ported semantics + deviations).

## Dispatch over pi

The transport layer over pi's JSON event stream — spawn pool, collector,
failure classification, and spend telemetry live in [`src/dispatch/`](src/dispatch/):

```js
import { runSpawnPool, collectSession, classifyDispatch, recordSessionSpend, usageFromEvents } from './src/dispatch/index.js';

const [session] = await runSpawnPool([{ id: 'w0g0', prompt: 'do the task' }], { concurrency: 2, timeoutMs: 120_000 });
const collected = collectSession(session.stdout); // last assistant message_end + report (submit_report structuredContent or strict JSON text)
const verdict = classifyDispatch(collected, { exitCode: session.exitCode, timedOut: session.timedOut }); // ok | failed | timeout | killed
await recordSessionSpend(usageFromEvents(collected.events), gate, { taskId: 'w0g0' }); // SPEND-GUARD-V1 choke point
```

`src/dispatch/delm-extension.ts` is the pi extension (`session_start` claim
lock + `board_append` / `submit_report` tools — the transport inversion),
registered via `package.json` `pi.extensions`. Full record (pi facts, mode
cheat-sheet, the two report routes, spawn gotchas, what is not implemented):
[`docs/DELM_DISPATCH_2026-12-14.md`](docs/DELM_DISPATCH_2026-12-14.md).

## The protocol — and where it comes from

delm is a protocol port of **DeLM — Decentralized Large Language Model
Coordination** (arXiv:[2606.10662](https://arxiv.org/abs/2606.10662),
Mao et al., Stanford; reference implementation
[yuzhenmao/DeLM](https://github.com/yuzhenmao/DeLM), MIT). The paper's
shared context is an append-only board plus a first-claim-wins task queue;
we port that protocol — not the code — onto the
[pi](https://github.com/earendil-works/pi) runtime.

```mermaid
flowchart LR
    G[Locked goal contract]:::goal --> B[Shared board<br/>append-only<br/>ITEM · CLAIM · FACT / FAIL · DONE]:::board
    B --> C{First claim wins}:::worker
    C --> W[Worker executes the task]:::worker
    W -->|append FACT / FAIL| B
    W --> D[DONE]:::ok
    D --> V[Adversarial verify lenses<br/>tests · git · skeptic]:::lens
    V -->|pass| R[Receipt<br/>verdict hash]:::consensus
    V -->|fail| X[Remediation pass]:::fail
    X --> W
    R --> L[One ledger row per run]:::board

    classDef goal fill:#4f46e5,stroke:#4338ca,color:#fff
    classDef worker fill:#2563eb,stroke:#1d4ed8,color:#fff
    classDef lens fill:#d97706,stroke:#b45309,color:#fff
    classDef consensus fill:#7c3aed,stroke:#6d28d9,color:#fff
    classDef ok fill:#16a34a,stroke:#15803d,color:#fff
    classDef fail fill:#dc2626,stroke:#b91c1c,color:#fff
    classDef board fill:#475569,stroke:#334155,color:#fff

    linkStyle default stroke:#64748b,stroke-width:1.5px
    linkStyle 6 stroke:#16a34a,stroke-width:2px
    linkStyle 7 stroke:#dc2626,stroke-width:2px
```

### Board entry forms

| Entry | Meaning |
|---|---|
| `[ITEM]` | a locked goal seeded onto the queue |
| `[CLAIM]` | first claim wins — the worker holds an atomic lock |
| `[FACT]` · `[FAIL]` | a finding · a contradicted approach (files by reference) |
| `[DONE]` | task complete — summary + the paths it touched |
| `[FLAG]` | a subtask outside the governance envelope — never auto-expanded |
| `[ABORT]` | clean run abort (spawn fuse · kill-text) + board snapshot |

## The cast of agents

A delm wave dispatches a small crew per task. The worker never grades its
own work — the adversarial lenses do.

```mermaid
flowchart TB
    subgraph P1["1 · Probe"]
        MP["model-probe<br/>one cheap structured dispatch"]
    end
    subgraph P2["2 · BoardInit"]
        BI["board-init<br/>creates the board · seeds ITEM entries"]
    end
    subgraph P3["3 · ClaimLoop"]
        WK["worker:w0g0<br/>claim → execute → FACT / FAIL / DONE"]
    end
    subgraph P4["4 · Verify — adversarial lenses"]
        TL["tests<br/>do the gates pass?"]
        GL["git<br/>staged? in scope?"]
        SK["skeptic<br/>refutes the claims · ×2 on prod"]
        CN["consensus<br/>converges the lens verdicts"]
    end
    subgraph P5["5 · Synthesize"]
        SY["synthesize<br/>board-grounded verdict"]
    end
    subgraph P6["6 · Learn + Decay"]
        LN["learn → learn-write<br/>durable lessons"]
        LS["learn-scan<br/>memory maintenance"]
    end

    MP --> BI --> WK
    WK --> TL & GL & SK
    TL & GL & SK --> CN
    CN -->|pass| SY
    CN -->|fail| WK
    SY --> LN --> LS

    classDef worker fill:#2563eb,stroke:#1d4ed8,color:#fff
    classDef lens fill:#d97706,stroke:#b45309,color:#fff
    classDef consensus fill:#7c3aed,stroke:#6d28d9,color:#fff
    classDef board fill:#475569,stroke:#334155,color:#fff
    classDef learn fill:#db2777,stroke:#be185d,color:#fff
    classDef neutral fill:#e2e8f0,stroke:#94a3b8,color:#0f172a

    class MP neutral
    class BI board
    class WK worker
    class TL,GL,SK lens
    class CN,SY consensus
    class LN,LS learn

    style P1 fill:#f1f5f9,stroke:#cbd5e1,color:#334155
    style P2 fill:#e2e8f0,stroke:#94a3b8,color:#1e293b
    style P3 fill:#dbeafe,stroke:#93c5fd,color:#1e40af
    style P4 fill:#fef3c7,stroke:#fcd34d,color:#92400e
    style P5 fill:#ede9fe,stroke:#c4b5fd,color:#5b21b6
    style P6 fill:#fce7f3,stroke:#f9a8d4,color:#9d174d

    linkStyle default stroke:#64748b,stroke-width:1.5px
    linkStyle 8 stroke:#16a34a,stroke-width:2px
    linkStyle 9 stroke:#dc2626,stroke-width:2px
```

| Agent | Phase | What it does |
|---|---|---|
| `model-probe` | Probe | one cheap structured dispatch — validates the provider path before spending |
| `board-init` | BoardInit | creates the append-only board; seeds one `[ITEM]` per goal |
| `worker:<taskId>` | ClaimLoop | reads the board → takes the file-lock claim → executes → appends `[FACT]` / `[FAIL]` / `[DONE]` |
| `verify:<taskId>:<lens>` | Verify | adversarial lens, fired per task — `tests` · `git` · `skeptic` · `deploy` |
| `second-opinion:<lens>` | Verify | one bounded escalation when a lens abstains |
| `verify:<taskId>:consensus` | Verify | consolidator — converges the lens verdicts (all pass → the task passes) |
| `synthesize` | Synthesize | reads the full board → per-goal board-grounded verdict |
| `learn` → `learn-write` | Learn | extracts durable lessons; writes feedback memory |
| `learn-scan` | Decay | memory-maintenance scan — propose-only |

**The lens battery scales with risk:**

| `risk` | lenses that fire |
|---|---|
| `mechanical` | `tests` · `git` |
| `implementation` | `tests` · `git` · `skeptic` |
| `prod` | `tests` · `deploy` · `git` · `skeptic` ×2 (sonnet + opus) |

The engine itself also stamps the board (`board-append` / `board-abort`) —
a `[FLAG]` for a subtask outside the governance envelope, an `[ABORT]` when
a fuse trips.

## What we changed from the paper

The paper assumes a benchmark that runs to completion. Ours runs in
environments that kill agents mid-task, under locked contracts. Two
deliberate divergences — plus the additions the engine carries:

| # | Paper | delm | Why |
|---|---|---|---|
| 1 | No reclaim — a stalled agent holds its task forever | Atomic `mkdir` lock + mtime heartbeat; a claim whose heartbeat is older than 900 s is stealable (atomic same-fs `mv` takeover); a missing heartbeat reads as stealable | Agents die mid-run (402, OOM, crash) — a lost task must be recoverable without re-authoring |
| 2 | Planner-free queue — workers enqueue their own subtasks freely | Governance envelope: the queue seeds from locked goal contracts; a worker-enqueued subtask must stay inside the goal's declared edit sites (`inEnvelope()`); anything outside is `[FLAG]`-ged to the main session, never auto-expanded | Locked-contract governance — a prompt cannot expand its own scope |
| 3 | — | Per-task adversarial verify lenses (refute-first: tests, git, skeptic) fire as each task lands; a `[FAIL]` must be cleared before `[DONE]` | Verification is a separate step, never the worker's own claim |
| 4 | — | Structured probe before spending; `[FLAG]` and `[ABORT]` entries; spawn cap + budget fuse; clean abort keeps the board snapshot | Fail fast before tokens; fuses that leave a record |
| 5 | — | Evidence-verified gate: a fabricated citation downgrades the verdict fail-closed | A summary is a claim, not evidence |
| 6 | — | Spend guard: atomic API-spend ledger (reserve → record → release), one choke point, armed by default, fails closed; verify lenses default to the light tier | A verify battery must not multiply spend silently |
| 7 | — | Receipts: every run emits a graded, spend-audited, policy-pinned receipt (content hash) | The run's own record, checkable after the fact |

The engine carries rows 1–5 today. The spend guard, decider interface and
receipts land with the package tree — see [`CHARTER.md`](CHARTER.md).

## Anti-scope

No trade adapters, no token, no chain dependency. delm must function with
no blockchain present.

## Runtime

The one runtime-coupled piece in the loop: delm's engine is built on
[pi](https://github.com/earendil-works/pi) — pinned
`@earendil-works/pi-coding-agent@1.3.0`, Node ≥22.19.0. Upgrades move only
through the pinned-SHA ritual in [`UPGRADE.md`](UPGRADE.md).

---

**Part of the loop:** [goal-contract](https://github.com/Latvilainen/goal-contract) — the contract format dispatch consumes · [goal-guardian](https://github.com/Latvilainen/goal-guardian) — independent verification of every run · [demo-ledger](https://github.com/Latvilainen/demo-ledger) — one row per run.

## License

MIT. See [LICENSE](LICENSE).
