# delm — project charter

**Identity line:** "delm — the decision protocol for agent crews. Every run ships a graded,
spend-audited, policy-pinned receipt. Never holds your keys. Built on pi."

Product: the DeLM-protocol decision/orchestration layer for agent crews, built on
earendil-works/pi. The DeLM protocol is MIT (arXiv 2606.10662); the runtime is
github.com/earendil-works/pi.

## 1. Repo identity

- Repo name: `delm`; npm package: `delm-wave` (the bare name is squatted on npm by a dead package;
  `delm-wave`, `delm-core`, `delm-protocol` were verified free at charter time).
- License: MIT; the provenance sign-off noting derivation from a private production system lives
  in [PROVENANCE.md](PROVENANCE.md) — unnamed by design (see §2).
- Brand law: delm owns its brand outright. It never references its origin platform, its domains, or
  any sibling internal products — in code, docs, copy, or commit history.
- This repository is its own git repo. Publication to a public forge is a separate, explicit owner
  decision.

## 2. Brand-invisibility law

This repository never names its origin platform. Enforcement is mechanical, not aspirational:

- `scripts/check-brand-invisible.sh` scans `.js/.ts/.md/.json/.sh` (excluding `node_modules/`,
  `.git/`, and the gate script itself, which must carry the pattern literals) for the origin
  platform's brand strings, case-insensitive.
- Gate contract: `bash scripts/check-brand-invisible.sh [target-dir]` exits 0 = clean, 1 = hits
  found (each listed), 2 = bad target. `bash scripts/check-brand-invisible.sh --self-test` plants a
  fixture in a temp dir and proves the gate bites (exit 0 = caught; exit 1 = gate failed).
- The gate runs in CI from commit one, and ran clean against the initial commit.
- This charter is written brand-invisibly on purpose: a document that named the origin would fail
  its own gate.

## 3. Anti-scope list

Excluded now, and unless a future charter revision says otherwise:

1. No trade adapters in v1 — no broker/exchange/DEX execution paths of any kind.
2. No token — none, in any form.
3. No chain dependency — delm must function with no blockchain present.
4. No origin-platform references in-repo (the §2 law, restated as scope).
5. Origin-system internal tooling — launchpad-sniping code and everything adjacent to it — is
   excluded forever. It never migrates into delm, in any form.

## 4. Upstream-pinning policy vs earendil-works/pi

- Package-not-fork: pi is a pinned peer dependency, never a vendored moving checkout. delm does not
  fork pi and never fetches it from a moving ref at install or launch time.
- The package config carries a pinned version + peer range for pi. Current verified pin:
  `@earendil-works/pi-coding-agent@1.3.0` (bin `pi`; engines node>=22.19.0; MIT).
- Upgrade = scratch-install test at the new SHA before flipping the pin — see `UPGRADE.md`. Never
  flip a pin that has not been scratch-installed and probed: launch-time fetches from a moving
  upstream break every fresh install the moment upstream ships a breaking change.

## 5. Sandbox policy

- v1: no sandbox requirement — delm runs wherever pi runs.
- v2 design target: a `require_sandbox:true` policy gate — live-money actions refuse to run outside
  a detected sandbox envelope (e.g. OpenShell/Docker).
- Contingent on the capability probe's finding #6 (workers spawning inside a sandbox boundary).
  This charter records the contingency; it never promises a date. Design the gate now, enable it
  only when the probe confirms the capability.
