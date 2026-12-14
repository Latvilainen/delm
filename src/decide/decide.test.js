import { describe, it, expect, afterEach, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtemp, rm, readdir, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  decide,
  validateQuestion,
  validateQuestions,
  validateState,
  normalizeAnswer,
  rankChoices,
  assertSortOnly,
  BRIGHT_LINES,
  QUESTION_TYPES,
  ANSWER_STATUS,
  PROBABILITY_SUM_TOLERANCE,
  DecideError,
  DecideValidationError,
  DecideAuthorityError,
  createSubqAdapter,
  createNoKeyAdapter,
  heuristicScoreQuestion,
  DailyBudgetGuard,
  createDailyBudgetGuard,
  utcDateKey,
  defaultSpendDir,
  DEFAULT_DAILY_BUDGET,
  SPEND_UNIT,
  SUBQ_MODEL,
  SUBQ_ENDPOINT,
  SUBQ_API_VERSION,
  SUBQ_ADAPTER_ID,
  SUBQ_STATUS_REASONS,
  buildSubqRequestBody,
  parseSubqErrorBody,
  classifySubqHttpError,
  isRetryableStatus,
  SubqAdapterError,
  NO_KEY_BACKEND_ID,
  NO_KEY_DISCLAIMER,
  HEURISTIC_SMOOTHING,
} from './index.js';
import * as publicApi from './index.js';

// ---------------------------------------------------------------------------
// Test harness: temp dirs + fetch stubs + a global network kill-switch.
// No test may reach the network: every SubQ path gets an injected fetchImpl,
// and globalThis.fetch is replaced with a throwing sentinel for the file.
// ---------------------------------------------------------------------------

const dirs = [];
const networkAttempts = [];
let originalFetch;

beforeAll(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    networkAttempts.push(args);
    throw new Error('network is disabled in tests');
  };
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  networkAttempts.length = 0;
});

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function tempDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delm-decide-test-'));
  dirs.push(dir);
  return dir;
}

function jsonResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers,
    async text() {
      return text;
    },
    async json() {
      return JSON.parse(text);
    },
  };
}

// fetchImpl stub: script is an array of responses/Errors (shifted per call)
// or a function (callIndex, call) => response | Error.
function stubFetch(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = {
      url,
      init,
      headers: init?.headers ?? {},
      method: init?.method ?? null,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    const next = typeof script === 'function' ? await script(calls.length, call) : script.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

const STATE_TEXT = 'Bitcoin price dropped 12% in one hour; volume 3x average.';

const REGIME_QUESTION = {
  type: 'choice',
  instructions: 'Classify the dominant market regime.',
  criteria: {
    downtrend: 'price dropped; volume elevated',
    uptrend: 'price rose; volume high',
    chop: 'range-bound sideways',
  },
};

const VOLATILE_QUESTION = {
  type: 'noul',
  instructions: 'Is the market volatile?',
  criteria: { true: 'price dropped sharply', false: 'price rose quietly' },
};

const CONVICTION_SCORE_QUESTION = {
  type: 'score',
  instructions: 'Score the crash intensity.',
  criteria: ['calm', 'dropped', 'crashed'],
};

function probeResponseBody() {
  return {
    model: 'subq-snap-1.3',
    answers: {
      volatile: { type: 'noul', noul: 0.9997382760047913 },
      regime: {
        type: 'choice',
        choice: 'downtrend',
        probabilities: {
          downtrend: 0.9994497895240784,
          uptrend: 0.0002860642271116376,
          chop: 0.0002641025639604777,
        },
        confidence: 0.9991746842861176,
      },
      conviction: {
        type: 'score',
        score: 0.9997382760047913,
        legend: { 0: 'low', 1: 'medium', 2: 'high' },
        probabilities: { 0: 0.0002617, 1: 0, 2: 0.9997383 },
        confidence: 0.9997383,
      },
    },
    usage: { input_tokens: 141, output_tokens: 0 },
  };
}

// ---------------------------------------------------------------------------
// Question validation
// ---------------------------------------------------------------------------

describe('DECIDER — question validation', () => {
  it('accepts valid noul / choice / score questions and valid state shapes', () => {
    expect(QUESTION_TYPES).toEqual(['noul', 'choice', 'score']);
    expect(() =>
      validateQuestions({
        volatile: VOLATILE_QUESTION,
        regime: REGIME_QUESTION,
        conviction: CONVICTION_SCORE_QUESTION,
      }),
    ).not.toThrow();
    expect(() => validateState('text state')).not.toThrow();
    expect(() => validateState({ a: 1 })).not.toThrow();
    expect(() => validateState([1, 2, 3])).not.toThrow();
    // noul criteria is optional; descriptors may be null
    expect(() => validateQuestion('v', { type: 'noul', instructions: 'judge' })).not.toThrow();
    expect(() => validateQuestion('v', { type: 'noul', instructions: 'judge', criteria: { true: null, false: 'no' } })).not.toThrow();
  });

  it('rejects malformed questions with DecideValidationError', () => {
    expect(() => validateQuestion('q', null)).toThrow(DecideValidationError);
    expect(() => validateQuestion('', { type: 'noul', instructions: 'x' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'magic', instructions: 'x' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'noul' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'noul', instructions: '   ' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'noul', instructions: 'x', criteria: { yes: 'y' } })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'noul', instructions: 'x', criteria: 'nope' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'choice', instructions: 'x' })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'choice', instructions: 'x', criteria: { only: 'one' } })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'choice', instructions: 'x', criteria: { a: 1, b: 'two' } })).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'score', instructions: 'x', criteria: ['only'] })).toThrow(DecideValidationError);
    expect(() =>
      validateQuestion('q', { type: 'score', instructions: 'x', criteria: Array.from({ length: 11 }, (_, i) => `l${i}`) }),
    ).toThrow(DecideValidationError);
    expect(() => validateQuestion('q', { type: 'score', instructions: 'x', criteria: ['a', 2] })).toThrow(DecideValidationError);

    expect(() => validateQuestions(null)).toThrow(DecideValidationError);
    expect(() => validateQuestions({})).toThrow(DecideValidationError);
    const many = {};
    for (let i = 0; i < 257; i += 1) many[`q${i}`] = { type: 'noul', instructions: 'x' };
    expect(() => validateQuestions(many)).toThrow(DecideValidationError);

    expect(() => validateState(undefined)).toThrow(DecideValidationError);
    expect(() => validateState(null)).toThrow(DecideValidationError);
    expect(() => validateState(42)).toThrow(DecideValidationError);
    expect(() => validateState(true)).toThrow(DecideValidationError);
  });

  it('decide() validates before any adapter runs', async () => {
    let ran = 0;
    const adapter = async () => {
      ran += 1;
      return { answers: {} };
    };
    await expect(
      decide({ questions: { q: { type: 'wat', instructions: 'x' } }, state: 's', adapter }),
    ).rejects.toBeInstanceOf(DecideValidationError);
    await expect(
      decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: null, adapter }),
    ).rejects.toBeInstanceOf(DecideValidationError);
    await expect(decide({ questions: {}, state: 's', adapter })).rejects.toBeInstanceOf(DecideValidationError);
    await expect(decide(null)).rejects.toBeInstanceOf(DecideValidationError);
    await expect(
      decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: 's', backend: 'bogus' }),
    ).rejects.toBeInstanceOf(DecideValidationError);
    expect(ran).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// REQUIRED no-key degradation mode
// ---------------------------------------------------------------------------

describe('DECIDER — no-key degradation mode (fresh install boots without a key)', () => {
  it('defaults to the deterministic no-key heuristic when no SUBQ_API_KEY exists; zero network', async () => {
    const questions = {
      volatile: VOLATILE_QUESTION,
      regime: REGIME_QUESTION,
      conviction: CONVICTION_SCORE_QUESTION,
    };
    const result = await decide({ questions, state: STATE_TEXT, env: {}, now: () => 1700000000000 });

    expect(networkAttempts).toHaveLength(0);
    expect(result.backend).toBe(NO_KEY_BACKEND_ID);
    expect(result.heuristic).toBe(true);
    expect(result.model).toBeNull();
    expect(result.status).toBe('scored');
    expect(result.degraded).toBe(false);
    expect(result.degradation).toBeNull();
    expect(result.counts).toEqual({ total: 3, scored: 3, UNSCORED: 0, unavailable: 0 });

    // noul: P(yes) in (0,1) from lexical overlap (true hits 2, false hits 1)
    const vol = result.answers.volatile;
    expect(vol.type).toBe('noul');
    expect(vol.status).toBe('scored');
    expect(vol.probability).toBeGreaterThan(0.5);
    expect(vol.probability).toBeLessThan(1);
    expect(vol.probability).toBeCloseTo(2.5 / 4, 10);
    expect(vol.basis).toEqual({ method: 'lexical-overlap', trueHits: 2, falseHits: 1 });

    // choice: every option carries a probability, sums to 1, argmax = downtrend
    const regime = result.answers.regime;
    expect(regime.status).toBe('scored');
    expect(regime.choice).toBe('downtrend');
    expect(Object.keys(regime.probabilities).sort()).toEqual(['chop', 'downtrend', 'uptrend']);
    const sum = Object.values(regime.probabilities).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
    expect(regime.confidence).toBe(regime.probabilities.downtrend);
    expect(regime.probabilities.downtrend).toBeGreaterThan(regime.probabilities.uptrend);
    expect(regime.probabilities.uptrend).toBeGreaterThan(regime.probabilities.chop);

    // score: probability-weighted level value in [0, levels-1] with legend
    const conv = result.answers.conviction;
    expect(conv.status).toBe('scored');
    expect(conv.score).toBeGreaterThanOrEqual(0);
    expect(conv.score).toBeLessThanOrEqual(2);
    expect(conv.legend).toEqual({ 0: 'calm', 1: 'dropped', 2: 'crashed' });
    const psum = Object.values(conv.probabilities).reduce((a, b) => a + b, 0);
    expect(psum).toBeCloseTo(1, 10);
    expect(conv.confidence).toBe(Math.max(...Object.values(conv.probabilities)));

    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, requests: 0 });
  });

  it('is deterministic: same state + questions -> identical result', async () => {
    const questions = { volatile: VOLATILE_QUESTION, regime: REGIME_QUESTION };
    const a = await decide({ questions, state: STATE_TEXT, env: {}, now: () => 1700000000000 });
    const b = await decide({ questions, state: STATE_TEXT, env: {}, now: () => 1700000000000 });
    expect(a).toEqual(b);
  });

  it('returns honest UNSCORED (never a guess) when no lexical signal exists', async () => {
    const questions = {
      volatile: { type: 'noul', instructions: 'judge', criteria: { true: 'zebra quantum', false: 'nebula harmonic' } },
      regime: { type: 'choice', instructions: 'judge', criteria: { alpha: 'zebra quantum', beta: 'nebula harmonic' } },
      conviction: { type: 'score', instructions: 'judge', criteria: ['alpha', 'beta', 'gamma'] },
    };
    const result = await decide({ questions, state: STATE_TEXT, env: {} });

    expect(result.status).toBe('UNSCORED');
    expect(result.degraded).toBe(true);
    expect(result.degradation.state).toBe('UNSCORED');
    expect(result.degradation.reasons).toEqual({
      volatile: 'no_lexical_signal',
      regime: 'no_lexical_signal',
      conviction: 'no_lexical_signal',
    });
    expect(result.counts).toEqual({ total: 3, scored: 0, UNSCORED: 3, unavailable: 0 });

    expect(result.answers.volatile.status).toBe('UNSCORED');
    expect(result.answers.volatile.probability).toBeNull();
    expect(result.answers.volatile.reason).toBe('no_lexical_signal');
    expect(result.answers.regime.status).toBe('UNSCORED');
    expect(result.answers.regime.choice).toBeNull();
    expect(result.answers.regime.probabilities).toBeNull();
    expect(result.answers.conviction.status).toBe('UNSCORED');
    expect(result.answers.conviction.score).toBeNull();
    expect(result.answers.conviction.probabilities).toBeNull();
    expect(networkAttempts).toHaveLength(0);
  });

  it('handles non-string state (object/array) deterministically and misses honestly on empty state', async () => {
    const objResult = await decide({
      questions: { regime: REGIME_QUESTION },
      state: { price: 'dropped', volume: 'elevated' },
      env: {},
    });
    expect(objResult.answers.regime.status).toBe('scored');
    expect(objResult.answers.regime.choice).toBe('downtrend');

    const emptyResult = await decide({ questions: { regime: REGIME_QUESTION }, state: '   ', env: {} });
    expect(emptyResult.status).toBe('UNSCORED');
    expect(emptyResult.answers.regime.status).toBe('UNSCORED');
  });

  it('exposes the heuristic as a standalone offline adapter', async () => {
    const adapter = createNoKeyAdapter();
    expect(adapter.id).toBe(NO_KEY_BACKEND_ID);
    expect(adapter.heuristic).toBe(true);
    expect(adapter.network).toBe(false);
    expect(adapter.requiresKey).toBe(false);
    expect(adapter.disclaimer).toBe(NO_KEY_DISCLAIMER);
    expect(HEURISTIC_SMOOTHING).toBeGreaterThan(0);

    const resp = await adapter.evaluate({ questions: { volatile: VOLATILE_QUESTION }, state: STATE_TEXT });
    expect(resp.status).toBe('ok');
    expect(resp.answers.volatile.type).toBe('noul');
    expect(networkAttempts).toHaveLength(0);

    const direct = heuristicScoreQuestion(REGIME_QUESTION, STATE_TEXT);
    expect(direct.type).toBe('choice');
    expect(direct.choice).toBe('downtrend');
    expect(heuristicScoreQuestion({ type: 'nope' }, STATE_TEXT).status).toBe('UNSCORED');
  });
});

// ---------------------------------------------------------------------------
// SubQ Snap adapter — request/response contract (fetch stubbed, no network)
// ---------------------------------------------------------------------------

describe('DECIDER — SubQ Snap adapter request/response contract', () => {
  it('POSTs to the pinned endpoint with Bearer key from env, model pin, and question shapes', async () => {
    const spendDir = await tempDir();
    const { fetchImpl, calls } = stubFetch([jsonResponse(probeResponseBody(), 200)]);
    const questions = {
      volatile: VOLATILE_QUESTION,
      regime: REGIME_QUESTION,
      conviction: { type: 'score', instructions: 'Score the crash intensity.', criteria: ['low', 'medium', 'high'] },
    };

    const result = await decide({
      questions,
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      spendDir,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(SUBQ_ENDPOINT);
    expect(calls[0].url).toBe('https://api.subq.ai/v1/systemone');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].headers.authorization).toBe('Bearer test-key-abc123');
    expect(calls[0].headers['content-type']).toBe('application/json');
    expect(calls[0].body.model).toBe('subq-snap-1.3');
    expect(SUBQ_MODEL).toBe('subq-snap-1.3');
    expect(SUBQ_API_VERSION).toBe('v1');
    expect(calls[0].body.state).toBe(STATE_TEXT);
    expect(calls[0].body.questions).toEqual({
      volatile: {
        type: 'noul',
        instructions: 'Is the market volatile?',
        criteria: { true: 'price dropped sharply', false: 'price rose quietly' },
      },
      regime: {
        type: 'choice',
        instructions: 'Classify the dominant market regime.',
        criteria: {
          downtrend: 'price dropped; volume elevated',
          uptrend: 'price rose; volume high',
          chop: 'range-bound sideways',
        },
      },
      conviction: {
        type: 'score',
        instructions: 'Score the crash intensity.',
        criteria: ['low', 'medium', 'high'],
      },
    });

    expect(result.status).toBe('scored');
    expect(result.degraded).toBe(false);
    expect(result.backend).toBe(SUBQ_ADAPTER_ID);
    expect(result.backend).toBe('subq-snap');
    expect(result.model).toBe('subq-snap-1.3');
    expect(result.heuristic).toBe(false);
    expect(result.counts).toEqual({ total: 3, scored: 3, UNSCORED: 0, unavailable: 0 });
    expect(result.usage).toEqual({ inputTokens: 141, outputTokens: 0, requests: 1 });

    // normalized probability-bearing answers
    expect(result.answers.volatile).toEqual({
      type: 'noul',
      name: 'volatile',
      status: 'scored',
      probability: 0.9997382760047913,
    });
    expect(result.answers.regime).toEqual({
      type: 'choice',
      name: 'regime',
      status: 'scored',
      choice: 'downtrend',
      probabilities: {
        downtrend: 0.9994497895240784,
        uptrend: 0.0002860642271116376,
        chop: 0.0002641025639604777,
      },
      confidence: 0.9991746842861176,
    });
    expect(result.answers.conviction.type).toBe('score');
    expect(result.answers.conviction.status).toBe('scored');
    expect(result.answers.conviction.score).toBe(0.9997382760047913);
    expect(result.answers.conviction.legend).toEqual({ 0: 'low', 1: 'medium', 2: 'high' });
    expect(result.answers.conviction.probabilities).toEqual({ 0: 0.0002617, 1: 0, 2: 0.9997383 });
    expect(result.answers.conviction.confidence).toBe(0.9997383);
  });

  it('default backend selection: key present -> SubQ; no key -> no-key heuristic; explicit override wins', async () => {
    const spendDir = await tempDir();
    const q = { volatile: VOLATILE_QUESTION };

    const withKey = stubFetch([jsonResponse({ model: 'subq-snap-1.3', answers: { volatile: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 5, output_tokens: 0 } })]);
    const r1 = await decide({ questions: q, state: STATE_TEXT, env: { SUBQ_API_KEY: 'test-key-abc123' }, fetchImpl: withKey.fetchImpl, spendDir });
    expect(r1.backend).toBe('subq-snap');
    expect(withKey.calls).toHaveLength(1);

    const noKey = stubFetch([]);
    const r2 = await decide({ questions: q, state: STATE_TEXT, env: {}, fetchImpl: noKey.fetchImpl });
    expect(r2.backend).toBe('no-key-heuristic');
    expect(noKey.calls).toHaveLength(0);

    const overridden = stubFetch([]);
    const r3 = await decide({ questions: q, state: STATE_TEXT, env: { SUBQ_API_KEY: 'test-key-abc123' }, fetchImpl: overridden.fetchImpl, backend: 'no-key' });
    expect(r3.backend).toBe('no-key-heuristic');
    expect(overridden.calls).toHaveLength(0);

    const explicitHosted = stubFetch([]);
    const r4 = await decide({ questions: q, state: STATE_TEXT, env: {}, fetchImpl: explicitHosted.fetchImpl, backend: 'subq', spendDir });
    expect(r4.backend).toBe('subq-snap');
    expect(r4.status).toBe('unavailable');
    expect(r4.degradation.reason).toBe('missing_api_key');
    expect(explicitHosted.calls).toHaveLength(0);
    expect(networkAttempts).toHaveLength(0);
  });

  it('missing key on an explicitly hosted call is honestly unavailable (never a request, never a guess)', async () => {
    const spendDir = await tempDir();
    const { fetchImpl, calls } = stubFetch([]);
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: {},
      backend: 'subq',
      fetchImpl,
      spendDir,
    });
    expect(calls).toHaveLength(0);
    expect(result.status).toBe('unavailable');
    expect(result.degraded).toBe(true);
    expect(result.degradation.state).toBe('unavailable');
    expect(result.degradation.reason).toBe('missing_api_key');
    expect(result.counts).toEqual({ total: 1, scored: 0, UNSCORED: 0, unavailable: 1 });
    expect(result.answers.volatile.status).toBe('unavailable');
    expect(result.answers.volatile.probability).toBeNull();
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, requests: 0 });
  });

  it('maps SubQ HTTP error shapes/statuses to honest unavailable results', async () => {
    const cases = [
      [401, { detail: { error_type: 'authentication_error', message: 'Missing or invalid API key.' } }, 'authentication_error'],
      [402, { detail: { error_type: 'insufficient_credits', message: 'Not enough credits.' } }, 'insufficient_credits'],
      [403, { detail: { error_type: 'model_forbidden', message: 'Forbidden model.' } }, 'model_forbidden'],
      [413, { detail: { error_type: 'request_too_large', message: 'Too large.' } }, 'request_too_large'],
      [422, { detail: { error_type: 'validation_error', message: "questions/q: must have required property 'instructions'; ..." } }, 'validation_error'],
      [400, { detail: { error_type: 'bad_request', message: 'bad' } }, 'bad_request'],
    ];
    for (const [status, body, expectedReason] of cases) {
      const spendDir = await tempDir();
      const { fetchImpl, calls } = stubFetch([jsonResponse(body, status)]);
      const result = await decide({
        questions: { q: { type: 'noul', instructions: 'judge' } },
        state: STATE_TEXT,
        env: { SUBQ_API_KEY: 'test-key-abc123' },
        fetchImpl,
        spendDir,
      });
      expect(calls).toHaveLength(1);
      expect(result.status).toBe('unavailable');
      expect(result.degraded).toBe(true);
      expect(result.degradation.reason).toBe(expectedReason);
      expect(result.degradation.detail.status).toBe(status);
      expect(result.degradation.detail.message).toBe(body.detail.message);
      expect(result.answers.q.status).toBe('unavailable');
      expect(result.answers.q.probability).toBeNull();
    }
    expect(SUBQ_STATUS_REASONS[401]).toBe('authentication_error');
    expect(SUBQ_STATUS_REASONS[422]).toBe('validation_error');
  });

  it('retries 429 and 5xx with backoff; every attempt is charged to the budget guard', async () => {
    const spendDir = await tempDir();
    const guard = createDailyBudgetGuard({ dir: spendDir, dailyBudget: 10 });
    const { fetchImpl, calls } = stubFetch([
      jsonResponse({ detail: { error_type: 'rate_limit_error', message: 'slow down' } }, 429),
      jsonResponse(probeResponseBody(), 200),
    ]);
    const sleeps = [];
    const sleep = async (ms) => {
      sleeps.push(ms);
    };
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      budgetGuard: guard,
      maxRetries: 1,
      retryDelayMs: 5,
      sleep,
    });
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([5]);
    expect(result.status).toBe('scored');
    expect(result.answers.volatile.status).toBe('scored');
    expect(result.usage.requests).toBe(2);
    const snap = await guard.status();
    expect(snap.spent).toBe(2);
    expect(snap.held).toBe(0);
    expect(snap.available).toBe(8);
  });

  it('retries exhausted on overloaded 5xx -> unavailable with retryable=true', async () => {
    const spendDir = await tempDir();
    const { fetchImpl, calls } = stubFetch([
      jsonResponse('overloaded', 503),
      jsonResponse('overloaded', 503),
      jsonResponse('overloaded', 503),
    ]);
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      spendDir,
      maxRetries: 2,
      retryDelayMs: 0,
    });
    expect(calls).toHaveLength(3);
    expect(result.status).toBe('unavailable');
    expect(result.degradation.reason).toBe('overloaded');
    expect(result.degradation.retryable).toBe(true);
    expect(result.degradation.detail.status).toBe(503);
    expect(result.degradation.detail.requests).toBe(3);
    expect(result.answers.volatile.status).toBe('unavailable');
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(422)).toBe(false);
  });

  it('network failures retry then surface network_error; invalid JSON surfaces invalid_response', async () => {
    const spendDir = await tempDir();
    const net = stubFetch([new Error('socket hang up'), new Error('socket hang up')]);
    const r1 = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl: net.fetchImpl,
      spendDir,
      maxRetries: 1,
      retryDelayMs: 0,
    });
    expect(net.calls).toHaveLength(2);
    expect(r1.status).toBe('unavailable');
    expect(r1.degradation.reason).toBe('network_error');
    expect(r1.degradation.detail.message).toBe('socket hang up');
    expect(r1.degradation.retryable).toBe(true);

    const spendDir2 = await tempDir();
    const bad = stubFetch([jsonResponse('this is not json', 200)]);
    const r2 = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl: bad.fetchImpl,
      spendDir: spendDir2,
    });
    expect(bad.calls).toHaveLength(1);
    expect(r2.status).toBe('unavailable');
    expect(r2.degradation.reason).toBe('invalid_response');
  });

  it('parses the SubQ error body and request builder directly', () => {
    const parsed = parseSubqErrorBody(JSON.stringify({ detail: { error_type: 'authentication_error', message: 'Missing or invalid API key.' } }));
    expect(parsed).toEqual({ errorType: 'authentication_error', message: 'Missing or invalid API key.' });
    const classified = classifySubqHttpError(429, '{"detail":{"error_type":"rate_limit_error","message":"slow"}}');
    expect(classified.retryable).toBe(true);
    expect(classified.reason).toBe('rate_limited');
    expect(classified.detail).toEqual({ status: 429, errorType: 'rate_limit_error', message: 'slow' });
    const body = buildSubqRequestBody({ questions: { q: VOLATILE_QUESTION }, state: 's' });
    expect(body).toEqual({ model: 'subq-snap-1.3', state: 's', questions: { q: { type: 'noul', instructions: 'Is the market volatile?', criteria: { true: 'price dropped sharply', false: 'price rose quietly' } } } });
  });

  it('constructor rejects bad adapter options', () => {
    expect(() => createSubqAdapter({ model: '' })).toThrow(SubqAdapterError);
    expect(() => createSubqAdapter({ endpoint: '' })).toThrow(SubqAdapterError);
    expect(() => createSubqAdapter({ maxRetries: -1 })).toThrow(SubqAdapterError);
    expect(() => createSubqAdapter({ retryDelayMs: -1 })).toThrow(SubqAdapterError);
    expect(() => createSubqAdapter({ now: 'nope' })).toThrow(SubqAdapterError);
  });
});

// ---------------------------------------------------------------------------
// Daily budget guard at the adapter choke point (reuses SPEND-GUARD-V1)
// ---------------------------------------------------------------------------

describe('DECIDER — daily budget guard at the adapter choke point', () => {
  it('denies the second request on a 1-unit daily budget; the denied call never hits fetch', async () => {
    const spendDir = await tempDir();
    const guard = createDailyBudgetGuard({ dir: spendDir, dailyBudget: 1, now: () => Date.parse('2026-12-14T12:00:00Z') });
    const { fetchImpl, calls } = stubFetch([
      jsonResponse({ model: 'subq-snap-1.3', answers: { volatile: { type: 'noul', noul: 0.8 } }, usage: { input_tokens: 9, output_tokens: 0 } }),
      jsonResponse({ model: 'subq-snap-1.3', answers: { volatile: { type: 'noul', noul: 0.8 } }, usage: { input_tokens: 9, output_tokens: 0 } }),
    ]);
    const args = {
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      budgetGuard: guard,
    };

    const first = await decide({ ...args, now: () => Date.parse('2026-12-14T12:00:00Z') });
    expect(first.status).toBe('scored');
    expect(first.answers.volatile.probability).toBe(0.8);

    const second = await decide(args);
    expect(calls).toHaveLength(1);
    expect(second.status).toBe('unavailable');
    expect(second.degraded).toBe(true);
    expect(second.degradation.reason).toBe('budget_exhausted');
    expect(second.degradation.detail.dailyBudget).toBe(1);
    expect(second.degradation.detail.dateKey).toBe('2026-12-14');
    expect(second.degradation.detail.spent).toBe(1);
    expect(second.degradation.detail.deniedReason).toBe('budget_exhausted');
    expect(second.answers.volatile.status).toBe('unavailable');
    expect(second.answers.volatile.probability).toBeNull();
    expect(second.usage.requests).toBe(0);

    const snap = await guard.status();
    expect(snap.dateKey).toBe('2026-12-14');
    expect(snap.dailyBudget).toBe(1);
    expect(snap.spent).toBe(1);
    expect(snap.held).toBe(0);
    expect(snap.available).toBe(0);
    expect(snap.unit).toBe(SPEND_UNIT);

    // per-day ledger directory on disk (SPEND-GUARD-V1 file, 0600)
    const dayDir = path.join(spendDir, '2026-12-14');
    const entries = await readdir(dayDir);
    expect(entries).toContain('ledger.json');
    const st = await stat(path.join(dayDir, 'ledger.json'));
    expect(st.mode & 0o777).toBe(0o600);
  });

  it('rolls the daily budget over at the UTC day boundary', async () => {
    const spendDir = await tempDir();
    let clockMs = Date.parse('2026-12-14T23:59:30Z');
    const now = () => clockMs;
    const guard = createDailyBudgetGuard({ dir: spendDir, dailyBudget: 1, now });
    const responseBody = {
      model: 'subq-snap-1.3',
      answers: { volatile: { type: 'noul', noul: 0.7 } },
      usage: { input_tokens: 4, output_tokens: 0 },
    };
    const { fetchImpl, calls } = stubFetch([jsonResponse(responseBody), jsonResponse(responseBody)]);
    const args = {
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      budgetGuard: guard,
      now,
    };

    const day1a = await decide(args);
    expect(day1a.status).toBe('scored');
    const day1b = await decide(args);
    expect(day1b.status).toBe('unavailable');
    expect(day1b.degradation.reason).toBe('budget_exhausted');
    expect(calls).toHaveLength(1);

    clockMs = Date.parse('2026-12-15T00:00:01Z');
    const day2 = await decide(args);
    expect(day2.status).toBe('scored');
    expect(day2.answers.volatile.probability).toBe(0.7);
    expect(calls).toHaveLength(2);

    const dirs = (await readdir(spendDir)).sort();
    expect(dirs).toEqual(['2026-12-14', '2026-12-15']);
    const snap2 = await guard.status(clockMs);
    expect(snap2.dateKey).toBe('2026-12-15');
    expect(snap2.spent).toBe(1);
  });

  it('a retry attempt is charged too: budget 1 with a 429 leaves no budget for the retry', async () => {
    const spendDir = await tempDir();
    const guard = createDailyBudgetGuard({ dir: spendDir, dailyBudget: 1 });
    const { fetchImpl, calls } = stubFetch([
      jsonResponse({ detail: { error_type: 'rate_limit_error', message: 'slow down' } }, 429),
      jsonResponse(probeResponseBody(), 200),
    ]);
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      budgetGuard: guard,
      maxRetries: 1,
      retryDelayMs: 0,
    });
    expect(calls).toHaveLength(1);
    expect(result.status).toBe('unavailable');
    expect(result.degradation.reason).toBe('budget_exhausted');
    const snap = await guard.status();
    expect(snap.spent).toBe(1);
  });

  it('fails closed when the ledger storage is unusable (guard unreservable -> check never runs)', async () => {
    const dir = await tempDir();
    const blockedPath = path.join(dir, 'blocked-as-file');
    await writeFile(blockedPath, 'not a directory');
    const guard = createDailyBudgetGuard({ dir: blockedPath, dailyBudget: 5 });
    let ran = false;
    const out = await guard.tryRun(async () => {
      ran = true;
      return { amount: 1 };
    });
    expect(ran).toBe(false);
    expect(out.allowed).toBe(false);
    expect(out.reason).toBe('unreservable');

    const { fetchImpl, calls } = stubFetch([]);
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION },
      state: STATE_TEXT,
      env: { SUBQ_API_KEY: 'test-key-abc123' },
      fetchImpl,
      budgetGuard: guard,
    });
    expect(calls).toHaveLength(0);
    expect(result.status).toBe('unavailable');
    expect(result.degradation.reason).toBe('budget_guard_unavailable');
    expect(result.degradation.detail.deniedReason).toBe('unreservable');
  });

  it('DailyBudgetGuard config validation, utcDateKey, defaults', async () => {
    expect(() => new DailyBudgetGuard({})).toThrow();
    expect(() => new DailyBudgetGuard({ dir: '/tmp/x', dailyBudget: 0 })).toThrow();
    expect(() => new DailyBudgetGuard({ dir: '/tmp/x', dailyBudget: Infinity })).toThrow();
    expect(() => new DailyBudgetGuard({ dir: '/tmp/x', now: 'yesterday' })).toThrow();
    expect(DEFAULT_DAILY_BUDGET).toBeGreaterThan(0);
    expect(utcDateKey(0)).toBe('1970-01-01');
    expect(utcDateKey(new Date('2026-12-14T23:59:59Z'))).toBe('2026-12-14');
    expect(utcDateKey(Date.parse('2026-12-15T00:00:00Z'))).toBe('2026-12-15');
    expect(() => utcDateKey('2026-12-14')).toThrow();
    expect(defaultSpendDir({ DELM_SPEND_DIR: '/custom/spend' })).toBe('/custom/spend');
    expect(defaultSpendDir({})).toContain('.delm');
    expect(typeof defaultSpendDir).toBe('function');

    const dir = await tempDir();
    const guard = createDailyBudgetGuard({ dir, dailyBudget: 3 });
    const out = await guard.run(async () => ({ amount: 2 }));
    expect(out.ok).toBe(true);
    expect(out.actual).toBe(2);
    const snap = await guard.status();
    expect(snap.spent).toBe(2);
    expect(snap.available).toBe(1);
    // estimate 2 cannot be reserved (spent 2 + 2 > budget 3) -> fails closed
    await expect(guard.run(async () => ({ amount: 2 }), { estimate: 2 })).rejects.toThrow();
    expect((await guard.status()).spent).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Normalization: malformed adapter output becomes explicit UNSCORED, never a guess
// ---------------------------------------------------------------------------

describe('DECIDER — normalization and never-a-silent-guess guarantees', () => {
  it('normalizeAnswer accepts SubQ-native scored shapes and explicit status markers', () => {
    expect(normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', noul: 0.25 })).toEqual({
      type: 'noul',
      name: 'v',
      status: 'scored',
      probability: 0.25,
    });
    const choice = normalizeAnswer('r', REGIME_QUESTION, {
      type: 'choice',
      choice: 'chop',
      probabilities: { downtrend: 0.2, uptrend: 0.3, chop: 0.5 },
      confidence: 0.5,
    });
    expect(choice.status).toBe('scored');
    expect(choice.choice).toBe('chop');
    expect(choice.probabilities).toEqual({ downtrend: 0.2, uptrend: 0.3, chop: 0.5 });
    expect(choice.confidence).toBe(0.5);

    const score = normalizeAnswer('c', CONVICTION_SCORE_QUESTION, {
      type: 'score',
      score: 1.25,
      probabilities: { 0: 0.1, 1: 0.55, 2: 0.35 },
      confidence: 0.55,
    });
    // legend derived from the question's criteria when the adapter omits it
    expect(score).toEqual({
      type: 'score',
      name: 'c',
      status: 'scored',
      score: 1.25,
      legend: { 0: 'calm', 1: 'dropped', 2: 'crashed' },
      probabilities: { 0: 0.1, 1: 0.55, 2: 0.35 },
      confidence: 0.55,
    });

    const u = normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', status: 'UNSCORED', reason: 'no signal' });
    expect(u.status).toBe('UNSCORED');
    expect(u.probability).toBeNull();
    expect(u.reason).toBe('no signal');
    const na = normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', status: 'unavailable', reason: 'down' });
    expect(na.status).toBe('unavailable');
    expect(na.reason).toBe('down');
  });

  it('normalizeAnswer throws DecideValidationError on malformed probability-bearing answers', () => {
    // noul
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', noul: NaN })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', noul: -0.1 })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', noul: 1.01 })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, { type: 'noul', noul: '0.5' })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, null)).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('v', VOLATILE_QUESTION, { type: 'choice', choice: 'x' })).toThrow(DecideValidationError);
    // choice
    const goodChoice = { type: 'choice', choice: 'chop', probabilities: { downtrend: 0.2, uptrend: 0.3, chop: 0.5 } };
    expect(() => normalizeAnswer('r', REGIME_QUESTION, { ...goodChoice, choice: 'sideways' })).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('r', REGIME_QUESTION, { ...goodChoice, probabilities: { downtrend: 0.5, uptrend: 0.5 } }),
    ).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('r', REGIME_QUESTION, { ...goodChoice, probabilities: { downtrend: 0.5, uptrend: 0.5, chop: 0.5 } }),
    ).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('r', REGIME_QUESTION, {
        ...goodChoice,
        probabilities: { downtrend: 0.2, uptrend: 0.2, chop: 0.2 },
      }),
    ).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('r', REGIME_QUESTION, { ...goodChoice, confidence: 1.5 })).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('r', REGIME_QUESTION, {
        ...goodChoice,
        probabilities: { downtrend: 0.2, uptrend: 0.3, chop: 0.5, extra: 0.0 },
      }),
    ).toThrow(DecideValidationError);
    // score
    const goodScore = { type: 'score', score: 1, probabilities: { 0: 0.2, 1: 0.5, 2: 0.3 } };
    expect(() => normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, score: -0.5 })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, score: 2.5 })).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, probabilities: { 0: 0.5, 1: 0.5 } })).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, legend: { 0: 'a', 1: 'b' } }),
    ).toThrow(DecideValidationError);
    expect(() =>
      normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, legend: { 0: 'a', 1: 'b', 2: 3 } }),
    ).toThrow(DecideValidationError);
    expect(() => normalizeAnswer('c', CONVICTION_SCORE_QUESTION, { ...goodScore, legend: { 0: 'low', 1: 'mid', 2: 'high' } })).not.toThrow();
  });

  it('missing answers and malformed probabilities degrade per-answer to UNSCORED, loudly', async () => {
    const questions = {
      good: { type: 'noul', instructions: 'judge' },
      missing: { type: 'noul', instructions: 'judge' },
      badrange: { type: 'noul', instructions: 'judge' },
      badchoice: { type: 'choice', instructions: 'judge', criteria: { a: null, b: null } },
      badscore: { type: 'score', instructions: 'judge', criteria: ['low', 'high'] },
    };
    const adapter = async () => ({
      answers: {
        good: { type: 'noul', noul: 0.4 },
        badrange: { type: 'noul', noul: 1.7 },
        badchoice: { type: 'choice', choice: 'z', probabilities: { a: 0.5, b: 0.5 } },
        badscore: { type: 'score', score: 5, probabilities: { 0: 0.5, 1: 0.5 } },
      },
    });
    const result = await decide({ questions, state: 'x', adapter });
    expect(result.status).toBe('UNSCORED');
    expect(result.degraded).toBe(true);
    expect(result.degradation.state).toBe('UNSCORED');
    expect(result.counts).toEqual({ total: 5, scored: 1, UNSCORED: 4, unavailable: 0 });
    expect(result.degradation.reasons).toEqual({
      missing: 'missing_answer',
      badrange: 'invalid_answer',
      badchoice: 'invalid_answer',
      badscore: 'invalid_answer',
    });

    expect(result.answers.good.status).toBe('scored');
    expect(result.answers.good.probability).toBe(0.4);

    for (const name of ['missing', 'badrange', 'badchoice', 'badscore']) {
      expect(result.answers[name].status).toBe('UNSCORED');
    }
    expect(result.answers.missing.probability).toBeNull();
    expect(result.answers.badrange.probability).toBeNull();
    expect(result.answers.badchoice.choice).toBeNull();
    expect(result.answers.badchoice.probabilities).toBeNull();
    expect(result.answers.badscore.score).toBeNull();
    expect(result.answers.badscore.probabilities).toBeNull();
  });

  it('an adapter response without an answers object is unavailable, not scored or guessed', async () => {
    const adapter1 = async () => ({ status: 'ok' });
    const r1 = await decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: 's', adapter: adapter1 });
    expect(r1.status).toBe('unavailable');
    expect(r1.degradation.reason).toBe('invalid_adapter_response');
    expect(r1.answers.q.status).toBe('unavailable');

    const adapter2 = async () => ({
      answers: {
        q: { type: 'noul', status: 'unavailable', reason: 'partial_failure' },
      },
    });
    const r2 = await decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: 's', adapter: adapter2 });
    expect(r2.status).toBe('unavailable');
    expect(r2.degradation.reasons.q).toBe('partial_failure');
    expect(r2.answers.q.status).toBe('unavailable');
  });
});

// ---------------------------------------------------------------------------
// Pluggable adapter seam + tri-state + sort-never-trade bright lines
// ---------------------------------------------------------------------------

describe('DECIDER — pluggable adapters, tri-state degradation, bright lines', () => {
  it('a function adapter is a drop-in backend; a named object adapter keeps its id/model/usage', async () => {
    const fnAdapter = async ({ questions, state }) => {
      expect(Object.keys(questions)).toEqual(['flag']);
      expect(state).toBe('state text');
      return { answers: { flag: { type: 'noul', noul: 0.25 } } };
    };
    const r1 = await decide({
      questions: { flag: { type: 'noul', instructions: 'judge' } },
      state: 'state text',
      adapter: fnAdapter,
    });
    expect(r1.status).toBe('scored');
    expect(r1.backend).toBe('fnAdapter');
    expect(r1.heuristic).toBe(false);
    expect(r1.answers.flag.probability).toBe(0.25);

    const localWeights = {
      id: 'local-weights',
      model: 'weights-v0',
      async evaluate({ questions }) {
        expect(questions.regime.type).toBe('choice');
        return {
          answers: {
            regime: { type: 'choice', choice: 'a', probabilities: { a: 0.7, b: 0.3 }, confidence: 0.7 },
          },
          usage: { inputTokens: 0, outputTokens: 0, requests: 0 },
        };
      },
    };
    const r2 = await decide({
      questions: { regime: { type: 'choice', instructions: 'judge', criteria: { a: 'first', b: 'second' } } },
      state: 'state text',
      adapter: localWeights,
    });
    expect(r2.status).toBe('scored');
    expect(r2.backend).toBe('local-weights');
    expect(r2.model).toBe('weights-v0');
    expect(r2.answers.regime.choice).toBe('a');
    expect(r2.usage).toEqual({ inputTokens: 0, outputTokens: 0, requests: 0 });
  });

  it('adapter throw or unavailable response maps to check-unavailable (tri-state, never a guess)', async () => {
    const throwing = async () => {
      throw new Error('model crashed');
    };
    const r1 = await decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: 's', adapter: throwing });
    expect(r1.status).toBe('unavailable');
    expect(r1.degraded).toBe(true);
    expect(r1.degradation.state).toBe('unavailable');
    expect(r1.degradation.reason).toBe('adapter_error');
    expect(r1.degradation.detail.message).toBe('model crashed');
    expect(r1.answers.q.status).toBe('unavailable');
    expect(r1.answers.q.probability).toBeNull();

    const unavailableAdapter = async () => ({
      status: 'unavailable',
      reason: 'backend_down',
      detail: { http: 503 },
      retryable: true,
    });
    const r2 = await decide({ questions: { q: { type: 'noul', instructions: 'x' } }, state: 's', adapter: unavailableAdapter });
    expect(r2.status).toBe('unavailable');
    expect(r2.degradation.reason).toBe('backend_down');
    expect(r2.degradation.detail).toEqual({ http: 503 });
    expect(r2.degradation.retryable).toBe(true);
  });

  it('tri-state constants are distinct and every result carries exactly one of them', async () => {
    expect(ANSWER_STATUS).toEqual({ SCORED: 'scored', UNSCORED: 'UNSCORED', UNAVAILABLE: 'unavailable' });
    expect(new Set(Object.values(ANSWER_STATUS)).size).toBe(3);

    const scored = await decide({ questions: { v: VOLATILE_QUESTION }, state: STATE_TEXT, env: {} });
    const unscored = await decide({ questions: { v: { type: 'noul', instructions: 'x', criteria: { true: 'zebra', false: 'nebula' } } }, state: STATE_TEXT, env: {} });
    const unavailable = await decide({ questions: { v: VOLATILE_QUESTION }, state: STATE_TEXT, env: {}, backend: 'subq' });

    expect(scored.status).toBe(ANSWER_STATUS.SCORED);
    expect(scored.degraded).toBe(false);
    expect(scored.degradation).toBeNull();

    expect(unscored.status).toBe(ANSWER_STATUS.UNSCORED);
    expect(unscored.degraded).toBe(true);
    expect(unscored.degradation.state).toBe(ANSWER_STATUS.UNSCORED);

    expect(unavailable.status).toBe(ANSWER_STATUS.UNAVAILABLE);
    expect(unavailable.degraded).toBe(true);
    expect(unavailable.degradation.state).toBe(ANSWER_STATUS.UNAVAILABLE);
  });

  it('sort-never-trade bright lines: frozen constants, result markers, authority guards', async () => {
    expect(Object.isFrozen(BRIGHT_LINES)).toBe(true);
    expect(BRIGHT_LINES.sortNeverTrade).toBe(true);
    expect(BRIGHT_LINES.authority).toBe('sort-only');
    expect(BRIGHT_LINES.tradeAuthority).toBe(false);
    expect(BRIGHT_LINES.statement).toMatch(/never/i);

    const result = await decide({ questions: { volatile: VOLATILE_QUESTION }, state: STATE_TEXT, env: {} });
    expect(result.authority).toBe('sort-only');
    expect(result.tradeAuthority).toBe(false);
    expect(result.brightLines).toBe(BRIGHT_LINES);
    expect(assertSortOnly(result)).toBe(result);

    expect(() => assertSortOnly({ ...result, tradeAuthority: true })).toThrow(DecideAuthorityError);
    expect(() => assertSortOnly({ ...result, authority: 'trade' })).toThrow(DecideAuthorityError);
    expect(() => assertSortOnly(null)).toThrow(DecideAuthorityError);

    const tradeAdapter = async () => ({ answers: {} });
    const q = { q: { type: 'noul', instructions: 'x' } };
    await expect(
      decide({
        questions: q,
        state: 's',
        adapter: { id: 'x', tradeAuthority: true, evaluate: tradeAdapter },
      }),
    ).rejects.toThrow(DecideAuthorityError);
    await expect(
      decide({
        questions: q,
        state: 's',
        adapter: { id: 'x', authority: 'trade', evaluate: tradeAdapter },
      }),
    ).rejects.toThrow(DecideAuthorityError);
    await expect(
      decide({ questions: q, state: 's', adapter: tradeAdapter, tradeAuthority: true }),
    ).rejects.toThrow(DecideAuthorityError);
    await expect(
      decide({ questions: q, state: 's', adapter: tradeAdapter, authority: 'trade' }),
    ).rejects.toThrow(DecideAuthorityError);
  });

  it('rankChoices returns sorted sort keys only (never an action)', async () => {
    const result = await decide({ questions: { regime: REGIME_QUESTION }, state: STATE_TEXT, env: {} });
    const ranked = rankChoices(result.answers.regime);
    expect(ranked.map((r) => r.option)).toEqual(['downtrend', 'uptrend', 'chop']);
    for (const row of ranked) {
      expect(Object.keys(row).sort()).toEqual(['option', 'probability']);
    }
    expect(ranked[0].probability).toBe(result.answers.regime.probabilities.downtrend);

    // tie-break is deterministic lexicographic
    const tie = rankChoices({
      type: 'choice',
      status: 'scored',
      probabilities: { z: 0.5, a: 0.5 },
    });
    expect(tie.map((r) => r.option)).toEqual(['a', 'z']);

    expect(() => rankChoices(result.answers.volatile)).toThrow(DecideError);
    expect(() => rankChoices({ type: 'choice', status: 'UNSCORED' })).toThrow(DecideError);
  });

  it('result envelope is complete and deterministic with an injected clock', async () => {
    const fixedNow = 1700000000000;
    const result = await decide({
      questions: { volatile: VOLATILE_QUESTION, regime: REGIME_QUESTION },
      state: STATE_TEXT,
      env: {},
      now: () => fixedNow,
    });
    expect(result.ts).toBe(new Date(fixedNow).toISOString());
    expect(result.questions).toEqual(['volatile', 'regime']);
    expect(Object.keys(result.answers)).toEqual(['volatile', 'regime']);
    expect(result.counts.total).toBe(2);
    expect(result.degradation).toBeNull();
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, requests: 0 });
  });

  it('exports the full public API surface', () => {
    for (const name of [
      'decide',
      'validateQuestion',
      'validateQuestions',
      'validateState',
      'normalizeAnswer',
      'rankChoices',
      'assertSortOnly',
      'BRIGHT_LINES',
      'QUESTION_TYPES',
      'ANSWER_STATUS',
      'DecideError',
      'DecideValidationError',
      'DecideAuthorityError',
      'createSubqAdapter',
      'createNoKeyAdapter',
      'DailyBudgetGuard',
      'createDailyBudgetGuard',
      'utcDateKey',
    ]) {
      expect(publicApi[name]).toBeDefined();
    }
    expect(typeof decide).toBe('function');
    expect(typeof publicApi.DailyBudgetGuard).toBe('function');
    expect(publicApi.SUBQ_MODEL).toBe('subq-snap-1.3');
    expect(PROBABILITY_SUM_TOLERANCE).toBe(0.05);
  });
});
