#!/usr/bin/env bash
# check-brand-invisible.sh — brand-invisibility gate for the delm repo.
#
# Contract:
#   bash check-brand-invisible.sh [target-dir]   exit 0 = clean; exit 1 = forbidden strings found (each hit listed); exit 2 = bad target
#   bash check-brand-invisible.sh --self-test    exit 0 = the gate bites (planted fixture caught AND a clean dir passes); exit 1 = gate failed
#
# Scans *.js *.ts *.md *.json *.sh under target-dir (default "."), excluding
# node_modules/, .git/, .claude/ (harness state) and this script itself (it
# must carry the patterns it greps for).
set -u

GATE_BASENAME="check-brand-invisible.sh"

# Forbidden origin-platform brand strings, case-insensitive:
RE_WORD='\bvibe\b'          # the brand word, standalone only ("vibes"/"vibration" are not the brand)
RE_DOMAIN='vibe\.airforce'  # the origin platform's domain
RE_NAME='vibeai'            # the origin project/package name

scan() {
  _target="$1"
  if [ ! -d "$_target" ]; then
    echo "BRAND-GATE: target is not a directory: $_target" >&2
    return 2
  fi
  _files=0
  _bad=0
  while IFS= read -r -d '' _f; do
    case "$(basename "$_f")" in "$GATE_BASENAME") continue ;; esac
    _files=$((_files + 1))
    _out=$(grep -HnEi -e "$RE_WORD" -e "$RE_DOMAIN" -e "$RE_NAME" -- "$_f" 2>/dev/null)
    if [ -n "$_out" ]; then
      if [ "$_bad" -eq 0 ]; then
        echo "BRAND-GATE: FORBIDDEN BRAND STRINGS FOUND:"
      fi
      printf '%s\n' "$_out"
      _bad=$((_bad + 1))
    fi
  done < <(find "$_target" \( -name node_modules -o -name .git -o -name .claude \) -prune \
             -o -type f \( -name '*.js' -o -name '*.ts' -o -name '*.md' \
                          -o -name '*.json' -o -name '*.sh' \) -print0)
  if [ "$_bad" -gt 0 ]; then
    echo "BRAND-GATE: FAILED — $_bad file(s) carry forbidden strings. Remove them before commit/CI."
    return 1
  fi
  echo "BRAND-GATE: CLEAN — $_files file(s) scanned, no forbidden brand strings."
  return 0
}

self_test() {
  _rc=0
  _t1=$(mktemp -d 2>/dev/null) || { echo "SELF-TEST: mktemp failed" >&2; return 1; }
  _t2=$(mktemp -d 2>/dev/null) || { rm -rf "$_t1"; echo "SELF-TEST: mktemp failed" >&2; return 1; }
  printf 'fixture line carrying the VIBE brand string\n' > "$_t1/fixture.js"
  printf 'clean line, nothing forbidden here\n' > "$_t1/clean.md"
  printf 'clean tree file\n' > "$_t2/ok.ts"
  if bash "$0" "$_t1" >/dev/null 2>&1; then
    echo "SELF-TEST: FAIL — gate did NOT catch the planted brand string."
    _rc=1
  else
    echo "SELF-TEST: bite confirmed — planted fixture caught (scanner exited non-zero)."
  fi
  if [ "$_rc" -eq 0 ]; then
    if bash "$0" "$_t2" >/dev/null 2>&1; then
      echo "SELF-TEST: negative control confirmed — clean directory passes."
    else
      echo "SELF-TEST: FAIL — gate flagged a CLEAN directory."
      _rc=1
    fi
  fi
  rm -rf "$_t1" "$_t2"
  [ "$_rc" -eq 0 ] && echo "SELF-TEST: OK — gate bites on planted strings, passes clean trees."
  return "$_rc"
}

main() {
  if [ "${1:-}" = "--self-test" ]; then
    self_test
    return $?
  fi
  scan "${1:-.}"
}

main "$@"
