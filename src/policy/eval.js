// POLICY-EVAL-V0 — minimal fail-closed policy evaluator stub (DESIGN STUB).
//
// This module decides ONE question, per request: does this request fall
// inside the bounds of the presented policy? It is not an authority and holds
// no authority: it never signs, never holds keys, never moves money, and
// never talks to a network or a chain. The signer is external and arrives
// with v2 (see docs/DELM_OSS_POLICY_SKETCH_2026-12-14.md).
//
// SAGE-FIN discipline is the headline default: anything we cannot positively
// verify is BLOCKED. No policy -> no pass. Unparseable policy -> blocked.
// Malformed request, unknown policy field, bad usage counters, expiry,
// revocation, nonce mismatch, scope or budget overflow -> blocked. The only
// path to an allow verdict is a fully validated policy + request + context.
//
// The policy field set mirrors the Axol/Xochi mandate envelope as a plain
// JSON field-set mapping (scopes, max_amount_usd, max_calls, expires_at,
// nonce; optionally revoked). It is deliberately NOT a typed struct or any
// cryptographic signing format — typed signing formats are chain-bound by
// design (domain separators), and this package's anti-scope forbids chain
// dependency.
//
// Stateless by construction: per-request evaluation takes caller-supplied
// usage counters (context.usage) and a caller-supplied clock (context.now).
// The authoritative counters live in the spend ledger (src/spend/) and, in
// v2, at the external signer boundary.

export const VERDICT = Object.freeze({ ALLOW: 'allow', BLOCK: 'block' });

export const POLICY_FIELDS = Object.freeze([
  'scopes',
  'max_amount_usd',
  'max_calls',
  'expires_at',
  'nonce',
  'revoked',
]);

const REQUIRED_POLICY_FIELDS = Object.freeze([
  'scopes',
  'max_amount_usd',
  'max_calls',
  'expires_at',
  'nonce',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidNonce(value) {
  return isNonEmptyString(value) || (typeof value === 'number' && Number.isInteger(value) && value >= 0);
}

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function verdictOf(verdict, code, reason) {
  return Object.freeze({ verdict, allowed: verdict === VERDICT.ALLOW, code, reason });
}

function allow() {
  return verdictOf(VERDICT.ALLOW, 'ALLOW', 'request is inside the presented policy');
}

function block(code, reason) {
  return verdictOf(VERDICT.BLOCK, code, reason);
}

function policyError(code, reason) {
  return { ok: false, code, reason };
}

export function parsePolicy(policyInput) {
  if (policyInput === undefined || policyInput === null) {
    return policyError('NO_POLICY', 'no policy supplied');
  }

  let parsed = policyInput;
  if (typeof policyInput === 'string') {
    if (policyInput.trim().length === 0) {
      return policyError('NO_POLICY', 'empty policy');
    }
    try {
      parsed = JSON.parse(policyInput);
    } catch {
      return policyError('UNPARSEABLE_POLICY', 'policy is not valid JSON');
    }
  }

  if (!isPlainObject(parsed)) {
    return policyError('UNPARSEABLE_POLICY', 'policy must be a plain object');
  }

  for (const key of Object.keys(parsed)) {
    if (!POLICY_FIELDS.includes(key)) {
      return policyError('UNKNOWN_POLICY_FIELD', `unknown policy field: ${key}`);
    }
  }
  for (const required of REQUIRED_POLICY_FIELDS) {
    if (!Object.hasOwn(parsed, required)) {
      return policyError('INVALID_POLICY', `missing policy field: ${required}`);
    }
  }

  const { scopes, max_amount_usd, max_calls, expires_at, nonce } = parsed;

  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(isNonEmptyString)) {
    return policyError('INVALID_POLICY', 'scopes must be a non-empty array of non-empty strings');
  }
  if (!isFiniteNonNegative(max_amount_usd)) {
    return policyError('INVALID_POLICY', 'max_amount_usd must be a finite number >= 0');
  }
  if (typeof max_calls !== 'number' || !Number.isInteger(max_calls) || max_calls < 0) {
    return policyError('INVALID_POLICY', 'max_calls must be an integer >= 0');
  }
  if (typeof expires_at !== 'number' || !Number.isFinite(expires_at) || expires_at <= 0) {
    return policyError('INVALID_POLICY', 'expires_at must be a positive epoch-ms number');
  }
  if (!isValidNonce(nonce)) {
    return policyError('INVALID_POLICY', 'nonce must be a non-empty string or an integer >= 0');
  }
  if (Object.hasOwn(parsed, 'revoked') && typeof parsed.revoked !== 'boolean') {
    return policyError('INVALID_POLICY', 'revoked must be a boolean');
  }

  return {
    ok: true,
    policy: Object.freeze({
      scopes: Object.freeze([...scopes]),
      max_amount_usd,
      max_calls,
      expires_at,
      nonce,
      revoked: parsed.revoked === true,
    }),
  };
}

function validateRequest(requestInput) {
  if (!isPlainObject(requestInput)) {
    return { ok: false, code: 'INVALID_REQUEST', reason: 'request must be a plain object' };
  }
  if (!isNonEmptyString(requestInput.scope)) {
    return { ok: false, code: 'INVALID_REQUEST', reason: 'request.scope must be a non-empty string' };
  }
  if (!isFiniteNonNegative(requestInput.amount_usd)) {
    return { ok: false, code: 'INVALID_REQUEST', reason: 'request.amount_usd must be a finite number >= 0' };
  }
  if (requestInput.nonce === undefined || requestInput.nonce === null) {
    return { ok: false, code: 'NONCE_MISMATCH', reason: 'request carries no nonce' };
  }
  return {
    ok: true,
    request: {
      scope: requestInput.scope,
      amount_usd: requestInput.amount_usd,
      nonce: requestInput.nonce,
    },
  };
}

function validateContext(contextInput) {
  const ctx = contextInput === undefined || contextInput === null ? {} : contextInput;
  if (!isPlainObject(ctx)) {
    return { ok: false, reason: 'context must be a plain object' };
  }
  for (const key of Object.keys(ctx)) {
    if (key !== 'now' && key !== 'usage') {
      return { ok: false, reason: `unknown context field: ${key}` };
    }
  }

  let now = Date.now();
  if (Object.hasOwn(ctx, 'now')) {
    if (typeof ctx.now !== 'number' || !Number.isFinite(ctx.now)) {
      return { ok: false, reason: 'context.now must be a finite epoch-ms number' };
    }
    now = ctx.now;
  }

  let usage = { calls_used: 0, amount_used_usd: 0 };
  if (Object.hasOwn(ctx, 'usage')) {
    const raw = ctx.usage;
    if (!isPlainObject(raw)) {
      return { ok: false, reason: 'context.usage must be a plain object' };
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'calls_used' && key !== 'amount_used_usd') {
        return { ok: false, reason: `unknown usage field: ${key}` };
      }
    }
    if (typeof raw.calls_used !== 'number' || !Number.isInteger(raw.calls_used) || raw.calls_used < 0) {
      return { ok: false, reason: 'usage.calls_used must be an integer >= 0' };
    }
    if (!isFiniteNonNegative(raw.amount_used_usd)) {
      return { ok: false, reason: 'usage.amount_used_usd must be a finite number >= 0' };
    }
    usage = { calls_used: raw.calls_used, amount_used_usd: raw.amount_used_usd };
  }

  return { ok: true, now, usage };
}

function evaluate(policyInput, requestInput, contextInput) {
  const parsed = parsePolicy(policyInput);
  if (!parsed.ok) return block(parsed.code, parsed.reason);
  const policy = parsed.policy;

  const req = validateRequest(requestInput);
  if (!req.ok) return block(req.code, req.reason);
  const request = req.request;

  const ctx = validateContext(contextInput);
  if (!ctx.ok) return block('INVALID_CONTEXT', ctx.reason);
  const { now, usage } = ctx;

  if (policy.revoked) return block('REVOKED', 'policy is revoked');
  if (now >= policy.expires_at) return block('EXPIRED', 'policy has expired');
  if (request.nonce !== policy.nonce) {
    return block('NONCE_MISMATCH', 'request nonce does not match the policy nonce');
  }
  if (!policy.scopes.includes(request.scope)) {
    return block('SCOPE_NOT_ALLOWED', `scope not allowed by policy: ${request.scope}`);
  }
  if (usage.amount_used_usd + request.amount_usd > policy.max_amount_usd) {
    return block('AMOUNT_EXCEEDED', 'request amount would exceed max_amount_usd');
  }
  if (usage.calls_used + 1 > policy.max_calls) {
    return block('CALLS_EXCEEDED', 'request would exceed max_calls');
  }
  return allow();
}

export function evaluatePolicy(policyInput, requestInput, contextInput) {
  try {
    return evaluate(policyInput, requestInput, contextInput);
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : 'unknown error';
    return block('EVAL_ERROR', `policy evaluation failed closed: ${message}`);
  }
}
