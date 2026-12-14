# DELM-CORE-CARVE-V1 — carve record (2026-12-14)

**Goal:** GOAL 5 `DELM-CORE-CARVE-V1` (the DeLM-on-pi centerpiece) — carve the
portable delm core out of the live-proven reference engine as a FROZEN-COPY
port into the package tree.

**Source of semantics (read-only, never edited):** the live-proven reference
engine (`delm-wave.js` workflow, `export const meta = { name: 'delm-wave' }`).
The package tree is a frozen-copy port — the engine file was not modified and
no in-place refactor was attempted.

**Port discipline:** `src/spend/`, `src/decide/`, `src/policy/` (existing W2/W3
modules) are byte-identical; only the declared edit sites were created/edited.

**Learn + Decay EXCLUDED from v1:** they are memory machinery, not protocol —
the four core modules contain no `learn`/`decay` code or identifiers (grep
over `src/board.js src/claims.js src/lenses.js src/receipts.js` = 0 hits).
The engine's Learn/Decay prompts stay in the live engine only.

---

## 1. What was ported

### 1.1 `src/board.js` — the append-only board

Engine semantics (board-entry format pinned in the engine header comments):

| Entry | Line form |
|---|---|
| `[ITEM]` | `id=<taskId> subject=<goal name> detail=<text>` |
| `[CLAIM]` | `item=<taskId> agent=<label>` |
| `[FACT]` | `text=… scope=… basis=… refs=…` |
| `[FAIL]` | `text=… scope=… basis=… refs=…` |
| `[DONE]` | `item=<taskId> summary=… refs=…` |
| `[FLAG]` | `item=<taskId> why=…` |
| `[ABORT]` | `run=<runId> reason=…` |

Ported behavior:

- One entry per line; append-only — the module has NO rewrite/delete path.
  `appendEntry` / `appendEntries` open the file with the `'a'` flag and never
  truncate existing bytes (byte-preservation test included).
- Prompt char targets from the engine: FACT/FAIL `text` ≤400, `scope` ≤120,
  `basis` ≤200; DONE `summary` ≤800. `renderEntry` clips with a trailing `…`
  and applies the engine's one-line sanitizer (newlines/tabs collapse to
  spaces, double quotes neutralize to single quotes) — port of the engine's
  `q()` helper.
- `refs` carries repo paths BY REFERENCE — never inlined content.
- API: `parseEntry` / `parseBoard` (kind + fields; unknown/garbled lines come
  back as `{ kind: 'UNKNOWN', raw }`, never a throw), `renderEntry`,
  `appendEntry`, `appendEntries`, `readBoard`, `listEntriesByItem`,
  `selectTaskEntries`, `clipField`, plus the frozen constants `BOARD_ENTRY_KINDS`,
  `ENTRY_FIELDS`, `REQUIRED_FIELDS`, `FIELD_LIMITS`.

Deviations / additions (relative to the engine prompts):

- The engine's worker prompts never parse the board (agents append lines via
  heredoc); the package exports a real deterministic parser (new code).
- FACT/FAIL accept an OPTIONAL `item=<taskId>` field (parsed/rendered first)
  for multi-task attribution. When absent, the rendered line is byte-identical
  to the engine form and `selectTaskEntries` treats unattributed FACT/FAIL
  lines as grounding for the queried task.
- `listEntriesByItem` is strict attribution (`fields.item` / `fields.id`);
  `selectTaskEntries` is the grounding selector (attributed entries +
  unattributed FACT/FAIL).

### 1.2 `src/claims.js` — claim semantics

Engine semantics (divergence #1 from the paper — atomic claims + stale
takeover):

- Lock layout `<claimsDir>/<runId>/<taskId>.lock`; `mkdir` is the atomic
  first-claim-wins test; `mkdir` success = claimed; the `hb` file is written
  immediately and its **mtime** is the heartbeat (`<label> <epoch-seconds>`).
- **Stale threshold 900 s** (`DEFAULT_STALE_MS = 900_000`, injectable
  `staleMs` for tests). A held lock whose `hb` mtime is older than `staleMs`
  is stealable; a **missing hb file reads as stealable** (intended).
- **Takeover:** atomic same-fs `rename` of the stale lock dir to
  `<taskId>.taken-<ts>-<rand>`, then a fresh non-recursive `mkdir` + `hb`.
  A failed rename (another stealer won / lock vanished) triggers ONE recheck:
  race a fresh `mkdir`; losing it is `lost-race`.
- **Release:** `rm -rf` the lock dir.
- API: `ClaimStore` with `claim` → `claimed` | `contested` | `lost-race`,
  `heartbeat`, `staleCheck`, `takeover`, `release` (plus `lockDir`,
  `heartbeatPath`, `readOwner`). Exports `DEFAULT_STALE_MS`, `CLAIM_STATUS`.

Port notes / additions:

- The engine runs claim ops as shell instructions (mkdir / mv / touch / rm).
  The package performs the same filesystem semantics through synchronous
  `node:fs` critical sections (`mkdirSync`, `renameSync`, `writeFileSync`,
  `utimesSync`) so two in-process concurrent callers cannot interleave between
  creating the lock dir and writing its heartbeat; cross-process atomicity
  still comes from `mkdir(2)` and `rename(2)`.
- Result mapping: `claimed` = lock held; `contested` = lock held with a fresh
  heartbeat (do NO work); `lost-race` = a stale-takeover race was lost (do NO
  work). `takeover` refuses a fresh lock (`contested`) — only stale locks are
  stolen.
- `heartbeat` reports `{ ok: false, reason: 'lock-missing' }` when the lock
  dir is gone (the worker's signal that the claim was lost mid-work).
- Task/run ids are validated (`[A-Za-z0-9._-]+`, no `.`/`..`, no separators) so
  the claims tree cannot be escaped.
- Tests: two concurrent claims → exactly one winner; injectable small
  `staleMs` + injected clock for stale detection/takeover; missing-hb
  stealable; fresh lock never stolen; release/re-claim; default 900 s against
  a backdated mtime.

### 1.3 `src/lenses.js` — verify-lens runner (refute-first, board-grounded)

Engine semantics:

- Risk-tier lens sets:
  - `mechanical` → `['tests', 'git']`
  - `implementation` → `['tests', 'git', 'skeptic']`
  - `prod` → `['tests', 'deploy', 'git', 'skeptic']`
  - unknown/absent risk → `implementation` (engine fallback).
- **prod = skeptic ×2:** the engine fires the skeptic lens twice on
  `risk=prod` (two independent verifier models, both verdicts must pass).
  `LENS_SETS.prod` keeps the single canonical `'skeptic'` entry and `runLenses`
  invokes `lensEvaluators.skeptic` `PROD_SKEPTIC_RUNS` (= 2) times on prod,
  tagging `instance: 1 | 2`; both verdicts weigh in the consensus.
- **Fail-closed mapping** (WF-VERIFY-CORE): a null / missing / malformed /
  throwing verdict for a deterministic lens (`tests`, `git`, `deploy`) →
  `pass: false`, `failClosed: true`. A missing skeptic on non-prod stays the
  engine's advisory skip (`pass: true`, `advisory: true`); on prod it is
  fail-closed (`pass: false`).
- **Consensus step:** `consensus(verdicts, additionalDefects?)` returns
  `{ converged, defects }`; any failing verdict (or malformed verdict, or any
  additional consolidator defect) → `converged: false`; empty verdict set →
  `converged: false`. `runLenses` returns
  `{ goal, taskId, risk, lenses, verdicts, consensus, passed }` where `passed`
  requires a non-empty verdict set, every verdict `pass === true`, and the
  consensus converged. Only a literal `pass: true` passes (truthy non-booleans
  are coerced false).
- **Refute-first, board-grounded:** a lens is an injectable evaluator
  (`lensEvaluators[lens]`, sync or async — the core performs NO network/LLM
  calls). It receives
  `{ lens, goal, taskId, risk, boardEntries, refute: true, stance: 'refute-first' }`
  where `boardEntries` is the task's board grounding: FACT / FAIL / DONE entries
  selected from the board (attributed entries + unattributed FACT/FAIL; a
  different task's attributed entries are excluded), cloned per evaluator.
  `groundingEntries(boardEntries, taskId)` is exported for direct use.

Deviations / additions:

- The engine's lens prompts and consensus are model dispatches with JSON
  schemas; the package replaces the model boundary with injectable evaluator
  functions and turns the consolidator into a deterministic consensus function
  (no LLM, no network).
- The engine's full verdict schema fields (alignment, checks, score, …) are
  carried through untouched when an evaluator emits them; the core only
  enforces `lens`/`pass`/fail-closed defaults.

### 1.4 `src/receipts.js` — the receipts export

Engine semantics (concept): every run emits a graded, spend-audited,
policy-pinned receipt carrying a content hash.

Ported/designed behavior:

- `canonicalJson(value)` — deterministic canonical JSON: object keys sorted
  recursively (key-order stable), JSON scalar encoding, undefined/function/
  symbol object properties omitted, array holes → `null`.
- `contentHash(value)` — `sha256` hex over the canonical JSON of the receipt
  body.
- `buildReceipt(options)` — board-derived receipt for one run/task. Body:
  `{ version, type: 'delm-receipt', runId, taskId, goal, entries: [{ kind,
  fields }], counts: { facts, fails, dones }, verdicts, consensus, passed,
  issuedAt }`. Entries are the task's board entries (attributed + unattributed
  FACT/FAIL, board order); verdicts are normalized to a fixed known-field set;
  `passed` derives from verdicts + consensus unless explicitly supplied.
  Deterministic: no clock is read (pass `issuedAt` explicitly); repeated builds
  of the same inputs produce the same `contentHash`. `extra` body fields are
  allowed but can never override built-in keys, `contentHash`, or `anchor`.
- **Reserved `anchor` object field:** default
  `{ status: 'reserved', scheme: null, ref: null }`
  (`makeReservedAnchor()`). It is deliberately OUTSIDE the content hash so an
  external anchoring adapter can attach a proof later without invalidating the
  body hash. An ERC-8004 anchoring adapter is a MAY-stub and is NOT
  implemented — `src/receipts.js` has NO chain dependency (no ethers/viem, no
  network, no keys).
- `verifyReceipt(receipt)` — recomputes the hash over the body (everything
  except `contentHash` and `anchor`), checks the reserved anchor object is
  present, and returns
  `{ valid, expectedHash, actualHash, hashMatches, anchorPresent, reason }`.
  Tampering a body field or the hash → `valid: false`; a missing anchor object
  → `valid: false`; filling the anchor later keeps the body hash valid.

---

## 2. Package manifest, CI, example, README

- **`package.json`:**
  - `keywords` includes `"pi-package"`; a `"pi"` manifest object
    (`{ "extensions": [], "examples": ["examples/agent.example.js"] }`).
  - `peerDependencies`: `"@earendil-works/pi-coding-agent": "1.3.0"` (charter
    §4 verified pin, exact version).
  - `peerDependenciesMeta` marks that peer **optional** — required for
    `npm ci` to stay in sync with the existing `package-lock.json` (the lock
    file is not in the declared edit sites; npm ci errors `EUSAGE … Missing:
    @earendil-works/pi-coding-agent@1.3.0 from lock file` when the peer is
    required). The pin remains declared at the exact charter version.
  - helper scripts `brand` and `probe:pi`.
- **`.github/workflows/ci.yml`:** `test` job (checkout, setup-node 22.19.0,
  `npm ci`, `npx vitest run`, `bash scripts/check-brand-invisible.sh`) and
  `pi-compat` job (`bash scripts/pi-compat-probe.sh`). The brand gate is a CI
  step from commit one (charter §2).
- **`scripts/pi-compat-probe.sh`:** verifies the peer pin in `package.json`
  equals the charter pin `1.3.0`, checks the `pi-package` keyword + `pi`
  manifest, then probes the pinned version — local install version if
  present, otherwise `npm view @earendil-works/pi-coding-agent@1.3.0 version`
  (fail-closed; `PI_COMPAT_PROBE_OFFLINE=1` skips only the registry probe).
  Exit 0 = pass.
- **`examples/agent.example.js`:** runnable, pure JS, no network — seed board
  ITEM → claim → CLAIM/FACT/DONE entries → lens runner with stub evaluators →
  consensus → receipt build (prints content hash) → verify → release. Run with
  `node examples/agent.example.js`.
- **`README.md`:** Quickstart section added (the core API in a few lines +
  pointers to the four modules and the carve record). No other README text
  changed.

## 3. Test matrix (new)

| suite | tests | covers |
|---|---|---|
| `src/board.test.js` | 12 | render/parse round-trip every kind, limits/clipping, garbled tolerance, append-only byte preservation, item filtering, core invariants |
| `src/claims.test.js` | 12 | claim/heartbeat/release, two-concurrent-claims one winner, fresh contested, injectable stale takeover, default 900 s stale (backdated hb), missing-hb stealable, invalid ids |
| `src/lenses.test.js` | 10 | risk-tier lens sets, mechanical/implementation/prod runs, prod skeptic ×2, board grounding context, fail-closed mapping, consensus convergence/defects |
| `src/receipts.test.js` | 8 | canonical JSON key-order stability, sha256 content hash, build/verify, tamper detection, anchor exclusion, determinism, task scoping, chain-free guard |

Full package suite at carve time: 7 test files, 135 tests passed (93
pre-existing W2/W3 tests + 42 new).

## 4. Deviations summary

1. **No LLM / no network in the core:** engine lens + consensus prompts are
   replaced by injectable evaluator functions and deterministic consensus;
   board/claim file ops are synchronous Node built-ins instead of shell
   instructions.
2. **Board parser is new** (the engine never parsed its own board); optional
   `item=` on FACT/FAIL added for multi-task attribution.
3. **Receipts content hash + reserved anchor** are the package's chain-free
   realization of the engine's receipts concept; ERC-8004 anchoring adapter is
   a MAY-stub, not shipped.
4. **prod skeptic ×2** is expressed by invoking the single `skeptic` evaluator
   twice (`PROD_SKEPTIC_RUNS = 2`) while `LENS_SETS.prod` keeps the canonical
   four-lens list.
5. **`peerDependenciesMeta.optional: true`** added so `npm ci` works with the
   unchanged lockfile; the exact peer pin `1.3.0` stands.
6. **Learn + Decay excluded** from the four core modules by contract.

## 5. Verification (run 2026-12-14)

- `npx vitest run src` → exit 0 (7 files, 135 tests)
- required-files existence check → exit 0
- `node examples/agent.example.js` → exit 0
- package manifest greps (peer pin 1.3.0, `pi-package`, `"pi"`) → exit 0
- `learn|decay` grep over the four core files → 0 files (exit 0 gate)
- receipts contentHash + anchor greps → exit 0
- CI greps (`check-brand-invisible`, `pi`) → exit 0
- `bash scripts/check-brand-invisible.sh` → exit 0 (clean)
