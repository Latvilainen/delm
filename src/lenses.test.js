import { describe, it, expect } from 'vitest';

import { renderEntry, parseBoard } from './board.js';
import {
  RISK_TIERS,
  LENS_SETS,
  DETERMINISTIC_LENSES,
  PROD_SKEPTIC_RUNS,
  resolveRisk,
  lensSetForRisk,
  groundingEntries,
  consensus,
  runLenses,
} from './lenses.js';

function passAll(record = {}) {
  return {
    tests: (ctx) => {
      if (record) record.tests = ctx;
      return { pass: true, evidence: 'tests exit 0', note: 'clean' };
    },
    git: (ctx) => {
      if (record) record.git = ctx;
      return { pass: true, evidence: 'files staged', note: 'clean' };
    },
    skeptic: (ctx) => {
      if (record) record.skeptic = ctx;
      return { pass: true, evidence: 'claims hold', note: 'clean' };
    },
  };
}

describe('DELM-CORE-CARVE-V1 — risk-tier lens sets', () => {
  it('matches the engine lens battery per risk tier', () => {
    expect(RISK_TIERS).toEqual(['mechanical', 'implementation', 'prod']);
    expect(LENS_SETS.mechanical).toEqual(['tests', 'git']);
    expect(LENS_SETS.implementation).toEqual(['tests', 'git', 'skeptic']);
    expect(LENS_SETS.prod).toEqual(['tests', 'deploy', 'git', 'skeptic']);
    expect(DETERMINISTIC_LENSES).toEqual(['tests', 'git', 'deploy']);
    expect(PROD_SKEPTIC_RUNS).toBe(2);
  });

  it('defaults unknown/absent risk to implementation and returns copies', () => {
    expect(resolveRisk('mechanical')).toBe('mechanical');
    expect(resolveRisk('prod')).toBe('prod');
    expect(resolveRisk(undefined)).toBe('implementation');
    expect(resolveRisk('nonsense')).toBe('implementation');
    expect(lensSetForRisk('prod')).toEqual(['tests', 'deploy', 'git', 'skeptic']);

    const copy = lensSetForRisk('mechanical');
    copy.push('mutated');
    expect(LENS_SETS.mechanical).toEqual(['tests', 'git']);
  });
});

describe('DELM-CORE-CARVE-V1 — lens runner (injectable evaluators, fail-closed)', () => {
  it('mechanical tier runs only tests + git and converges when both pass', async () => {
    const calls = [];
    const evals = {
      tests: () => {
        calls.push('tests');
        return { pass: true, evidence: 'exit 0', note: 'clean' };
      },
      git: () => {
        calls.push('git');
        return { pass: true, evidence: 'staged', note: 'clean' };
      },
      skeptic: () => {
        calls.push('skeptic');
        return { pass: true };
      },
    };
    const res = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'mechanical' },
      boardEntries: [],
      lensEvaluators: evals,
    });
    expect(calls).toEqual(['tests', 'git']);
    expect(res.risk).toBe('mechanical');
    expect(res.lenses).toEqual(['tests', 'git']);
    expect(res.verdicts.map((v) => v.lens)).toEqual(['tests', 'git']);
    expect(res.verdicts.every((v) => v.pass === true)).toBe(true);
    expect(res.consensus).toEqual({ converged: true, defects: [] });
    expect(res.passed).toBe(true);
  });

  it('implementation tier adds skeptic; one failing lens fails the consensus', async () => {
    const evals = {
      tests: () => ({ pass: true, evidence: 't ok', note: 'clean' }),
      git: () => ({ pass: true, evidence: 'g ok', note: 'clean' }),
      skeptic: () => ({ pass: false, evidence: 'claim not supported', note: 'refuted', severity: 'fatal' }),
    };
    const res = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'implementation' },
      boardEntries: [],
      lensEvaluators: evals,
    });
    expect(res.verdicts.map((v) => v.lens)).toEqual(['tests', 'git', 'skeptic']);
    expect(res.consensus.converged).toBe(false);
    expect(res.consensus.defects).toEqual([
      { lens: 'skeptic', severity: 'fatal', note: 'refuted', evidence: 'claim not supported' },
    ]);
    expect(res.passed).toBe(false);
  });

  it('grounds evaluators in the task FACT/FAIL/DONE board entries (refute-first context)', async () => {
    const boardEntries = parseBoard(
      [
        renderEntry('ITEM', { id: 't1', subject: 'task one', detail: 'do it' }),
        renderEntry('CLAIM', { item: 't1', agent: 'worker:t1' }),
        renderEntry('FACT', { text: 'unattributed finding', scope: 'src', basis: 'ran', refs: 'src/board.js' }),
        renderEntry('FAIL', { item: 't1', text: 'contradicted approach', scope: 'src', basis: 'exit 1', refs: 'src/lenses.js' }),
        renderEntry('FACT', { item: 't2', text: 'other task finding', scope: 'src', basis: 'ran', refs: 'src/board.js' }),
        renderEntry('DONE', { item: 't1', summary: 'task one done', refs: 'src/board.js' }),
        renderEntry('FLAG', { item: 't1', why: 'outside envelope' }),
        'garbled line',
      ].join('\n'),
    );

    const record = {};
    const evals = passAll(record);
    const res = await runLenses({
      goal: { name: 'task one', taskId: 't1', risk: 'implementation' },
      boardEntries,
      lensEvaluators: evals,
    });
    expect(res.passed).toBe(true);

    const ctx = record.skeptic;
    expect(ctx.lens).toBe('skeptic');
    expect(ctx.taskId).toBe('t1');
    expect(ctx.risk).toBe('implementation');
    expect(ctx.refute).toBe(true);
    expect(ctx.stance).toBe('refute-first');
    expect(ctx.boardEntries.map((e) => e.kind)).toEqual(['FACT', 'FAIL', 'DONE']);
    expect(ctx.boardEntries.map((e) => e.fields.text || e.fields.summary)).toEqual([
      'unattributed finding',
      'contradicted approach',
      'task one done',
    ]);

    // Direct grounding helper contract.
    expect(groundingEntries(boardEntries, 't1').map((e) => e.kind)).toEqual(['FACT', 'FAIL', 'DONE']);
    const t2 = groundingEntries(boardEntries, 't2');
    expect(t2.map((e) => e.kind)).toEqual(['FACT', 'FACT']);
    expect(t2.map((e) => e.fields.text)).toEqual(['unattributed finding', 'other task finding']);
    // No taskId -> every FACT/FAIL/DONE on the board.
    expect(groundingEntries(boardEntries, null).map((e) => e.kind)).toEqual(['FACT', 'FAIL', 'FACT', 'DONE']);
  });

  it('prod tier fires skeptic twice; both verdicts must pass', async () => {
    const runOnce = async (verdicts) => {
      const calls = { tests: 0, deploy: 0, git: 0, skeptic: 0 };
      const evals = {
        tests: () => {
          calls.tests += 1;
          return { pass: true, evidence: 't ok', note: 'clean' };
        },
        deploy: () => {
          calls.deploy += 1;
          return { pass: true, evidence: 'd ok', note: 'clean' };
        },
        git: () => {
          calls.git += 1;
          return { pass: true, evidence: 'g ok', note: 'clean' };
        },
        skeptic: () => {
          const i = calls.skeptic;
          calls.skeptic += 1;
          const value = i < verdicts.length ? verdicts[i] : true;
          return { pass: value, evidence: `skeptic run ${i + 1}`, note: value ? 'clean' : 'refuted' };
        },
      };
      const res = await runLenses({
        goal: { name: 'p', taskId: 't1', risk: 'prod' },
        boardEntries: [],
        lensEvaluators: evals,
      });
      return { res, calls };
    };

    const failing = await runOnce([true, false]);
    expect(failing.calls).toEqual({ tests: 1, deploy: 1, git: 1, skeptic: 2 });
    expect(failing.res.verdicts.map((v) => v.lens)).toEqual([
      'tests',
      'deploy',
      'git',
      'skeptic',
      'skeptic',
    ]);
    expect(failing.res.verdicts.filter((v) => v.lens === 'skeptic').map((v) => v.instance)).toEqual([1, 2]);
    expect(failing.res.consensus.converged).toBe(false);
    expect(failing.res.consensus.defects.some((d) => d.lens === 'skeptic')).toBe(true);
    expect(failing.res.passed).toBe(false);

    const passing = await runOnce([true, true]);
    expect(passing.calls.skeptic).toBe(2);
    expect(passing.res.consensus).toEqual({ converged: true, defects: [] });
    expect(passing.res.passed).toBe(true);
  });

  it('fail-closed: null / throwing / non-boolean deterministic verdicts become pass=false', async () => {
    const res = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'implementation' },
      boardEntries: [],
      lensEvaluators: {
        tests: () => null,
        git: () => {
          throw new Error('boom');
        },
        // skeptic evaluator absent entirely
      },
    });
    const byLens = Object.fromEntries(res.verdicts.map((v) => [v.lens, v]));
    expect(byLens.tests.pass).toBe(false);
    expect(byLens.tests.failClosed).toBe(true);
    expect(byLens.tests.evidence).toMatch(/no verdict object/);
    expect(byLens.git.pass).toBe(false);
    expect(byLens.git.failClosed).toBe(true);
    expect(byLens.git.evidence).toMatch(/threw: boom/);
    expect(byLens.skeptic.pass).toBe(true);
    expect(byLens.skeptic.advisory).toBe(true);
    expect(res.consensus.converged).toBe(false);
    expect(res.passed).toBe(false);

    const truthy = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'mechanical' },
      boardEntries: [],
      lensEvaluators: {
        tests: () => ({ pass: 'yes', evidence: 'truthy not boolean' }),
        git: () => ({ pass: 1 }),
      },
    });
    expect(truthy.verdicts.every((v) => v.pass === false)).toBe(true);
    expect(truthy.passed).toBe(false);

    const malformed = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'mechanical' },
      boardEntries: [],
      lensEvaluators: { tests: () => [1, 2, 3], git: () => 'ok' },
    });
    expect(malformed.verdicts.every((v) => v.pass === false && v.failClosed === true)).toBe(true);

    const noEvals = await runLenses({
      goal: { name: 'g', taskId: 't1', risk: 'mechanical' },
      boardEntries: [],
    });
    expect(noEvals.verdicts.map((v) => v.lens)).toEqual(['tests', 'git']);
    expect(noEvals.verdicts.every((v) => v.pass === false && v.failClosed === true)).toBe(true);
    expect(noEvals.passed).toBe(false);
  });

  it('prod skeptic absence is fail-closed (dual verdict not achieved)', async () => {
    const res = await runLenses({
      goal: { name: 'p', taskId: 't1', risk: 'prod' },
      boardEntries: [],
      lensEvaluators: {
        tests: () => ({ pass: true, evidence: 't ok', note: 'clean' }),
        deploy: () => ({ pass: true, evidence: 'd ok', note: 'clean' }),
        git: () => ({ pass: true, evidence: 'g ok', note: 'clean' }),
      },
    });
    const skeptics = res.verdicts.filter((v) => v.lens === 'skeptic');
    expect(skeptics).toHaveLength(2);
    for (const v of skeptics) {
      expect(v.pass).toBe(false);
      expect(v.failClosed).toBe(true);
    }
    expect(res.consensus.converged).toBe(false);
    expect(res.passed).toBe(false);
  });

  it('awaits async evaluators and accepts goal.id as the task id', async () => {
    let seenTaskId = null;
    const res = await runLenses({
      goal: { name: 'g', id: 'g-id-1', risk: 'mechanical' },
      boardEntries: [],
      lensEvaluators: {
        tests: async (ctx) => {
          seenTaskId = ctx.taskId;
          await Promise.resolve();
          return { pass: true, evidence: 'async pass', note: 'clean' };
        },
        git: async () => ({ pass: true, evidence: 'async pass', note: 'clean' }),
      },
    });
    expect(seenTaskId).toBe('g-id-1');
    expect(res.taskId).toBe('g-id-1');
    expect(res.passed).toBe(true);
  });
});

describe('DELM-CORE-CARVE-V1 — consensus step', () => {
  it('converges only when every verdict passes and no defects exist', () => {
    expect(consensus([{ lens: 'tests', pass: true }, { lens: 'git', pass: true }])).toEqual({
      converged: true,
      defects: [],
    });

    const failed = consensus([
      { lens: 'tests', pass: true },
      { lens: 'git', pass: false, evidence: 'not staged', note: 'missing stage' },
    ]);
    expect(failed.converged).toBe(false);
    expect(failed.defects).toEqual([
      { lens: 'git', severity: 'major', note: 'missing stage', evidence: 'not staged' },
    ]);

    // Empty / non-array / malformed verdict sets fail closed.
    expect(consensus([]).converged).toBe(false);
    expect(consensus([]).defects).toEqual([]);
    expect(consensus(null).converged).toBe(false);
    expect(consensus(undefined).converged).toBe(false);
    const garbage = consensus([{ lens: 'tests', pass: true }, 'garbage']);
    expect(garbage.converged).toBe(false);
    expect(garbage.defects.some((d) => d.note === 'malformed verdict (non-object)')).toBe(true);

    // Truthy non-boolean pass does not converge.
    expect(consensus([{ lens: 'tests', pass: 'yes' }]).converged).toBe(false);

    // Any additional consolidator defect blocks convergence even if all lenses passed.
    const extra = consensus([{ lens: 'tests', pass: true }], [
      { lens: 'consensus', severity: 'major', note: 'premature all-done', evidence: 'report only' },
    ]);
    expect(extra.converged).toBe(false);
    expect(extra.defects).toHaveLength(1);
    expect(extra.defects[0].note).toBe('premature all-done');
  });
});
