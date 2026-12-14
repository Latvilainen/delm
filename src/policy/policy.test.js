import { describe, it, expect } from 'vitest';

import { VERDICT, POLICY_FIELDS, parsePolicy, evaluatePolicy } from './eval.js';

const NOW = 1_800_000_000_000; // fixed epoch ms — clock injected, never real-time
const FUTURE = NOW + 60_000;
const FAR_FUTURE = 9_999_999_999_999;

function makePolicy(overrides = {}) {
  return {
    scopes: ['decide', 'spend'],
    max_amount_usd: 25,
    max_calls: 10,
    expires_at: FUTURE,
    nonce: 'policy-nonce-1',
    ...overrides,
  };
}

function makeRequest(overrides = {}) {
  return {
    scope: 'decide',
    amount_usd: 1,
    nonce: 'policy-nonce-1',
    ...overrides,
  };
}

function makeContext(overrides = {}) {
  return {
    now: NOW,
    usage: { calls_used: 0, amount_used_usd: 0 },
    ...overrides,
  };
}

function run(policy = makePolicy(), request = makeRequest(), context = makeContext()) {
  return evaluatePolicy(policy, request, context);
}

function expectBlock(result, code) {
  expect(result.verdict).toBe(VERDICT.BLOCK);
  expect(result.allowed).toBe(false);
  expect(result.code).toBe(code);
  expect(typeof result.reason).toBe('string');
  expect(result.reason.length).toBeGreaterThan(0);
}

describe('fail-closed — no policy means no pass', () => {
  it('undefined policy is blocked', () => {
    expectBlock(evaluatePolicy(undefined, makeRequest(), makeContext()), 'NO_POLICY');
  });

  it('null policy is blocked', () => {
    expectBlock(evaluatePolicy(null, makeRequest(), makeContext()), 'NO_POLICY');
  });

  it('empty and whitespace-only string policies are blocked', () => {
    expectBlock(evaluatePolicy('', makeRequest(), makeContext()), 'NO_POLICY');
    expectBlock(evaluatePolicy('   \n\t ', makeRequest(), makeContext()), 'NO_POLICY');
  });

  it('a perfect request never passes without a policy', () => {
    const result = evaluatePolicy(undefined, makeRequest({ amount_usd: 0 }), {
      now: 1,
      usage: { calls_used: 0, amount_used_usd: 0 },
    });
    expect(result.allowed).toBe(false);
    expect(result.verdict).toBe(VERDICT.BLOCK);
  });
});

describe('fail-closed — unparseable policy is blocked', () => {
  it('invalid JSON text is blocked', () => {
    expectBlock(evaluatePolicy('{not json', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy('scopes: [decide]', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
  });

  it('JSON scalars and arrays are not a policy', () => {
    expectBlock(evaluatePolicy('"a string"', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy('42', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy('true', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy('[1,2,3]', makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy([1, 2, 3], makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy(42, makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
    expectBlock(evaluatePolicy(true, makeRequest(), makeContext()), 'UNPARSEABLE_POLICY');
  });

  it('a valid policy serialized as JSON text is parsed and evaluated', () => {
    const result = evaluatePolicy(JSON.stringify(makePolicy()), makeRequest(), makeContext());
    expect(result.verdict).toBe(VERDICT.ALLOW);
    expect(result.allowed).toBe(true);
    expect(result.code).toBe('ALLOW');
  });
});

describe('fail-closed — invalid policy shape is blocked', () => {
  it('an empty object is not a policy', () => {
    expectBlock(evaluatePolicy({}, makeRequest(), makeContext()), 'INVALID_POLICY');
  });

  it('each missing required field blocks', () => {
    for (const field of ['scopes', 'max_amount_usd', 'max_calls', 'expires_at', 'nonce']) {
      const policy = makePolicy();
      delete policy[field];
      expectBlock(evaluatePolicy(policy, makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });

  it('unknown policy fields block', () => {
    expectBlock(evaluatePolicy(makePolicy({ extra: true }), makeRequest(), makeContext()), 'UNKNOWN_POLICY_FIELD');
  });

  it('invalid scopes block', () => {
    for (const scopes of [[], 'decide', ['decide', ''], [1], [null], ['   ']]) {
      expectBlock(evaluatePolicy(makePolicy({ scopes }), makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });

  it('invalid max_amount_usd blocks', () => {
    for (const max_amount_usd of [-1, '25', NaN, Infinity, -Infinity, null, true]) {
      expectBlock(evaluatePolicy(makePolicy({ max_amount_usd }), makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });

  it('invalid max_calls blocks', () => {
    for (const max_calls of [-1, 1.5, '10', NaN, Infinity, null]) {
      expectBlock(evaluatePolicy(makePolicy({ max_calls }), makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });

  it('invalid expires_at blocks', () => {
    for (const expires_at of [0, -1, 'tomorrow', NaN, Infinity, null]) {
      expectBlock(evaluatePolicy(makePolicy({ expires_at }), makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });

  it('invalid nonce blocks', () => {
    const request = makeRequest({ nonce: 'x' });
    for (const nonce of ['', '   ', null, -1, 1.5, NaN, {}]) {
      expectBlock(evaluatePolicy(makePolicy({ nonce }), request, makeContext()), 'INVALID_POLICY');
    }
  });

  it('invalid revoked type blocks', () => {
    for (const revoked of ['yes', 1, null, {}]) {
      expectBlock(evaluatePolicy(makePolicy({ revoked }), makeRequest(), makeContext()), 'INVALID_POLICY');
    }
  });
});

describe('allow path — valid policy + request + context', () => {
  it('in-bounds request is allowed', () => {
    const result = run();
    expect(result.verdict).toBe(VERDICT.ALLOW);
    expect(result.allowed).toBe(true);
    expect(result.code).toBe('ALLOW');
    expect(result.reason).toBeTruthy();
  });

  it('verdict objects are frozen', () => {
    expect(Object.isFrozen(run())).toBe(true);
    expect(Object.isFrozen(run(makePolicy({ revoked: true })))).toBe(true);
  });

  it('any scope in policy.scopes is allowed', () => {
    expect(run(makePolicy(), makeRequest({ scope: 'spend' })).verdict).toBe(VERDICT.ALLOW);
  });

  it('numeric nonce 0 is valid and matched strictly', () => {
    const result = run(
      makePolicy({ nonce: 0 }),
      makeRequest({ nonce: 0 }),
      makeContext(),
    );
    expect(result.verdict).toBe(VERDICT.ALLOW);
  });

  it('revoked: false is allowed; revoked: true is blocked', () => {
    expect(run(makePolicy({ revoked: false })).verdict).toBe(VERDICT.ALLOW);
    expectBlock(run(makePolicy({ revoked: true })), 'REVOKED');
  });

  it('request scope not allowed is blocked', () => {
    expectBlock(run(makePolicy(), makeRequest({ scope: 'verify' })), 'SCOPE_NOT_ALLOWED');
  });

  it('nonce mismatch or missing is blocked', () => {
    expectBlock(run(makePolicy(), makeRequest({ nonce: 'other' })), 'NONCE_MISMATCH');
    expectBlock(run(makePolicy(), makeRequest({ nonce: undefined })), 'NONCE_MISMATCH');
    expectBlock(run(makePolicy(), makeRequest({ nonce: null })), 'NONCE_MISMATCH');
  });

  it('strict nonce equality — string and number never mix', () => {
    expectBlock(run(makePolicy({ nonce: 7 }), makeRequest({ nonce: '7' })), 'NONCE_MISMATCH');
    expectBlock(run(makePolicy({ nonce: '7' }), makeRequest({ nonce: 7 })), 'NONCE_MISMATCH');
  });
});

describe('bounds enforcement', () => {
  it('expiry boundary: now >= expires_at blocks', () => {
    expectBlock(run(makePolicy(), makeRequest(), makeContext({ now: FUTURE })), 'EXPIRED');
    expectBlock(run(makePolicy(), makeRequest(), makeContext({ now: FUTURE + 1 })), 'EXPIRED');
    expect(run(makePolicy(), makeRequest(), makeContext({ now: FUTURE - 1 })).verdict).toBe(VERDICT.ALLOW);
  });

  it('amount ceiling: over max blocks, exact max allows', () => {
    expectBlock(run(makePolicy(), makeRequest({ amount_usd: 25.01 })), 'AMOUNT_EXCEEDED');
    expect(run(makePolicy(), makeRequest({ amount_usd: 25 })).verdict).toBe(VERDICT.ALLOW);
  });

  it('amount ceiling includes prior usage', () => {
    const usage = { calls_used: 1, amount_used_usd: 24 };
    expect(run(makePolicy(), makeRequest({ amount_usd: 1 }), makeContext({ usage })).verdict).toBe(VERDICT.ALLOW);
    expectBlock(
      run(makePolicy(), makeRequest({ amount_usd: 1.01 }), makeContext({ usage })),
      'AMOUNT_EXCEEDED',
    );
    expectBlock(
      run(makePolicy(), makeRequest({ amount_usd: 0 }), makeContext({
        usage: { calls_used: 1, amount_used_usd: 25.01 },
      })),
      'AMOUNT_EXCEEDED',
    );
  });

  it('call ceiling: exhausted max_calls blocks', () => {
    const usage = { calls_used: 10, amount_used_usd: 0 };
    expectBlock(run(makePolicy(), makeRequest(), makeContext({ usage })), 'CALLS_EXCEEDED');
    expect(run(makePolicy(), makeRequest(), makeContext({
      usage: { calls_used: 9, amount_used_usd: 0 },
    })).verdict).toBe(VERDICT.ALLOW);
  });

  it('max_calls: 0 blocks the first call', () => {
    expectBlock(run(makePolicy({ max_calls: 0 }), makeRequest({ amount_usd: 0 })), 'CALLS_EXCEEDED');
  });

  it('zero-amount requests are allowed within scope', () => {
    expect(run(makePolicy(), makeRequest({ amount_usd: 0 })).verdict).toBe(VERDICT.ALLOW);
  });
});

describe('request validation', () => {
  it('non-object requests block', () => {
    for (const request of [undefined, null, [], 'req', 42, true]) {
      expectBlock(evaluatePolicy(makePolicy(), request, makeContext()), 'INVALID_REQUEST');
    }
  });

  it('invalid scope blocks', () => {
    for (const scope of [undefined, null, '', '   ', 5, {}]) {
      expectBlock(evaluatePolicy(makePolicy(), makeRequest({ scope }), makeContext()), 'INVALID_REQUEST');
    }
  });

  it('invalid amount_usd blocks', () => {
    for (const amount_usd of [undefined, null, -1, NaN, Infinity, '1', true]) {
      expectBlock(evaluatePolicy(makePolicy(), makeRequest({ amount_usd }), makeContext()), 'INVALID_REQUEST');
    }
  });
});

describe('context validation', () => {
  it('non-object context blocks', () => {
    for (const context of [[], 'ctx', 42, true]) {
      expectBlock(evaluatePolicy(makePolicy(), makeRequest(), context), 'INVALID_CONTEXT');
    }
  });

  it('unknown context field blocks', () => {
    expectBlock(
      evaluatePolicy(makePolicy(), makeRequest(), { now: NOW, extra: 1 }),
      'INVALID_CONTEXT',
    );
  });

  it('invalid clock blocks', () => {
    for (const now of [NaN, Infinity, 'now', null, {}]) {
      expectBlock(evaluatePolicy(makePolicy(), makeRequest(), { now }), 'INVALID_CONTEXT');
    }
  });

  it('invalid usage counters block', () => {
    for (const usage of [
      null,
      'usage',
      42,
      { calls_used: 1 },
      { amount_used_usd: 1 },
      { calls_used: -1, amount_used_usd: 0 },
      { calls_used: 1.5, amount_used_usd: 0 },
      { calls_used: '1', amount_used_usd: 0 },
      { calls_used: 0, amount_used_usd: -1 },
      { calls_used: 0, amount_used_usd: NaN },
      { calls_used: 0, amount_used_usd: Infinity },
      { calls_used: 0, amount_used_usd: 0, extra: 1 },
    ]) {
      expectBlock(evaluatePolicy(makePolicy(), makeRequest(), { now: NOW, usage }), 'INVALID_CONTEXT');
    }
  });

  it('omitted context defaults the clock and zero usage', () => {
    const policy = makePolicy({ expires_at: FAR_FUTURE });
    expect(evaluatePolicy(policy, makeRequest(), undefined).verdict).toBe(VERDICT.ALLOW);
    expect(evaluatePolicy(policy, makeRequest(), { now: NOW }).verdict).toBe(VERDICT.ALLOW);
  });
});

describe('fail-closed on internal errors', () => {
  it('a policy getter that throws is caught and blocked (EVAL_ERROR)', () => {
    const hostile = { ...makePolicy() };
    Object.defineProperty(hostile, 'scopes', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const result = evaluatePolicy(hostile, makeRequest(), makeContext());
    expectBlock(result, 'EVAL_ERROR');
    expect(result.reason).toContain('boom');
  });

  it('a request getter that throws is caught and blocked (EVAL_ERROR)', () => {
    const hostile = { scope: 'decide', nonce: 'policy-nonce-1' };
    Object.defineProperty(hostile, 'amount_usd', {
      enumerable: true,
      get() {
        throw new Error('hostile request');
      },
    });
    expectBlock(evaluatePolicy(makePolicy(), hostile, makeContext()), 'EVAL_ERROR');
  });
});

describe('module contract', () => {
  it('exposes the frozen field set and verdict constants', () => {
    expect(POLICY_FIELDS).toEqual(['scopes', 'max_amount_usd', 'max_calls', 'expires_at', 'nonce', 'revoked']);
    expect(VERDICT).toEqual({ ALLOW: 'allow', BLOCK: 'block' });
    expect(Object.isFrozen(POLICY_FIELDS)).toBe(true);
    expect(Object.isFrozen(VERDICT)).toBe(true);
  });

  it('parsePolicy normalizes a valid policy and defaults revoked to false', () => {
    const parsed = parsePolicy(makePolicy());
    expect(parsed.ok).toBe(true);
    expect(parsed.policy.revoked).toBe(false);
    expect(Object.isFrozen(parsed.policy)).toBe(true);
    expect(Object.isFrozen(parsed.policy.scopes)).toBe(true);
  });

  it('parsePolicy reports failures with ok:false and a code', () => {
    expect(parsePolicy(undefined)).toMatchObject({ ok: false, code: 'NO_POLICY' });
    expect(parsePolicy('{oops')).toMatchObject({ ok: false, code: 'UNPARSEABLE_POLICY' });
    expect(parsePolicy({})).toMatchObject({ ok: false, code: 'INVALID_POLICY' });
    expect(parsePolicy(makePolicy({ extra: 1 }))).toMatchObject({ ok: false, code: 'UNKNOWN_POLICY_FIELD' });
  });
});
