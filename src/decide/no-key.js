// DECIDER-IFACE-GUARDED — REQUIRED no-key degradation mode.
//
// A fresh install boots without a SubQ key: when no key is configured the
// default decide() path runs this deterministic, offline heuristic adapter.
// It is a lexical-overlap scorer, NOT a model prediction, and it is honest
// about the limits:
//
//   - it only scores a question when the state text shares lexical signal
//     with the question's criteria descriptions / option labels;
//   - when there is no lexical signal it returns an explicit UNSCORED answer
//     (never a fabricated probability, never a silent guess);
//   - it is fully deterministic (same state + question -> identical answer);
//   - it makes zero network calls and reads no key.
//
// Bright line: answers are sort keys only — sort, never trade.

export const NO_KEY_BACKEND_ID = 'no-key-heuristic';

export const NO_KEY_DISCLAIMER =
  'No-key deterministic lexical-overlap heuristic (not a model prediction). ' +
  'Returns explicit UNSCORED when no lexical signal exists. Sort-only — never trade authority.';

// Small Laplace-style pseudo-count so a scored answer never emits hard 0/1.
export const HEURISTIC_SMOOTHING = 0.1;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'with', 'that', 'this', 'it', 'its',
  'as', 'at', 'by', 'from', 'has', 'have', 'had', 'there', 'their', 'then',
  'than', 'but', 'if', 'so', 'such', 'into', 'over', 'after', 'before',
  'under', 'when', 'where', 'why', 'how', 'all', 'any', 'both', 'each',
  'few', 'more', 'most', 'other', 'some', 'only', 'own', 'same', 'too',
  'very', 'can', 'will', 'just', 'should', 'now',
]);

export function tokenizeText(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const raw = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const token of raw) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function stateToText(state) {
  if (typeof state === 'string') return state;
  if (state === undefined || state === null) return '';
  try {
    return JSON.stringify(state);
  } catch {
    return String(state);
  }
}

function phraseTokens(...parts) {
  const set = new Set();
  for (const part of parts) {
    for (const token of tokenizeText(part)) set.add(token);
  }
  return set;
}

function overlapHits(stateTokens, phraseSet) {
  let hits = 0;
  for (const token of phraseSet) {
    if (stateTokens.has(token)) hits += 1;
  }
  return hits;
}

function normalizeWeights(hits) {
  // hits: array of non-negative integer overlap counts, with total > 0.
  const weights = hits.map((h) => h + HEURISTIC_SMOOTHING);
  const total = weights.reduce((acc, w) => acc + w, 0);
  return weights.map((w) => w / total);
}

function unscoredRaw(type, reason, basis) {
  const out = { type, status: 'UNSCORED', reason };
  if (basis && typeof basis === 'object') out.basis = basis;
  return out;
}

function scoreNoul(question, stateTokens) {
  const criteria = question && typeof question.criteria === 'object' && question.criteria !== null && !Array.isArray(question.criteria)
    ? question.criteria
    : {};
  const truePhrase = phraseTokens(typeof criteria.true === 'string' ? criteria.true : '');
  const falsePhrase = phraseTokens(typeof criteria.false === 'string' ? criteria.false : '');
  const trueHits = overlapHits(stateTokens, truePhrase);
  const falseHits = overlapHits(stateTokens, falsePhrase);
  const basis = { method: 'lexical-overlap', trueHits, falseHits };
  if (trueHits + falseHits === 0) {
    return unscoredRaw('noul', 'no_lexical_signal', basis);
  }
  // Laplace-smoothed ratio: never a hard 0 or 1, never a guess without hits.
  const probability = (trueHits + 0.5) / (trueHits + falseHits + 1);
  return { type: 'noul', noul: probability, basis };
}

function scoreChoice(question, stateTokens) {
  const criteria = question && typeof question.criteria === 'object' && question.criteria !== null && !Array.isArray(question.criteria)
    ? question.criteria
    : null;
  const options = criteria ? Object.keys(criteria) : [];
  if (options.length < 2) {
    return unscoredRaw('choice', 'no_lexical_signal', { method: 'lexical-overlap', options: options.length });
  }
  const hits = options.map((option) => {
    const desc = criteria[option];
    const phrase = phraseTokens(option, typeof desc === 'string' ? desc : '');
    return overlapHits(stateTokens, phrase);
  });
  const totalHits = hits.reduce((acc, h) => acc + h, 0);
  const basis = { method: 'lexical-overlap', hits: Object.fromEntries(options.map((o, i) => [o, hits[i]])) };
  if (totalHits === 0) {
    return unscoredRaw('choice', 'no_lexical_signal', basis);
  }
  const probabilities = normalizeWeights(hits);
  let bestIndex = 0;
  for (let i = 1; i < options.length; i += 1) {
    if (hits[i] > hits[bestIndex]) bestIndex = i; // ties keep declaration order
  }
  const choice = options[bestIndex];
  const confidence = probabilities[bestIndex];
  return { type: 'choice', choice, probabilities: Object.fromEntries(options.map((o, i) => [o, probabilities[i]])), confidence, basis };
}

function scoreScore(question, stateTokens) {
  const criteria = question && Array.isArray(question.criteria) ? question.criteria : [];
  const labels = criteria.filter((label) => typeof label === 'string');
  if (labels.length < 2 || labels.length !== criteria.length) {
    return unscoredRaw('score', 'no_lexical_signal', { method: 'lexical-overlap', levels: labels.length });
  }
  const hits = labels.map((label) => overlapHits(stateTokens, phraseTokens(label)));
  const totalHits = hits.reduce((acc, h) => acc + h, 0);
  const basis = { method: 'lexical-overlap', hits: { ...hits } };
  if (totalHits === 0) {
    return unscoredRaw('score', 'no_lexical_signal', basis);
  }
  const probabilities = normalizeWeights(hits);
  const probs = {};
  const legend = {};
  let weighted = 0;
  let bestIndex = 0;
  for (let i = 0; i < labels.length; i += 1) {
    probs[String(i)] = probabilities[i];
    legend[String(i)] = labels[i];
    weighted += i * probabilities[i];
    if (probabilities[i] > probabilities[bestIndex]) bestIndex = i;
  }
  return { type: 'score', score: weighted, legend, probabilities: probs, confidence: probabilities[bestIndex], basis };
}

export function heuristicScoreQuestion(question, state) {
  const type = question && typeof question === 'object' ? question.type : undefined;
  if (type !== 'noul' && type !== 'choice' && type !== 'score') {
    return unscoredRaw(type ?? 'unknown', 'unsupported_question', { method: 'lexical-overlap' });
  }
  const stateTokens = new Set(tokenizeText(stateToText(state)));
  if (stateTokens.size === 0) {
    return unscoredRaw(type, 'no_lexical_signal', { method: 'lexical-overlap', stateTokens: 0 });
  }
  if (type === 'noul') return scoreNoul(question, stateTokens);
  if (type === 'choice') return scoreChoice(question, stateTokens);
  return scoreScore(question, stateTokens);
}

// Adapter object implementing the decide() backend seam ({ id, evaluate }).
// Drop-in for the SubQ adapter; zero network, zero key, deterministic.
export function createNoKeyAdapter(options = {}) {
  const { questions: _ignored } = options; // options reserved; adapter is stateless
  return {
    id: NO_KEY_BACKEND_ID,
    model: null,
    heuristic: true,
    requiresKey: false,
    network: false,
    disclaimer: NO_KEY_DISCLAIMER,
    async evaluate({ questions, state } = {}) {
      if (!questions || typeof questions !== 'object' || Array.isArray(questions)) {
        return { status: 'unavailable', reason: 'invalid_request', detail: { message: 'questions must be an object map' }, usage: { inputTokens: 0, outputTokens: 0, requests: 0 } };
      }
      const answers = {};
      for (const [name, question] of Object.entries(questions)) {
        answers[name] = heuristicScoreQuestion(question, state);
      }
      return {
        status: 'ok',
        answers,
        model: null,
        heuristic: true,
        usage: { inputTokens: 0, outputTokens: 0, requests: 0 },
      };
    },
  };
}

export default createNoKeyAdapter;
