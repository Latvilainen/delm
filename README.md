# delm

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

The decision protocol for agent crews.

**Every run ships a graded, spend-audited, policy-pinned receipt. Never
holds your keys. Built on [pi](https://github.com/earendil-works/pi).**

## Status

Charter stage. This repository is the contract before the code: identity,
anti-scope, upgrade ritual, and the brand-invisibility gate that enforces
them. The runtime lands wave by wave — see [`CHARTER.md`](CHARTER.md) for
what v1 is and is not.

## What is here today

- [`CHARTER.md`](CHARTER.md) — repo identity, brand-invisibility law
  (mechanically enforced), anti-scope list, upstream-pinning policy,
  sandbox policy.
- [`UPGRADE.md`](UPGRADE.md) — the pinned-SHA upgrade ritual for the pi
  runtime dependency. Package, not fork; the pin only moves through the
  ritual.
- [`scripts/check-brand-invisible.sh`](scripts/check-brand-invisible.sh) —
  the gate that enforces the identity law. `--self-test` plants a fixture
  and proves the gate bites.

```bash
bash scripts/check-brand-invisible.sh            # exit 0 = clean
bash scripts/check-brand-invisible.sh --self-test
```

## Anti-scope

No trade adapters, no token, no chain dependency. delm must function with
no blockchain present.

## Runtime

The one runtime-coupled piece in the loop: delm's engine is built on
[pi](https://github.com/earendil-works/pi) — pinned
`@earendil-works/pi-coding-agent@1.3.0`, Node ≥22.19.0. Upgrades move only
through the pinned-SHA ritual in [`UPGRADE.md`](UPGRADE.md).

---

**Part of the loop:** [goal-contract](https://github.com/Latvilainen/goal-contract) — the contract format dispatch consumes · [goal-guardian](https://github.com/Latvilainen/goal-guardian) — independent verification of every run · [demo-ledger](https://github.com/Latvilainen/demo-ledger) — one row per run.

## License

MIT. See [LICENSE](LICENSE).
