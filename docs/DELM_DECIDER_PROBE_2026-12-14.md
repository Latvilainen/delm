# DELM decider — Phase-0 live probe memo (2026-12-14)

**Goal:** GOAL 4 `DECIDER-IFACE-GUARDED` — the pluggable `decide()` backend
interface with one default hosted adapter (**SubQ Snap**) behind BYO-key auth
and a daily budget guard, plus a required no-key degradation mode.

**Probe date:** 2026-12-14 (live probes run by the main session; the operator's
key lives in a local env file and is never committed — every reference here is
to `$SUBQ_API_KEY` only). **No credentials, tokens, or key material appear in
this memo.**

**API version pin:** endpoint `/v1/systemone` (`SUBQ_API_VERSION = 'v1'`,
`SUBQ_ENDPOINT = 'https://api.subq.ai/v1/systemone'`).
**Model pin:** `subq-snap-1.3` (`SUBQ_MODEL`). The vendor's models page lists
`subq-snap-1.2` as shut down 2026-12-07; the pin must not move without a
re-probe of this memo's shapes.

---

## 1. Endpoint & authentication

- Method/URL: `POST https://api.subq.ai/v1/systemone`
- Headers: `Authorization: Bearer $SUBQ_API_KEY`, `Content-Type: application/json`
- Auth is BYO key: the adapter reads `process.env.SUBQ_API_KEY` (or an
  explicitly injected key for tests); nothing is hardcoded.

Live error shapes observed:

| Status | Body (exact shape) | Meaning |
|---|---|---|
| 401 | `{"detail":{"error_type":"authentication_error","message":"Missing or invalid API key."}}` | missing/invalid key |
| 422 | `{"detail":{"error_type":"validation_error","message":"questions/q: must have required property 'instructions'; ..."}}` | request validation |

Error envelope in general: `{"detail": {"error_type": "<type>", "message": "<text>"}}`.

---

## 2. Request / response contract (as probed)

Request:

```json
{
  "model": "subq-snap-1.3",
  "state": "<text | object | array>",
  "questions": {
    "<name>": { "type": "noul | choice | score", "instructions": "<what to judge>", "criteria": "..." }
  }
}
```

Question-type shapes (docs reference, verified in live probe):

- `noul` (yes/no): `criteria` is `{"true": "<desc>", "false": "<desc>"}` (both
  optional). Answer: `{"type":"noul","noul": <0..1 probability of yes>}`.
- `choice`: `criteria` is an object of 2–2,500 named options; each value is a
  description string or `null`. Answer:
  `{"type":"choice","choice":"<option name>","probabilities":{<every option>: <prob>},"confidence": <0..1>}`.
- `score`: `criteria` is an ordered array of 2–10 level labels (low → high).
  Answer: `{"type":"score","score": <probability-weighted value, may fall between levels>,"legend":{"0":"<label>",...},"probabilities":{"0":<prob>,...},"confidence": <0..1>}`.

Response top level:

```json
{
  "model": "subq-snap-1.3",
  "answers": { "<name>": { "...": "per-type answer" } },
  "usage": { "input_tokens": 141, "output_tokens": 0 }
}
```

- `usage.output_tokens` is always `0`; billing is input-token only.
- At most 256 named questions per request; 16 optional `images` per request
  (`{mediaType: image/png|image/jpeg|image/webp, base64: <raw base64, no data: prefix>}`)
  — images are not used by the decider adapter in this version.
- Context limit: 384K tokens.

---

## 3. Live probe evidence (2026-12-14)

HTTP 200 sample — `state`: "Bitcoin price dropped 12% in one hour; volume 3x average."

- `answers.volatile.noul` = `0.9997382760047913`
- `answers.regime`: `choice` = `"downtrend"`, `probabilities` =
  `{downtrend: 0.9994497895240784, uptrend: 0.0002860642271116376, chop: 0.0002641025639604777}`,
  `confidence` = `0.9991746842861176`
- `usage.input_tokens` = `141`

The same session probed the error paths above (bad key → 401
`authentication_error`; question missing `instructions` → 422
`validation_error`). All tests in this repo stub `fetch` — no test reaches the
network.

---

## 4. Status codes, retries, and limits

Documented / observed statuses and the adapter's mapping to an honest
`unavailable` reason:

| Status | `error_type` / meaning | Adapter reason | Retry? |
|---|---|---|---|
| 400 | over token limit / rejected request | `bad_request` | no |
| 401 | `authentication_error` | `authentication_error` | no |
| 402 | insufficient credits | `insufficient_credits` | no |
| 403 | model forbidden | `model_forbidden` | no |
| 413 | `request_too_large` | `request_too_large` | no |
| 422 | `validation_error` | `validation_error` | no |
| 429 | rate limit | `rate_limited` | yes (bounded backoff) |
| 5xx (incl. 503 / 529 overloaded) | server error / overloaded | `server_error` / `overloaded` | yes (bounded backoff) |

- Retry policy (`subq-adapter.js`): default `maxRetries = 2` (3 attempts total)
  with exponential backoff from `retryDelayMs = 250` (attempt 2 waits 250 ms,
  attempt 3 waits 500 ms); network errors retry on the same budget; retries
  exhausted → `unavailable` with `retryable: true`.
- **Rate limits** (vendor docs): 1,200 req/min, 6M tokens/min, 100 concurrent.
- Request limits: 256 questions, 2,500 options, 16 images; 384K context.

---

## 5. Pricing claim (vendor docs, recorded 2026-12-14)

The vendor's models documentation states **text and image input and output are
FREE** for SubQ Snap. This is recorded as a **vendor-docs claim** as of
2026-12-14 — it was not independently verified against a billing statement; the
probe only shows `usage.input_tokens = 141, output_tokens = 0`. Because a
"free" claim can change, the decider adapter still enforces a self-imposed
daily budget guard at its choke point (below) so a pricing/limit change cannot
silently drain spend.

---

## 6. Delm adapter decisions (what shipped on top of the probe)

### Tri-state degradation — never a silent guess

Every `decide()` call returns a result whose `status` is one of three states,
plus per-answer statuses and a `degradation` object:

| State | Meaning |
|---|---|
| `scored` | a probability-bearing answer exists for every requested question |
| `UNSCORED` | the check ran but honestly cannot score (no lexical signal, adapter omitted the answer, or the answer failed validation) — score fields are explicitly `null`, never fabricated |
| `unavailable` | the check itself could not run (missing key in an explicitly hosted call, daily budget denied, transport/HTTP failure, adapter crash) |

Top-level `status` is the worst state present (`scored < UNSCORED <
unavailable`); every non-scored result sets `degraded: true` and fills
`degradation { state, reason, reasons, detail? }`.

### Daily budget guard at the adapter choke point (reuses SPEND-GUARD-V1)

- `src/decide/budget-guard.js` wraps `src/spend/` (`createLedger`, `SpendGate`,
  `SpendDeniedError`) — one locked reserve → action → record → release
  transaction per request attempt, **armed by default, fails closed**.
- Daily bucketing: one ledger directory per UTC day under
  `<spendDir>/<YYYY-MM-DD>/ledger.json` (mode `0600`). Default `spendDir` is
  `$DELM_SPEND_DIR` or `~/.delm/spend`.
- Default daily budget: **1,000 request units/day** (`DEFAULT_DAILY_BUDGET`),
  unit = one outbound HTTP request attempt (a retry is another attempt and is
  charged another unit).
- Denied budget → `unavailable` with `reason: 'budget_exhausted'` and the
  request is never sent; an unusable ledger (unreservable) also fails closed
  (`budget_guard_unavailable`).

### No-key degradation mode (required — fresh install boots without a key)

- With no `SUBQ_API_KEY` in the environment, the default `decide()` path
  selects `src/decide/no-key.js` (`no-key-heuristic`): a deterministic,
  offline lexical-overlap scorer. It makes **zero network calls**, reads no
  key, and when the state shares no lexical signal with a question's criteria
  it returns an explicit `UNSCORED` (`no_lexical_signal`) — never a fabricated
  probability. It is labelled `heuristic: true` and is not a model prediction.
- An explicitly hosted call (`backend: 'subq'`) with no key returns
  `unavailable` / `missing_api_key` (the request is never sent).

### Drop-in adapters (not v1 work)

Local weights and the tape-label-trained model plug into the same seam by
construction: an object `{ id, model?, async evaluate({ questions, state }) }`
(or a bare function), returning SubQ-native answer shapes in `answers.<name>`.
No changes to `decide()` are needed.

### Sort-never-trade bright lines

`BRIGHT_LINES` is frozen with `authority: 'sort-only'`, `tradeAuthority:
false`, `sortNeverTrade: true`. Every `decide()` result carries those markers
(`assertSortOnly` rejects a tampered result or an adapter that claims trade
authority). `rankChoices(answer)` returns sorted `{ option, probability }`
sort keys only. The decider never authorizes, signs, or executes a trade.
