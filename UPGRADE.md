# DeLM OSS Upgrade Sketch — pinned-SHA upgrade ritual (2026-10-11)

How `delm` upgrades its runtime dependency on `earendil-works/pi`. Policy source:
`DELM_OSS_CHARTER_2026-10-11.md` §4 (package-not-fork; the pin only moves through this ritual).
The delm repo carries this document verbatim as `UPGRADE.md` — it is written brand-neutral on
purpose so the copy stays clean under the brand gate.

Current verified pin (capability probe, 2026-10-16): `@earendil-works/pi-coding-agent@1.3.0`
(bin `pi`; engines node>=22.19.0; MIT).

## The ritual (in order; never skipped, never reordered)

1. **Check the upstream changelog.** Read `github.com/earendil-works/pi` releases/commits since the
   currently pinned SHA/version. Flag anything touching protocol receipt fields, spend-audit hooks,
   policy pins, or the engine API surface delm consumes.
2. **Scratch-install at the new SHA.** `mktemp -d`, install the new pi version into the scratch dir,
   and boot the delm engine against it. Scratch = throwaway. Never upgrade in place first; never
   flip the pin before the scratch probe passes.
3. **Run the compat probe.** delm's compat/smoke suite against the scratch install: protocol
   receipts still emitted with the expected fields, spend-audit hooks still fire, policy pins still
   resolve, brand gate still clean. Any drift = the upgrade STOPS here and the pin stays.
4. **Flip the pin in package config.** `package.json`: move pi from the old pinned version to the
   new one and update the peer range in the same change (pin + peer range always move together).
5. **CI green.** The full CI pass — including the brand-invisibility gate — must be green on the
   pin flip before it merges.
6. **Commit the flip alone.** The pin flip is its own single-concern commit
   (`chore: pin pi <version>`) — never mixed with feature work — so rollback is exactly one
   `git revert`.

## Rollback

`git revert` the pin-flip commit. The previous pinned version stays installable
(registry-published versions are immutable). Never roll a broken pin forward on a dirty tree.

## Why this exists (the incident class)

Launch-time fetches from a moving upstream — install scripts or checkouts pinned to `main` — break
every fresh install platform-wide the moment upstream ships a breaking change. The origin system
absorbed two full outages of this class before adopting scratch-install-before-flip.
Package-not-fork + a pinned SHA + a scratch probe at the new SHA is the invariant that prevents
the third.
