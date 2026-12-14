# delm — policy sketch: policy, not authority

**Date:** 2026-12-14 · **Status:** DESIGN SKETCH — not a build, not signing code.
**Goal:** POLICY-NOT-AUTHORITY-DOC (W3 / GOAL 6).
**Companion stub:** `src/policy/eval.js` + `src/policy/policy.test.js`.

> **Headline default — SAGE-FIN discipline: fail closed, never fail open.**
> Anything the evaluator cannot positively verify is blocked: no policy → no
> pass; unparseable policy → blocked; malformed request, unknown field,
> expired window, revocation, nonce mismatch, or budget overflow → blocked.

delm states its identity as: *“Every run ships a graded, spend-audited,
policy-pinned receipt. Never holds your keys.”* This sketch pins what
“policy” means before any code grows around it. It is a **design artifact**:
a field-set mapping table, a signer-separation diagram, an enforcement-site
table, and a minimal fail-closed evaluator stub. It deliberately contains
**no typed struct, no signing format, and no chain-bound anything**
(anti-scope §3.3: delm must function with no blockchain present).

---

## 1. Policy schema — field-set mapping to the Axol/Xochi mandate envelope

The reference grammar is the Axol / Xochi **mandate envelope**: a human→agent
spending-authority artifact presented per request and checked per request.
Its field set is portable; its *encoding* (EIP-712 typed data) is not.

**Mapping table (field-set only):**

| delm policy field | delm shape (plain JSON) | Axol/Xochi mandate envelope field | Transpose note |
|---|---|---|---|
| `scopes` | non-empty array of non-empty strings (action classes, e.g. `decide`, `spend`, `verify`) | `scopes` (reference set `{quote, execute, stealth_claim}`) | Same role: allowed action classes. delm keeps its own action-class vocabulary — no trade semantics. |
| `max_amount_usd` | finite number ≥ 0 | `max_amount_usd` | Same meaning: cumulative USD ceiling for the envelope's lifetime. |
| `max_calls` | integer ≥ 0 | `max_calls` | Same meaning: call-count ceiling. |
| `expires_at` | positive number — Unix epoch **milliseconds** | `expires_at` | Unit transpose is explicit: same instant, stored in epoch ms. The evaluator blocks at `now >= expires_at`. |
| `nonce` | non-empty string or integer ≥ 0 | `nonce` | Envelope uniqueness. Presented per request (`request.nonce`) and matched strictly; a mismatch or absence blocks. |
| `revoked` | optional boolean (absent = not revoked) | revocability of the envelope | Revocation is a first-class check: `revoked: true` blocks every request. The reference envelope is revocable; delm keeps the flag local. |
| — *(per-request verification)* | every request is evaluated fresh — no cached “passed once” verdict | presented per request (reference sends it per request) | Per-request verification is the contract: one request, one verdict, one reason code. |

**What this is NOT (hard boundary):**

- **Not typed-struct/EIP-712 code.** A typed signing struct is chain-bound —
  it carries a domain separator and a chain identifier, and importing that
  grammar into a package whose anti-scope forbids chain dependency is
  self-defeating. The EIP-712 envelope is cited here only as the *source
  grammar* for the field set.
- **Not signing code.** Nothing in this package signs, recovers, or verifies
  a cryptographic signature yet. The external signer and any signature
  verification arrive with **v2** (see §2).
- **Not a mandate service build.** No counters service, no remote
  enforcement, no network call. The stub in `src/policy/eval.js` is
  stateless and pure: the caller supplies the clock and the usage counters.

A future envelope can be transposed field-for-field from this table; the
transposition work is a v2 design pass, gated on the external signer.

---

## 2. Keyless-signer separation — policy, not authority

**Law: the agent never holds money authority.** The signer is external to
the agent, holds the only key material, and arrives with **v2**. In v1 the
package is keyless by construction: no private keys in the repo, none in the
environment, none in the worker process, none in a receipt.

```mermaid
flowchart LR
    H[Human principal<br/>holds the key — never the agent] -->|authorizes envelope| S[External signer<br/>v2 — out-of-process, holds key material]
    S -->|signs the mandate envelope| P[Policy artifact<br/>plain JSON field set<br/>scopes · max_amount_usd · max_calls · expires_at · nonce · revoked]
    P -->|presented per request| E[Policy evaluator<br/>src/policy/eval.js<br/>fail-closed verdict]
    A[Agent worker / run loop<br/>NO keys, NO money authority] -->|request: scope · amount_usd · nonce| E
    E -->|allow / block| L[Enforcement site<br/>spend gate · dispatch · decider adapter]
    L -->|only after allow| R[Receipt<br/>policy-pinned, content hash]
    R -.->|v2: counters / revocation observed here| S
```

Boundary notes:

- **v1 (today):** the policy artifact is unsigned local JSON. The evaluator
  checks shape and bounds. There is no key anywhere in delm. A missing or
  unparseable policy is blocked.
- **v2 (arrives with the external signer):** the signer signs the same field
  set (transposed into whatever envelope the host chooses). Signature
  verification sits at the signer boundary — never inside the agent. The
  agent continues to hold **no** key material and **no** money authority.
- **Separation invariant:** policy is what the agent may do; authority is
  who can spend. The agent can only *evaluate* policy. The external signer,
  never the agent, carries authority.

---

## 3. Enforcement-site table

One evaluator, several enforcement sites. Every site calls the same
fail-closed verdict and treats anything other than `verdict === "allow"` —
including an exception, a missing result, a timeout, or a malformed policy —
as **blocked**. Sites marked *planned* are integration points, not edits made
by this goal.

| # | Enforcement site | Where | When | On block | Status |
|---|---|---|---|---|---|
| 1 | Policy evaluator (the verdict itself) | `src/policy/eval.js` — `evaluatePolicy()` | per request — before any action runs | returns `{ verdict: "block", code, reason }`; never throws | **shipped in this goal (stub)** |
| 2 | Spend choke point | `src/spend/gate.js` — `SpendGate` (single API-spend gate; ledger reserve→record→release) | before `reserve` — a blocked request never reserves budget | `SpendDeniedError` / no reservation, wrapped action never runs | planned integration (file outside this goal's edit sites) |
| 3 | Decider adapter choke point | `src/decide/` (W3 sibling goal DECIDER-IFACE-GUARDED) | before any hosted decision call | honest `UNSCORED` / refused call — never a silent guess | planned integration |
| 4 | Dispatch / claim boundary | run loop before a worker task is dispatched | once per run, before dispatch | run refused / marked blocked on the board | planned (v2 wiring) |
| 5 | Receipt emission | receipt writer — policy-pinned receipt | at run close | receipt records the policy pin + verdict reason; unmatched policy = failed receipt | planned (DELM-CORE-CARVE) |
| 6 | External signer boundary | external signer — v2, out-of-process | per request — signature check before counters decrement | refused at the signer; agent never sees authority | **v2 — arrives with the external signer** |

**Ordering rule:** site 1 (the evaluator) is pure and side-effect-free; every
other site is a *caller* of it. If a caller cannot reach a verdict (crash,
exception, missing policy, unparseable input), the caller blocks — fail
closed, never fail open. No site may bypass site 1 with a local “looks fine”
shortcut.

**Counter and revocation state:** the stub is stateless. The caller supplies
`context.usage = { calls_used, amount_used_usd }` and `context.now`. In v2
the authoritative counters and revocation state move to the external signer
boundary; the evaluator still refuses to run without a valid policy and
bounds.

---

## 4. Fail-closed eval stub (`src/policy/eval.js`)

Minimal, pure, dependency-free ESM module. No network, no wallet, no chain
library, no signing.

- `evaluatePolicy(policy, request, context?)` → frozen verdict object
  `{ verdict: "allow" | "block", allowed: boolean, code, reason }`.
- `parsePolicy(input)` → `{ ok: true, policy }` or
  `{ ok: false, code, reason }`; accepts a plain object or a JSON string.

Inputs:

- `policy` — the field set from §1 (plain object, or JSON text of one).
- `request` — `{ scope, amount_usd, nonce }`; `amount_usd` finite ≥ 0;
  `nonce` must equal the policy nonce, strict equality.
- `context` — optional `{ now?, usage? }`; `now` is epoch ms (defaults to the
  clock), `usage` is `{ calls_used, amount_used_usd }` (defaults to zero when
  omitted). Invalid context blocks.

Fail-closed code set (every non-`ALLOW` code returns `verdict: "block"`):

| code | trigger |
|---|---|
| `ALLOW` | policy valid + request in bounds (scope, nonce, amount, calls, expiry, not revoked) |
| `NO_POLICY` | policy is `undefined`, `null`, or an empty/whitespace string — **no policy → no pass** |
| `UNPARSEABLE_POLICY` | JSON parse failure, or a non-plain-object policy — **unparseable → blocked** |
| `UNKNOWN_POLICY_FIELD` | policy carries a field outside the §1 field set |
| `INVALID_POLICY` | missing/invalid required field or invalid `revoked` type |
| `REVOKED` | `policy.revoked === true` |
| `EXPIRED` | `now >= expires_at` |
| `INVALID_REQUEST` | request is not a plain object or scope/amount invalid |
| `NONCE_MISMATCH` | request nonce missing or not strictly equal to policy nonce |
| `SCOPE_NOT_ALLOWED` | request scope not in `policy.scopes` |
| `AMOUNT_EXCEEDED` | `usage.amount_used_usd + request.amount_usd > max_amount_usd` |
| `CALLS_EXCEEDED` | `usage.calls_used + 1 > max_calls` |
| `INVALID_CONTEXT` | invalid clock or usage counters / unknown context field |
| `EVAL_ERROR` | any unexpected internal exception — caught at the boundary and blocked |

The only path to `allow` is a fully validated policy + request + context.
Tests in `src/policy/policy.test.js` pin every fail-closed branch.

---

## 5. Explicit non-goals

- No typed structs, no EIP-712 encoding, no domain separator, no chain id,
  no signing library, no chain dependency (anti-scope §3.3).
- No key material anywhere: not in the repo, not in env, not in the agent
  process — the signer is external and arrives with v2.
- No trade adapter, no asset, no token, no execution path (anti-scope §3.1–2).
- No remote enforcement service and no budget-counter service in v1; the
  stub is stateless and caller-fed.
- No wiring into `src/spend/` or `src/decide/` by this goal — those remain
  the planned enforcement sites listed in §3.
