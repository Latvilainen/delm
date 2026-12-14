// DELM-CORE-CARVE-V1 — verify-lens runner, refute-first, board-grounded
// (frozen-copy port of the engine's per-task verify lens battery).
//
// The lens battery scales with risk (from the engine):
//
//   mechanical     -> ['tests', 'git']
//   implementation -> ['tests', 'git', 'skeptic']
//   prod           -> ['tests', 'deploy', 'git', 'skeptic']
//
// NOTE (prod skeptic x2): the live-proven engine fires the skeptic lens TWICE
// on risk=prod — two independent verifier models, both verdicts must pass.
// This core runner mirrors that behavior: `LENS_SETS.prod` keeps the single
// canonical 'skeptic' entry, and `runLenses` invokes `lensEvaluators.skeptic`
// `PROD_SKEPTIC_RUNS` (2) times on prod; both verdicts must pass.
//
// A lens is an INJECTABLE EVALUATOR — the package core performs no network or
// model calls. `lensEvaluators[lens]` is called as
//
//   await evaluator({ lens, goal, taskId, risk, boardEntries, refute: true, stance: 'refute-first' })
//
// and returns a verdict `{ pass, evidence?, note?, severity?, ... }`. It is
// REFUTE-FIRST: the evaluator's job is to try to refute the task's claims using
// the cheapest checks; default pass=false when evidence is missing. The
// evaluator receives the task's board entries (FACT / FAIL / DONE) as its
// grounding context (selected from `boardEntries` via the shared board
// helpers). Board lines are the evidence, not summaries.
//
// FAIL-CLOSED: a null / missing / malformed / throwing verdict for a
// deterministic lens (tests · git · deploy) maps to pass=false, `failClosed:
// true`. A missing skeptic is fail-closed on risk=prod (dual verdict not
// achieved); on other tiers it stays the engine's advisory skip (pass=true,
// advisory=true — a missed advisory never suppresses a hard finding).
//
// Consensus: `consensus(verdicts)` takes the lens verdicts and returns
// `{ converged, defects }`; any failing verdict (or additional defect) yields
// converged=false. `runLenses` returns
// `{ goal, taskId, risk, lenses, verdicts, consensus, passed }` where
// `passed` requires a non-empty verdict set, every verdict passing, and the
// consensus converged.

import { selectTaskEntries } from './board.js';

export const RISK_TIERS = Object.freeze(['mechanical', 'implementation', 'prod']);

export const LENS_SETS = Object.freeze({
  mechanical: Object.freeze(['tests', 'git']),
  implementation: Object.freeze(['tests', 'git', 'skeptic']),
  prod: Object.freeze(['tests', 'deploy', 'git', 'skeptic']),
});

// Lenses whose absence is fail-closed (deterministic gates).
export const DETERMINISTIC_LENSES = Object.freeze(['tests', 'git', 'deploy']);

// Engine rule: on risk=prod the skeptic lens fires twice (two models).
export const PROD_SKEPTIC_RUNS = 2;

const GROUNDING_KINDS = new Set(['FACT', 'FAIL', 'DONE']);

// Unknown/absent risk defaults to implementation (engine: LENSES[g.risk] ||
// LENSES.implementation).
export function resolveRisk(risk) {
  const r = typeof risk === 'string' ? risk.trim() : '';
  return Object.prototype.hasOwnProperty.call(LENS_SETS, r) ? r : 'implementation';
}

export function lensSetForRisk(risk) {
  return [...LENS_SETS[resolveRisk(risk)]];
}

// The task's grounding entries: FACT / FAIL / DONE lines scoped to the task.
// Unattributed FACT/FAIL lines (the engine's FACT/FAIL form carries no item
// field) are treated as grounding for the queried task; entries attributed to
// a different item are excluded.
export function groundingEntries(boardEntries, taskId) {
  const scoped = selectTaskEntries(boardEntries, taskId);
  return scoped.filter((e) => GROUNDING_KINDS.has(e.kind));
}

function cloneEntry(entry) {
  return {
    kind: entry.kind,
    fields: { ...(entry.fields || {}) },
    ...(typeof entry.raw === 'string' ? { raw: entry.raw } : {}),
  };
}

// Deterministic consensus step over lens verdicts: `{ converged, defects }`.
// Failure is sticky: any non-passing verdict (or malformed verdict, or any
// additional defect) -> converged=false. Empty verdict set -> converged=false.
export function consensus(verdicts, additionalDefects = []) {
  const defects = [];
  const input = Array.isArray(verdicts) ? verdicts : [];
  let validCount = 0;
  for (const v of input) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      defects.push({
        lens: 'unknown',
        severity: 'fatal',
        note: 'malformed verdict (non-object)',
        evidence: '',
      });
      continue;
    }
    validCount += 1;
    if (v.pass === true) continue;
    defects.push({
      lens: v.lens === undefined || v.lens === null ? 'unknown' : String(v.lens),
      severity: v.severity === undefined || v.severity === null ? 'major' : v.severity,
      note: v.note === undefined || v.note === null ? 'lens failed' : String(v.note),
      evidence: v.evidence === undefined || v.evidence === null ? '' : String(v.evidence),
    });
  }
  if (Array.isArray(additionalDefects)) {
    for (const d of additionalDefects) {
      if (!d || typeof d !== 'object') continue;
      defects.push({
        lens: d.lens === undefined || d.lens === null ? 'consensus' : String(d.lens),
        severity: d.severity === undefined || d.severity === null ? 'major' : d.severity,
        note: d.note === undefined || d.note === null ? 'additional defect' : String(d.note),
        evidence: d.evidence === undefined || d.evidence === null ? '' : String(d.evidence),
      });
    }
  }
  const allPass = validCount > 0 && validCount === input.length && input.every((v) => v.pass === true);
  return { converged: allPass && defects.length === 0, defects };
}

async function runOneLens(lens, ctx) {
  const { goal, taskId, risk, grounding, lensEvaluators, instance } = ctx;
  const withInstance = (verdict) =>
    instance === undefined ? verdict : { ...verdict, instance };
  const evaluator =
    lensEvaluators && typeof lensEvaluators[lens] === 'function' ? lensEvaluators[lens] : null;

  let raw = null;
  let missingReason = '';
  if (!evaluator) {
    missingReason = `no evaluator provided for lens "${lens}"`;
  } else {
    try {
      const context = {
        lens,
        goal,
        taskId,
        risk,
        boardEntries: grounding.map(cloneEntry),
        refute: true,
        stance: 'refute-first',
      };
      raw = await evaluator(context);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        missingReason = `evaluator for lens "${lens}" returned no verdict object`;
        raw = null;
      }
    } catch (err) {
      missingReason = `evaluator for lens "${lens}" threw: ${err && err.message ? err.message : String(err)}`;
      raw = null;
    }
  }

  if (raw) {
    // Fail-closed boolean coercion: only a literal `true` passes.
    return withInstance({ ...raw, lens, pass: raw.pass === true });
  }

  if (lens === 'skeptic' && risk !== 'prod') {
    // Engine semantics: an absent skeptic on non-prod is an advisory skip.
    return withInstance({
      lens,
      pass: true,
      advisory: true,
      evidence: `${missingReason} — advisory lens skipped`,
      note: 'advisory check missed — critic loss costs a missed advisory, never a suppressed hard finding',
    });
  }

  return withInstance({
    lens,
    pass: false,
    failClosed: true,
    evidence: `${missingReason} — verification did NOT run`,
    note:
      lens === 'skeptic'
        ? 'skeptic unavailable — dual verdict not achieved on prod (fail-closed)'
        : 'unchecked: deterministic-gate absence is fail-closed',
  });
}

// Run the risk-tier lens battery for one goal/task.
//
//   goal            { name?, taskId? | id?, risk?, ...goal contract }
//   boardEntries    parsed board entries (from src/board.js parseBoard/readBoard)
//   lensEvaluators  { [lens]: async (ctx) => verdict }
//
// Returns { goal, taskId, risk, lenses, verdicts, consensus, passed }.
export async function runLenses({ goal = {}, boardEntries = [], lensEvaluators = {} } = {}) {
  const goalObj = goal && typeof goal === 'object' ? goal : {};
  const risk = resolveRisk(goalObj.risk);
  const taskId =
    goalObj.taskId !== undefined && goalObj.taskId !== null
      ? goalObj.taskId
      : goalObj.id !== undefined && goalObj.id !== null
        ? goalObj.id
        : null;
  const grounding = groundingEntries(boardEntries, taskId);
  const lensSet = LENS_SETS[risk];
  const dispatch = [];
  for (const lens of lensSet) {
    const runs = risk === 'prod' && lens === 'skeptic' ? PROD_SKEPTIC_RUNS : 1;
    for (let i = 0; i < runs; i++) {
      dispatch.push({ lens, instance: runs > 1 ? i + 1 : undefined });
    }
  }
  const verdicts = await Promise.all(
    dispatch.map(({ lens, instance }) =>
      runOneLens(lens, {
        goal: goalObj,
        taskId,
        risk,
        grounding,
        lensEvaluators: lensEvaluators && typeof lensEvaluators === 'object' ? lensEvaluators : {},
        instance,
      }),
    ),
  );
  const consensusResult = consensus(verdicts);
  const passed = verdicts.length > 0 && consensusResult.converged === true;
  return {
    goal: goalObj,
    taskId,
    risk,
    lenses: dispatch.map((d) => d.lens),
    verdicts,
    consensus: consensusResult,
    passed,
  };
}
