// SPEND-GUARD-V1 — verify-lens tier policy.
//
// The verify battery must never multiply API spend silently: lenses run at
// the light tier by default, and heavier tiers are only entered when a
// caller explicitly opts in. Unknown tiers are rejected (fail closed) rather
// than coerced to a cheaper or costlier tier.

export const DEFAULT_LENS_TIER = 'light';

export const LENS_TIERS = Object.freeze(['light', 'standard', 'full']);

export function resolveLensTier(tier) {
  if (tier === undefined || tier === null) return DEFAULT_LENS_TIER;
  if (typeof tier !== 'string' || !LENS_TIERS.includes(tier)) {
    throw new Error(`unknown lens tier: ${String(tier)} (allowed: ${LENS_TIERS.join(', ')})`);
  }
  return tier;
}

export function isDefaultLensTier(tier) {
  return resolveLensTier(tier) === DEFAULT_LENS_TIER;
}
