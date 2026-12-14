#!/usr/bin/env bash
# pi-compat-probe.sh — compat probe for the pinned pi peer dependency.
#
# Contract:
#   bash scripts/pi-compat-probe.sh   exit 0 = pass; exit 1 = pin mismatch or
#                                     probe failure.
#
# Checks:
#   1. package.json peerDependencies["@earendil-works/pi-coding-agent"] equals
#      the charter pin (CHARTER_PIN below).
#   2. package.json carries the pi package manifest: keyword "pi-package" and
#      a "pi" object.
#   3. Probes the pinned pi version: if the package is installed locally
#      (node_modules/@earendil-works/pi-coding-agent), its version must equal
#      the pin; otherwise probes the registry with `npm view` and requires the
#      exact pinned version to exist.
#
# Offline environments may set PI_COMPAT_PROBE_OFFLINE=1 to skip ONLY the
# registry probe (the pin + manifest checks always run); default is fail-closed.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/package.json"
PI_NAME="@earendil-works/pi-coding-agent"
CHARTER_PIN="1.3.0"

fail() {
  echo "PI-COMPAT: FAIL — $*" >&2
  exit 1
}

[ -f "$PKG" ] || fail "missing $PKG"
command -v node >/dev/null 2>&1 || fail "node not found on PATH"

read_pin() {
  node -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const peer = pkg.peerDependencies && pkg.peerDependencies[process.argv[2]];
    const keywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
    const hasPiManifest = !!pkg.pi && typeof pkg.pi === "object" && !Array.isArray(pkg.pi);
    process.stdout.write(JSON.stringify({
      peer: peer === undefined ? null : String(peer),
      piPackageKeyword: keywords.includes("pi-package"),
      hasPiManifest,
    }));
  ' "$PKG" "$PI_NAME"
}

META="$(read_pin)" || fail "could not read $PKG"
PEER_PIN="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).peer || ""))' "$META")"
HAS_KEYWORD="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).piPackageKeyword))' "$META")"
HAS_MANIFEST="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).hasPiManifest))' "$META")"

[ -n "$PEER_PIN" ] || fail "peerDependencies[$PI_NAME] is missing in package.json"
[ "$PEER_PIN" = "$CHARTER_PIN" ] || fail "peer pin '$PEER_PIN' does not match the charter pin '$CHARTER_PIN'"
[ "$HAS_KEYWORD" = "true" ] || fail 'package.json keywords must include "pi-package"'
[ "$HAS_MANIFEST" = "true" ] || fail 'package.json must carry a "pi" manifest object'
echo "PI-COMPAT: pin declared — $PI_NAME@$PEER_PIN (charter pin $CHARTER_PIN); pi-package keyword + pi manifest present"

LOCAL_PKG="$ROOT/node_modules/$PI_NAME/package.json"
if [ -f "$LOCAL_PKG" ]; then
  LOCAL_VERSION="$(node -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(pkg.version || ""));
  ' "$LOCAL_PKG")"
  [ "$LOCAL_VERSION" = "$CHARTER_PIN" ] || fail "local pi install version '$LOCAL_VERSION' != charter pin '$CHARTER_PIN'"
  echo "PI-COMPAT: PASS — local probe: installed $PI_NAME@$LOCAL_VERSION matches the pin"
  exit 0
fi

if [ "${PI_COMPAT_PROBE_OFFLINE:-0}" = "1" ]; then
  echo "PI-COMPAT: PASS — offline mode: pin + manifest verified; registry probe skipped (PI_COMPAT_PROBE_OFFLINE=1)"
  exit 0
fi

if ! command -v npm >/dev/null 2>&1; then
  fail "npm not found on PATH and no local pi install to probe (set PI_COMPAT_PROBE_OFFLINE=1 to skip the registry probe)"
fi

if command -v timeout >/dev/null 2>&1; then
  VIEW_OUT="$(timeout 60 npm view "${PI_NAME}@${CHARTER_PIN}" version 2>/dev/null)"
else
  VIEW_OUT="$(npm view "${PI_NAME}@${CHARTER_PIN}" version 2>/dev/null)"
fi
VIEW_RC=$?
if [ "$VIEW_RC" -ne 0 ]; then
  fail "registry probe failed for $PI_NAME@$CHARTER_PIN (npm view exit $VIEW_RC; set PI_COMPAT_PROBE_OFFLINE=1 to skip the registry probe)"
fi

# npm view may print a one-line quoted value; take the last non-empty line.
VIEW_VERSION="$(printf '%s\n' "$VIEW_OUT" | tr -d '"' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+' | tail -n 1)"
[ "$VIEW_VERSION" = "$CHARTER_PIN" ] || fail "registry probe returned '$VIEW_VERSION' for $PI_NAME@$CHARTER_PIN (expected '$CHARTER_PIN')"
echo "PI-COMPAT: PASS — registry probe: $PI_NAME@$VIEW_VERSION exists and matches the charter pin"
exit 0
