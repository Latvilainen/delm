// DECIDER-IFACE-GUARDED — the ONE default hosted adapter: SubQ Snap.
//
// POST https://api.subq.ai/v1/systemone (API version pin: v1 / systemone),
// model pinned to `subq-snap-1.3`, Authorization: Bearer $SUBQ_API_KEY read
// from the environment (BYO key — never hardcoded).
//
// Every outbound request attempt passes through the daily budget guard
// (./budget-guard.js -> SPEND-GUARD-V1 ../spend/) at this choke point: the
// guard fails closed, and a denied/exhausted budget surfaces as an honest
// `unavailable` result — the request is never sent and no answer is guessed.
//
// The adapter returns SubQ's native answer shapes (`noul` | `choice` |
// `score`) in `answers.<name>`; ./index.js normalizes and validates them.
// Missing key -> `unavailable` (missing_api_key): when run through the
// default decide() path this adapter is only selected if a key is present;
// keyless installs use ./no-key.js.

import {
  createDailyBudgetGuard,
  defaultSpendDir,
  utcDateKey,
  DEFAULT_DAILY_BUDGET,
} from './budget-guard.js';

export const SUBQ_API_VERSION = 'v1';
export const SUBQ_MODEL = 'subq-snap-1.3';
export const SUBQ_ENDPOINT = 'https://api.subq.ai/v1/systemone';
export const SUBQ_ADAPTER_ID = 'subq-snap';
export const SUBQ_DEFAULT_TIMEOUT_MS = 30_000;
export const SUBQ_DEFAULT_MAX_RETRIES = 2;
export const SUBQ_DEFAULT_RETRY_DELAY_MS = 250;

// HTTP status -> honest unavailable reason (SubQ documented statuses).
export const SUBQ_STATUS_REASONS = Object.freeze({
  400: 'bad_request',
  401: 'authentication_error',
  402: 'insufficient_credits',
  403: 'model_forbidden',
  413: 'request_too_large',
  422: 'validation_error',
  429: 'rate_limited',
  500: 'server_error',
  502: 'server_error',
  503: 'overloaded',
  504: 'server_error',
  529: 'overloaded',
});

export class SubqAdapterError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SubqAdapterError';
    for (const [k, v] of Object.entries(details)) {
      if (k !== 'name' && k !== 'message') this[k] = v;
    }
  }
}

export function resolveSubqApiKey(apiKey, env = process.env) {
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) return apiKey.trim();
  if (env && typeof env.SUBQ_API_KEY === 'string' && env.SUBQ_API_KEY.trim().length > 0) {
    return env.SUBQ_API_KEY.trim();
  }
  return null;
}

export function isRetryableStatus(status) {
  return status === 429 || (typeof status === 'number' && status >= 500);
}

// SubQ request body: { model, state, questions: { name: { type, instructions, criteria } } }
export function buildSubqRequestBody({ questions, state, model = SUBQ_MODEL }) {
  const qs = {};
  for (const [name, q] of Object.entries(questions)) {
    const out = { type: q.type, instructions: q.instructions };
    if (q.criteria !== undefined) out.criteria = q.criteria;
    qs[name] = out;
  }
  return { model, state, questions: qs };
}

// SubQ error body shape: {"detail": {"error_type": "...", "message": "..."}}
export function parseSubqErrorBody(bodyText) {
  let parsed = null;
  if (typeof bodyText === 'string' && bodyText.length > 0) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }
  let errorType = null;
  let message = null;
  if (parsed && typeof parsed === 'object') {
    const detail = parsed.detail && typeof parsed.detail === 'object' ? parsed.detail : parsed;
    if (typeof detail.error_type === 'string') errorType = detail.error_type;
    if (typeof detail.message === 'string') message = detail.message;
  }
  if (!message && typeof bodyText === 'string' && bodyText.length > 0) {
    message = bodyText.slice(0, 300);
  }
  return { errorType, message };
}

export function classifySubqHttpError(status, bodyText) {
  const { errorType, message } = parseSubqErrorBody(bodyText);
  const reason = SUBQ_STATUS_REASONS[status] ?? `http_${status}`;
  return {
    retryable: isRetryableStatus(status),
    reason,
    detail: { status, errorType, message },
  };
}

function makeTimeoutSignal(timeoutMs) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return null;
  return AbortSignal.timeout(timeoutMs);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unavailable(reason, detail, retryable, requests) {
  return {
    status: 'unavailable',
    reason,
    detail: detail ?? {},
    retryable: !!retryable,
    usage: { inputTokens: null, outputTokens: null, requests },
  };
}

export function createSubqAdapter(options = {}) {
  const {
    apiKey,
    env = process.env,
    model = SUBQ_MODEL,
    endpoint = SUBQ_ENDPOINT,
    fetchImpl,
    budgetGuard,
    spendDir,
    dailyBudget,
    now = () => Date.now(),
    maxRetries = SUBQ_DEFAULT_MAX_RETRIES,
    retryDelayMs = SUBQ_DEFAULT_RETRY_DELAY_MS,
    sleep,
    timeoutMs = SUBQ_DEFAULT_TIMEOUT_MS,
    tag = 'decider',
    onEvent = null,
  } = options;

  if (typeof model !== 'string' || model.length === 0) {
    throw new SubqAdapterError('SubQ adapter requires a non-empty model pin');
  }
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw new SubqAdapterError('SubQ adapter requires a non-empty endpoint');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new SubqAdapterError('maxRetries must be a non-negative integer');
  }
  if (typeof retryDelayMs !== 'number' || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new SubqAdapterError('retryDelayMs must be a finite non-negative number');
  }
  if (typeof now !== 'function') {
    throw new SubqAdapterError('now must be a clock function');
  }

  const doSleep = typeof sleep === 'function' ? sleep : defaultSleep;
  const guard =
    budgetGuard ??
    createDailyBudgetGuard({
      dir: spendDir ?? defaultSpendDir(env),
      dailyBudget: dailyBudget ?? DEFAULT_DAILY_BUDGET,
      tag,
      now,
      onEvent,
    });

  async function evaluate({ questions, state } = {}) {
    if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
      return unavailable('invalid_request', { message: 'questions must be an object map' }, false, 0);
    }
    if (state === undefined || state === null) {
      return unavailable('invalid_request', { message: 'state is required' }, false, 0);
    }
    const key = resolveSubqApiKey(apiKey, env);
    if (!key) {
      return unavailable(
        'missing_api_key',
        { message: 'SUBQ_API_KEY is not set; BYO key via env or use the no-key adapter' },
        false,
        0,
      );
    }
    let bodyString;
    try {
      bodyString = JSON.stringify(buildSubqRequestBody({ questions, state, model }));
    } catch (err) {
      return unavailable(
        'invalid_request',
        { message: `request body is not JSON-serializable: ${err && err.message ? err.message : String(err)}` },
        false,
        0,
      );
    }

    const counters = { requests: 0 };

    async function oneAttempt() {
      const f = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
      if (typeof f !== 'function') {
        return { kind: 'no_fetch', detail: { message: 'no fetch implementation available' } };
      }
      counters.requests += 1;
      const init = {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: bodyString,
      };
      const signal = makeTimeoutSignal(timeoutMs);
      if (signal) init.signal = signal;

      let res;
      try {
        res = await f(endpoint, init);
      } catch (err) {
        return {
          kind: 'network',
          message: err && err.message ? err.message : String(err),
        };
      }

      let rawText = null;
      let parsed = null;
      let parsedOk = false;
      try {
        if (res && typeof res.text === 'function') {
          rawText = await res.text();
          if (typeof rawText === 'string' && rawText.length > 0) {
            try {
              parsed = JSON.parse(rawText);
              parsedOk = true;
            } catch {
              parsedOk = false;
            }
          }
        } else if (res && typeof res.json === 'function') {
          parsed = await res.json();
          parsedOk = true;
        }
      } catch (err) {
        return {
          kind: 'network',
          message: `response read failed: ${err && err.message ? err.message : String(err)}`,
        };
      }

      const status = typeof res?.status === 'number' ? res.status : res?.ok === false ? 500 : 200;
      if (status < 200 || status >= 300) {
        const bodyText =
          typeof rawText === 'string' && rawText.length > 0
            ? rawText
            : parsed !== null && parsed !== undefined
              ? JSON.stringify(parsed)
              : '';
        return { kind: 'http', status, bodyText };
      }

      if (!parsedOk || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { kind: 'bad_response', detail: { status, message: 'non-JSON or non-object response body' } };
      }
      if (!parsed.answers || typeof parsed.answers !== 'object' || Array.isArray(parsed.answers)) {
        return { kind: 'bad_response', detail: { status, message: 'response missing answers object' } };
      }
      const usage = parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : {};
      const inputTokens = Number.isFinite(usage.input_tokens) ? usage.input_tokens : null;
      const outputTokens = Number.isFinite(usage.output_tokens) ? usage.output_tokens : null;
      const respModel = typeof parsed.model === 'string' && parsed.model.length > 0 ? parsed.model : null;
      return {
        kind: 'ok',
        answers: parsed.answers,
        inputTokens,
        outputTokens,
        respModel,
      };
    }

    const maxAttempts = maxRetries + 1;
    let lastFailure = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (attempt > 1) {
        const delay = retryDelayMs * 2 ** (attempt - 2);
        if (delay > 0) await doSleep(delay);
      }

      let run;
      try {
        run = await guard.tryRun(
          async () => ({ amount: 1, outcome: await oneAttempt() }),
          { tag, estimate: 1 },
        );
      } catch (err) {
        return unavailable(
          'budget_guard_error',
          { message: err && err.message ? err.message : String(err) },
          false,
          counters.requests,
        );
      }

      if (!run.allowed) {
        const reason = run.reason === 'budget_exhausted' ? 'budget_exhausted' : 'budget_guard_unavailable';
        return unavailable(
          reason,
          {
            deniedReason: run.reason,
            dailyBudget: guard.dailyBudget ?? dailyBudget ?? null,
            dateKey: utcDateKey(guard.now ? guard.now() : now()),
            spent: run.spent ?? null,
            held: run.held ?? null,
            message: 'daily decider budget guard denied the request; check not run',
          },
          false,
          counters.requests,
        );
      }

      const outcome = run.result && run.result.outcome ? run.result.outcome : { kind: 'bad_response', detail: {} };

      if (outcome.kind === 'ok') {
        return {
          status: 'ok',
          answers: outcome.answers,
          model: outcome.respModel ?? model,
          usage: {
            inputTokens: outcome.inputTokens,
            outputTokens: outcome.outputTokens,
            requests: counters.requests,
          },
        };
      }

      if (outcome.kind === 'http') {
        lastFailure = classifySubqHttpError(outcome.status, outcome.bodyText);
      } else if (outcome.kind === 'network') {
        lastFailure = { retryable: true, reason: 'network_error', detail: { message: outcome.message } };
      } else if (outcome.kind === 'no_fetch') {
        return unavailable('fetch_unavailable', outcome.detail, false, counters.requests);
      } else {
        lastFailure = { retryable: false, reason: 'invalid_response', detail: outcome.detail ?? {} };
      }

      if (!lastFailure.retryable || attempt >= maxAttempts) {
        return unavailable(
          lastFailure.reason,
          { ...(lastFailure.detail ?? {}), requests: counters.requests },
          lastFailure.retryable,
          counters.requests,
        );
      }
    }

    return unavailable(
      lastFailure ? lastFailure.reason : 'unavailable',
      { ...((lastFailure && lastFailure.detail) || {}), requests: counters.requests },
      true,
      counters.requests,
    );
  }

  return {
    id: SUBQ_ADAPTER_ID,
    model,
    endpoint,
    apiVersion: SUBQ_API_VERSION,
    requiresKey: true,
    heuristic: false,
    guard,
    evaluate,
  };
}

export default createSubqAdapter;
