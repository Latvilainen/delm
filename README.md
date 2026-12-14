# delm

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The decision protocol for agent crews.

**Every run ships a graded, spend-audited, policy-pinned receipt. Never
holds your keys. Built on [pi](https://github.com/earendil-works/pi).**

## Status

Charter stage. This repository is the contract before the code: identity,
anti-scope, upgrade ritual, and the brand-invisibility gate that enforces
them. The runtime lands wave by wave — see [`CHARTER.md`](CHARTER.md) for
what v1 is and is not.

## What is here today

- [`CHARTER.md`](CHARTER.md) — repo identity, brand-invisibility law
  (mechanically enforced), anti-scope list, upstream-pinning policy,
  sandbox policy.
- [`UPGRADE.md`](UPGRADE.md) — the pinned-SHA upgrade ritual for the pi
  runtime dependency. Package, not fork; the pin only moves through the
  ritual.
- [`scripts/check-brand-invisible.sh`](scripts/check-brand-invisible.sh) —
  the gate that enforces the identity law. `--self-test` plants a fixture
  and proves the gate bites.

```bash
bash scripts/check-brand-invisible.sh            # exit 0 = clean
bash scripts/check-brand-invisible.sh --self-test
```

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
    G[Locked goal contract] --> B[Shared board<br/>append-only<br/>ITEM · CLAIM · FACT / FAIL · DONE]
    B --> C{First claim wins}
    C --> W[Worker executes the task]
    W -->|append FACT / FAIL| B
    W --> D[DONE]
    D --> V[Adversarial verify lenses<br/>tests · git · skeptic]
    V -->|pass| R[Receipt<br/>verdict hash]
    V -->|fail| X[Remediation pass] --> W
    R --> L[One ledger row per run]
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
