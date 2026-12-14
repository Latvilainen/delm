// DECIDER-IFACE-GUARDED — the pluggable decide() backend interface.
//
// Typed questions (noul / choice / score) in, probability-bearing answers
// out, with explicit TRI-STATE degradation — never a silent guess:
//
//   scored        — a probability-bearing answer was produced for every
//                   requested question;
//   UNSCORED      — the check ran but honestly cannot score (no signal,
//                   adapter omitted the answer, or the answer was invalid);
//                   no probability is fabricated;
//   unavailable   — the check itself could not run (missing key in an
//                   explicitly hosted call, daily budget denied, transport
//                   or HTTP failure, adapter crash).
//
// The check is degraded loudly: every non-scored result carries
// `degraded: true` and a `degradation` object with the reason(s).
//
// Backend seam (BYO adapter — local weights / tape-label-trained model are
// drop-in by construction, NOT v1):
//   adapter = {
//     id: string,
//     model?: string | null,
//     async evaluate({ questions, state }) -> {
//       status?: 'ok' | 'unavailable',
//       answers?: { [name]: rawAnswer },   // SubQ-native answer shapes
//       usage?: { inputTokens?, outputTokens?, requests? },
//       model?: string, reason?: string, detail?: any,
//     }
//   }
//
// One default adapter: SubQ Snap (./subq-adapter.js, BYO key + daily budget
// guard at the adapter choke point). Without a key the default path degrades
// to the deterministic offline heuristic / honest UNSCORED adapter
// (./no-key.js) so a fresh install boots.
//
// Bright line: decide() returns SORT keys only — sort, never trade. It never
// authorizes, signs, or executes a trade.

import {
  createSubqAdapter,
  resolveSubqApiKey,
  SUBQ_MODEL,
  SUBQ_ENDPOINT,
  SUBQ_API_VERSION,
  SUBQ_ADAPTER_ID,
  SUBQ_DEFAULT_TIMEOUT_MS,
  SUBQ_DEFAULT_MAX_RETRIES,
  SUBQ_DEFAULT_RETRY_DELAY_MS,
  SUBQ_STATUS_REASONS,
  buildSubqRequestBody,
  parseSubqErrorBody,
  classifySubqHttpError,
  isRetryableStatus,
  SubqAdapterError,
} from './subq-adapter.js';
import {
  createNoKeyAdapter,
  heuristicScoreQuestion,
  tokenizeText,
  NO_KEY_BACKEND_ID,
  NO_KEY_DISCLAIMER,
  HEURISTIC_SMOOTHING,
} from './no-key.js';
import {
  DailyBudgetGuard,
  createDailyBudgetGuard,
  defaultSpendDir,
  utcDateKey,
  DEFAULT_DAILY_BUDGET,
  DEFAULT_TAG,
  SPEND_UNIT,
} from './budget-guard.js';

export const QUESTION_TYPES = Object.freeze(['noul', 'choice', 'score']);

export const ANSWER_STATUS = Object.freeze({
  SCORED: 'scored',
  UNSCORED: 'UNSCORED',
  UNAVAILABLE: 'unavailable',
});

export const PROBABILITY_SUM_TOLERANCE = 0.05;

// Sort-never-trade bright lines. Frozen; carried on every decide() result.
export const BRIGHT_LINES = Object.freeze({
  sortNeverTrade: true,
  authority: 'sort-only',
  tradeAuthority: false,
  statement:
    'decide() returns probability-bearing sort keys only. It never authorizes, signs, or executes a trade; ' +
    'trade execution requires a separate policy-enforced authority outside this package.',
});

export class DecideError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DecideError';
    for (const [k, v] of Object.entries(details)) {
      if (k !== 'name' && k !== 'message') this[k] = v;
    }
  }
}

export class DecideValidationError extends DecideError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'DecideValidationError';
  }
}

export class DecideAuthorityError extends DecideError {
  constructor(message, details = {}) {
    super(message, details);
    this.name = 'DecideAuthorityError';
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function validateQuestion(name, question) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new DecideValidationError('question name must be a non-empty string');
  }
  if (!isPlainObject(question)) {
    throw new DecideValidationError(`question "${name}" must be an object`);
  }
  const { type, instructions, criteria } = question;
  if (typeof type !== 'string' || !QUESTION_TYPES.includes(type)) {
    throw new DecideValidationError(
      `question "${name}": unknown type ${JSON.stringify(type)} (allowed: ${QUESTION_TYPES.join(', ')})`,
    );
  }
  if (typeof instructions !== 'string' || instructions.trim().length === 0) {
    throw new DecideValidationError(`question "${name}": instructions must be a non-empty string`);
  }

  if (type === 'noul') {
    if (criteria !== undefined && criteria !== null) {
      if (!isPlainObject(criteria)) {
        throw new DecideValidationError(`question "${name}": noul criteria must be an object`);
      }
      for (const key of Object.keys(criteria)) {
        if (key !== 'true' && key !== 'false') {
          throw new DecideValidationError(`question "${name}": noul criteria keys must be "true" and/or "false"`);
        }
        const desc = criteria[key];
        if (desc !== null && desc !== undefined && typeof desc !== 'string') {
          throw new DecideValidationError(`question "${name}": noul criteria.${key} must be a string or null`);
        }
      }
    }
  } else if (type === 'choice') {
    if (!isPlainObject(criteria)) {
      throw new DecideValidationError(`question "${name}": choice criteria must be an object of named options`);
    }
    const options = Object.keys(criteria);
    if (options.length < 2) {
      throw new DecideValidationError(`question "${name}": choice criteria needs at least 2 named options`);
    }
    if (options.length > 2500) {
      throw new DecideValidationError(`question "${name}": choice criteria exceeds 2500 options`);
    }
    for (const option of options) {
      const desc = criteria[option];
      if (desc !== null && desc !== undefined && typeof desc !== 'string') {
        throw new DecideValidationError(`question "${name}": choice option "${option}" description must be a string or null`);
      }
    }
  } else if (type === 'score') {
    if (!Array.isArray(criteria) || criteria.length < 2 || criteria.length > 10) {
      throw new DecideValidationError(`question "${name}": score criteria must be an array of 2-10 ordered level labels`);
    }
    for (const label of criteria) {
      if (typeof label !== 'string' || label.length === 0) {
        throw new DecideValidationError(`question "${name}": score level labels must be non-empty strings`);
      }
    }
  }
  return question;
}

export function validateQuestions(questions) {
  if (!isPlainObject(questions)) {
    throw new DecideValidationError('questions must be an object map of name -> question');
  }
  const names = Object.keys(questions);
  if (names.length === 0) {
    throw new DecideValidationError('at least one question is required');
  }
  if (names.length > 256) {
    throw new DecideValidationError('at most 256 questions per request');
  }
  for (const name of names) validateQuestion(name, questions[name]);
  return questions;
}

export function validateState(state) {
  if (state === undefined || state === null) {
    throw new DecideValidationError('state is required (string, object, or array)');
  }
  if (typeof state === 'string' || Array.isArray(state) || isPlainObject(state)) return state;
  throw new DecideValidationError('state must be a string, array, or plain object');
}

function assertProbability(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new DecideValidationError(`${label} must be a finite number in [0, 1]`);
  }
  return value;
}

function assertOptionalConfidence(value, label) {
  if (value === undefined || value === null) return null;
  return assertProbability(value, label);
}

function sanitizeBasis(raw) {
  if (!isPlainObject(raw)) return undefined;
  try {
    return JSON.parse(JSON.stringify(raw));
  } catch {
    return undefined;
  }
}

function unscoredAnswer(name, type, reason, detail, basis) {
  const out = {
    type,
    name,
    status: ANSWER_STATUS.UNSCORED,
    reason: typeof reason === 'string' && reason.length > 0 ? reason : 'unscored',
  };
  if (detail !== undefined) out.detail = detail;
  const cleanBasis = sanitizeBasis(basis);
  if (cleanBasis !== undefined) out.basis = cleanBasis;
  // Never fabricate a probability: the score-bearing fields are explicitly null.
  if (type === 'noul') {
    out.probability = null;
  } else if (type === 'choice') {
    out.choice = null;
    out.probabilities = null;
    out.confidence = null;
  } else if (type === 'score') {
    out.score = null;
    out.legend = null;
    out.probabilities = null;
    out.confidence = null;
  }
  return out;
}

function unavailableAnswer(name, type, reason, detail) {
  const out = {
    type,
    name,
    status: ANSWER_STATUS.UNAVAILABLE,
    reason: typeof reason === 'string' && reason.length > 0 ? reason : 'unavailable',
  };
  if (detail !== undefined) out.detail = detail;
  if (type === 'noul') {
    out.probability = null;
  } else if (type === 'choice') {
    out.choice = null;
    out.probabilities = null;
    out.confidence = null;
  } else if (type === 'score') {
    out.score = null;
    out.legend = null;
    out.probabilities = null;
    out.confidence = null;
  }
  return out;
}

// Normalize ONE raw answer (SubQ-native shape or explicit status marker) into
// the canonical probability-bearing answer. Throws DecideValidationError on
// anything malformed — callers never silently guess.
export function normalizeAnswer(name, question, raw) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new DecideValidationError('answer name must be a non-empty string');
  }
  if (!isPlainObject(question)) {
    throw new DecideValidationError(`question "${name}" must be an object`);
  }
  const type = question.type;
  if (!QUESTION_TYPES.includes(type)) {
    throw new DecideValidationError(`question "${name}": unknown type ${JSON.stringify(type)}`);
  }
  if (!isPlainObject(raw)) {
    throw new DecideValidationError(`answer "${name}" must be an object`);
  }
  if (raw.status === ANSWER_STATUS.UNSCORED) {
    return unscoredAnswer(
      name,
      type,
      typeof raw.reason === 'string' ? raw.reason : 'adapter_reported_unscored',
      raw.detail,
      raw.basis,
    );
  }
  if (raw.status === ANSWER_STATUS.UNAVAILABLE) {
    return unavailableAnswer(name, type, typeof raw.reason === 'string' ? raw.reason : 'unavailable', raw.detail);
  }
  if (raw.type !== undefined && raw.type !== type) {
    throw new DecideValidationError(`answer "${name}": type ${JSON.stringify(raw.type)} does not match question type ${JSON.stringify(type)}`);
  }
  const basis = sanitizeBasis(raw.basis);

  if (type === 'noul') {
    const probability = assertProbability(raw.noul, `answer "${name}": noul`);
    const out = { type: 'noul', name, status: ANSWER_STATUS.SCORED, probability };
    if (basis !== undefined) out.basis = basis;
    return out;
  }

  if (type === 'choice') {
    const criteria = question.criteria;
    if (!isPlainObject(criteria)) {
      throw new DecideValidationError(`question "${name}": choice criteria missing`);
    }
    const options = Object.keys(criteria);
    if (typeof raw.choice !== 'string' || !hasOwn(criteria, raw.choice)) {
      throw new DecideValidationError(`answer "${name}": choice ${JSON.stringify(raw.choice)} is not one of the criteria options`);
    }
    if (!isPlainObject(raw.probabilities)) {
      throw new DecideValidationError(`answer "${name}": probabilities must be an object`);
    }
    const keys = Object.keys(raw.probabilities);
    if (keys.length !== options.length || options.some((option) => !hasOwn(raw.probabilities, option))) {
      throw new DecideValidationError(`answer "${name}": probabilities must carry every criteria option and nothing else`);
    }
    const probabilities = {};
    let sum = 0;
    for (const option of options) {
      const p = assertProbability(raw.probabilities[option], `answer "${name}": probabilities[${option}]`);
      probabilities[option] = p;
      sum += p;
    }
    if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) {
      throw new DecideValidationError(`answer "${name}": probabilities sum to ${sum}, not 1`);
    }
    const confidence = assertOptionalConfidence(raw.confidence, `answer "${name}": confidence`);
    const out = {
      type: 'choice',
      name,
      status: ANSWER_STATUS.SCORED,
      choice: raw.choice,
      probabilities,
      confidence,
    };
    if (basis !== undefined) out.basis = basis;
    return out;
  }

  // score
  const labels = question.criteria;
  if (!Array.isArray(labels) || labels.length < 2) {
    throw new DecideValidationError(`question "${name}": score criteria missing`);
  }
  const levelCount = labels.length;
  if (typeof raw.score !== 'number' || !Number.isFinite(raw.score) || raw.score < -1e-6 || raw.score > levelCount - 1 + 1e-6) {
    throw new DecideValidationError(`answer "${name}": score must be a number in [0, ${levelCount - 1}]`);
  }
  if (!isPlainObject(raw.probabilities)) {
    throw new DecideValidationError(`answer "${name}": probabilities must be an object`);
  }
  const expectedKeys = Array.from({ length: levelCount }, (_, i) => String(i));
  const keys = Object.keys(raw.probabilities);
  if (keys.length !== levelCount || expectedKeys.some((k) => !hasOwn(raw.probabilities, k))) {
    throw new DecideValidationError(`answer "${name}": probabilities must carry level indexes 0..${levelCount - 1}`);
  }
  const probabilities = {};
  let sum = 0;
  for (const k of expectedKeys) {
    const p = assertProbability(raw.probabilities[k], `answer "${name}": probabilities[${k}]`);
    probabilities[k] = p;
    sum += p;
  }
  if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) {
    throw new DecideValidationError(`answer "${name}": probabilities sum to ${sum}, not 1`);
  }
  let legend;
  if (raw.legend === undefined || raw.legend === null) {
    legend = {};
    for (let i = 0; i < levelCount; i += 1) legend[String(i)] = labels[i];
  } else {
    if (!isPlainObject(raw.legend)) {
      throw new DecideValidationError(`answer "${name}": legend must be an object`);
    }
    const legendKeys = Object.keys(raw.legend);
    if (legendKeys.length !== levelCount || expectedKeys.some((k) => !hasOwn(raw.legend, k))) {
      throw new DecideValidationError(`answer "${name}": legend must carry level indexes 0..${levelCount - 1}`);
    }
    legend = {};
    for (const k of expectedKeys) {
      if (typeof raw.legend[k] !== 'string') {
        throw new DecideValidationError(`answer "${name}": legend[${k}] must be a string`);
      }
      legend[k] = raw.legend[k];
    }
  }
  const confidence = assertOptionalConfidence(raw.confidence, `answer "${name}": confidence`);
  const out = {
    type: 'score',
    name,
    status: ANSWER_STATUS.SCORED,
    score: raw.score,
    legend,
    probabilities,
    confidence,
  };
  if (basis !== undefined) out.basis = basis;
  return out;
}

// Bright-line guard: a decide() result must stay sort-only.
export function assertSortOnly(result) {
  if (!result || typeof result !== 'object') {
    throw new DecideAuthorityError('decide() result must be an object');
  }
  if (result.authority !== BRIGHT_LINES.authority || result.tradeAuthority !== false) {
    throw new DecideAuthorityError('decide() result must stay sort-only: never trade authority');
  }
  return result;
}

// Sort-only helper: rank a scored choice answer by probability (desc, ties
// broken lexicographically). Returns sort keys only — never an action.
export function rankChoices(answer) {
  if (
    !answer ||
    answer.type !== 'choice' ||
    answer.status !== ANSWER_STATUS.SCORED ||
    !isPlainObject(answer.probabilities)
  ) {
    throw new DecideError('rankChoices requires a scored choice answer');
  }
  return Object.entries(answer.probabilities)
    .map(([option, probability]) => ({ option, probability }))
    .sort((a, b) => b.probability - a.probability || (a.option < b.option ? -1 : a.option > b.option ? 1 : 0));
}

function assertSortOnlyAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new DecideValidationError('adapter must be an object with evaluate({questions,state})');
  }
  if (
    adapter.tradeAuthority === true ||
    adapter.canTrade === true ||
    (typeof adapter.authority === 'string' && adapter.authority !== BRIGHT_LINES.authority)
  ) {
    throw new DecideAuthorityError('adapter may not claim trade authority; decide() is sort-only');
  }
  return adapter;
}

function wrapAdapter(candidate) {
  if (typeof candidate === 'function') {
    const id =
      typeof candidate.id === 'string' && candidate.id.length > 0
        ? candidate.id
        : candidate.name && candidate.name.length > 0
          ? candidate.name
          : 'custom-adapter';
    return assertSortOnlyAdapter({ id, model: null, evaluate: candidate });
  }
  if (isPlainObject(candidate) && typeof candidate.evaluate === 'function') {
    return assertSortOnlyAdapter(candidate);
  }
  throw new DecideValidationError('adapter must be an object with an evaluate() function or a function');
}

function resolveAdapter(opts) {
  const { adapter, backend, env, apiKey, subqOptions } = opts;
  if (adapter !== undefined && adapter !== null) return wrapAdapter(adapter);
  if (backend !== undefined && backend !== null) {
    if (backend === 'no-key' || backend === 'nokey') return createNoKeyAdapter();
    if (backend === 'subq' || backend === 'subq-snap') return createSubqAdapter(subqOptions);
    if (typeof backend === 'function' || (isPlainObject(backend) && typeof backend.evaluate === 'function')) {
      return wrapAdapter(backend);
    }
    throw new DecideValidationError(`unknown backend: ${JSON.stringify(backend)}`);
  }
  if (resolveSubqApiKey(apiKey, env) !== null) {
    return createSubqAdapter(subqOptions);
  }
  // REQUIRED no-key degradation mode: a fresh install boots without a key.
  return createNoKeyAdapter();
}

function normalizeUsage(raw) {
  if (!isPlainObject(raw)) return null;
  const inputTokens = Number.isFinite(raw.inputTokens)
    ? raw.inputTokens
    : Number.isFinite(raw.input_tokens)
      ? raw.input_tokens
      : null;
  const outputTokens = Number.isFinite(raw.outputTokens)
    ? raw.outputTokens
    : Number.isFinite(raw.output_tokens)
      ? raw.output_tokens
      : null;
  const requests = Number.isFinite(raw.requests) ? raw.requests : null;
  return { inputTokens, outputTokens, requests };
}

export async function decide(options = {}) {
  if (!isPlainObject(options)) {
    throw new DecideValidationError('decide() requires an options object');
  }
  const {
    questions,
    state,
    adapter,
    backend,
    env = process.env,
    apiKey,
    spendDir,
    dailyBudget,
    budgetGuard,
    now = () => Date.now(),
    fetchImpl,
    maxRetries,
    retryDelayMs,
    sleep,
    timeoutMs,
    tag,
    onEvent,
  } = options;

  validateQuestions(questions);
  validateState(state);

  if (options.tradeAuthority === true || options.authority === 'trade' || options.execute === true) {
    throw new DecideAuthorityError('decide() is sort-only: it never authorizes, signs, or executes a trade');
  }

  const subqOptions = {
    apiKey,
    env,
    now,
    fetchImpl,
    budgetGuard,
    spendDir,
    dailyBudget,
    maxRetries,
    retryDelayMs,
    sleep,
    timeoutMs,
    tag,
    onEvent,
  };
  const selected = resolveAdapter({ adapter, backend, env, apiKey, subqOptions });

  let response;
  try {
    response = await selected.evaluate({ questions, state });
  } catch (err) {
    response = {
      status: 'unavailable',
      reason: 'adapter_error',
      detail: {
        name: err && err.name ? err.name : 'Error',
        message: err && err.message ? err.message : String(err),
      },
    };
  }

  const requested = Object.keys(questions);
  const answers = {};
  const counts = { total: requested.length, scored: 0, UNSCORED: 0, unavailable: 0 };
  const backendId = typeof selected.id === 'string' && selected.id.length > 0 ? selected.id : 'custom-adapter';
  const model =
    response && typeof response.model === 'string' && response.model.length > 0
      ? response.model
      : typeof selected.model === 'string'
        ? selected.model
        : null;
  const heuristic = selected.heuristic === true;
  const usage = normalizeUsage(response && response.usage);
  const degradationReasons = {};

  let status;
  let degradation = null;

  if (!response || typeof response !== 'object' || response.status === 'unavailable') {
    const reason =
      response && typeof response.reason === 'string' && response.reason.length > 0 ? response.reason : 'unavailable';
    const detail = response && response.detail !== undefined ? response.detail : undefined;
    for (const name of requested) {
      answers[name] = unavailableAnswer(name, questions[name].type, reason, detail);
      counts.unavailable += 1;
      degradationReasons[name] = reason;
    }
    status = ANSWER_STATUS.UNAVAILABLE;
    degradation = { state: status, reason, detail: detail ?? null, reasons: degradationReasons };
    if (response && typeof response.retryable === 'boolean') degradation.retryable = response.retryable;
  } else if (!isPlainObject(response.answers)) {
    const detail = { message: 'adapter response is missing an answers object' };
    for (const name of requested) {
      answers[name] = unavailableAnswer(name, questions[name].type, 'invalid_adapter_response', detail);
      counts.unavailable += 1;
      degradationReasons[name] = 'invalid_adapter_response';
    }
    status = ANSWER_STATUS.UNAVAILABLE;
    degradation = {
      state: status,
      reason: 'invalid_adapter_response',
      detail,
      reasons: degradationReasons,
    };
  } else {
    for (const name of requested) {
      const question = questions[name];
      const type = question.type;
      const raw = hasOwn(response.answers, name) ? response.answers[name] : undefined;
      if (raw === undefined || raw === null) {
        answers[name] = unscoredAnswer(name, type, 'missing_answer', { backend: backendId });
      } else {
        try {
          answers[name] = normalizeAnswer(name, question, raw);
        } catch (err) {
          answers[name] = unscoredAnswer(name, type, 'invalid_answer', {
            message: err && err.message ? err.message : String(err),
          });
        }
      }
      const answerStatus = answers[name].status;
      if (answerStatus === ANSWER_STATUS.SCORED) counts.scored += 1;
      else if (answerStatus === ANSWER_STATUS.UNSCORED) counts.UNSCORED += 1;
      else counts.unavailable += 1;
      if (answerStatus !== ANSWER_STATUS.SCORED) {
        degradationReasons[name] = answers[name].reason ?? answerStatus;
      }
    }

    // Top-level status = the worst degradation present
    // (scored < UNSCORED < unavailable); never a silent pass.
    if (counts.unavailable > 0) status = ANSWER_STATUS.UNAVAILABLE;
    else if (counts.UNSCORED > 0) status = ANSWER_STATUS.UNSCORED;
    else status = ANSWER_STATUS.SCORED;

    if (status !== ANSWER_STATUS.SCORED) {
      const firstReason = Object.values(degradationReasons)[0] ?? status;
      degradation = { state: status, reason: firstReason, reasons: degradationReasons };
    }
  }

  const result = {
    status,
    degraded: status !== ANSWER_STATUS.SCORED,
    degradation,
    backend: backendId,
    model,
    heuristic,
    authority: BRIGHT_LINES.authority,
    tradeAuthority: BRIGHT_LINES.tradeAuthority,
    brightLines: BRIGHT_LINES,
    questions: requested,
    answers,
    counts,
    usage,
    ts: new Date(now()).toISOString(),
  };
  return assertSortOnly(result);
}

export {
  // subq adapter surface
  createSubqAdapter,
  resolveSubqApiKey,
  SUBQ_MODEL,
  SUBQ_ENDPOINT,
  SUBQ_API_VERSION,
  SUBQ_ADAPTER_ID,
  SUBQ_DEFAULT_TIMEOUT_MS,
  SUBQ_DEFAULT_MAX_RETRIES,
  SUBQ_DEFAULT_RETRY_DELAY_MS,
  SUBQ_STATUS_REASONS,
  buildSubqRequestBody,
  parseSubqErrorBody,
  classifySubqHttpError,
  isRetryableStatus,
  SubqAdapterError,
  // no-key degradation surface
  createNoKeyAdapter,
  heuristicScoreQuestion,
  tokenizeText,
  NO_KEY_BACKEND_ID,
  NO_KEY_DISCLAIMER,
  HEURISTIC_SMOOTHING,
  // budget guard surface (SPEND-GUARD-V1 daily wrap)
  DailyBudgetGuard,
  createDailyBudgetGuard,
  defaultSpendDir,
  utcDateKey,
  DEFAULT_DAILY_BUDGET,
  DEFAULT_TAG,
  SPEND_UNIT,
};
