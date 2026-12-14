// SPEND-GUARD-V1 — public API barrel.
//
// One atomic API-spend primitive: ledger (reserve -> record -> release in a
// single locked check-and-record transaction), SpendGate choke point, and
// the light-default verify-lens tier policy.

export {
  SpendLedger,
  createLedger,
  LedgerError,
  LedgerLockTimeoutError,
  DEFAULT_TTL_MS,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_LOCK_WAIT_MS,
  DEFAULT_POLL_MS,
  DEFAULT_HEARTBEAT_MS,
} from './ledger.js';

export { SpendGate, SpendError, SpendDeniedError } from './gate.js';

export { DEFAULT_LENS_TIER, LENS_TIERS, resolveLensTier, isDefaultLensTier } from './lens-tier.js';
