#!/usr/bin/env bash
# Fails if the repo (tracked + staged + untracked-not-ignored files) contains anything that must stay private.
#
# Denylist lookup (first match wins):
#   1. public-guard.denylist next to this script (e.g. .githooks/public-guard.denylist when the guard lives in .githooks/)
#   2. .github/scripts/public-guard.denylist (next to the CI scripts, kept as a fallback)
#   3. .githooks/public-guard.denylist at the repo root
# public-guard.public-words (next to this script) holds generic secret shapes and machine paths; it is checked on every
# run. The private denylist is left out of the public copy, so there the guard runs the public list only and says so.
# If no denylist is found and PUBLIC_GUARD_REQUIRE_DENYLIST=1 (set by the pre-commit hook: commits happen only in the
# private repository), or a word list holds no patterns, the guard FAILS (exit 2). It never skips the word check silently.
set -uo pipefail
root="$(git rev-parse --show-toplevel)" || exit 2
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
cd "$root"
root_real="$(pwd -P)"

deny=""
for cand in "$script_dir/public-guard.denylist" "$root_real/.github/scripts/public-guard.denylist" "$root_real/.githooks/public-guard.denylist"; do
  if [ -f "$cand" ]; then deny="$cand"; break; fi
done
public_words="$script_dir/public-guard.public-words"
if [ ! -f "$public_words" ]; then
  echo "public-guard: ERROR public word list $public_words is missing. Refusing to pass without a word check." >&2
  exit 2
fi
public_patterns=$(grep -vE '^[[:space:]]*(#|$)' "$public_words" || true)
if [ -z "$public_patterns" ]; then
  echo "public-guard: ERROR public word list $public_words has no patterns." >&2
  exit 2
fi
mode="private"
if [ -z "$deny" ]; then
  if [ "${PUBLIC_GUARD_REQUIRE_DENYLIST:-0}" = "1" ]; then
    echo "public-guard: ERROR no denylist found. Looked for:" >&2
    printf '%s\n' "$script_dir/public-guard.denylist" "$root_real/.github/scripts/public-guard.denylist" "$root_real/.githooks/public-guard.denylist" \
      | awk '!seen[$0]++ { print "public-guard:   " $0 }' >&2
    echo "public-guard: put public-guard.denylist next to public-guard.sh. Refusing to pass without the private-word check." >&2
    exit 2
  fi
  mode="public"
  echo "public-guard: no private denylist (public copy): checking file types, keys and the public word list only."
  patterns="$public_patterns"
else
  patterns=$(grep -vE '^[[:space:]]*(#|$)' "$deny" || true)
  if [ -z "$patterns" ]; then
    echo "public-guard: ERROR denylist $deny has no patterns. Seed it with the project's private words." >&2
    exit 2
  fi
  patterns="$patterns
$public_patterns"
fi
# Exact public 32-byte values (public-guard.allowlist next to the denylist); optional, an absent file allows nothing.
list_dir="$(dirname "${deny:-$public_words}")"
allow="$list_dir/public-guard.allowlist"
[ -f "$allow" ] || allow=""
# Repo-relative path of the denylist (empty if it sits outside the repo), so it is not scanned for its own words.
# Exact-path exceptions (public-guard.exempt next to the denylist), approved by the owner one by one. Each line:
# "<repo path> <check>" where <check> is "filetype" or one denylist pattern exactly as written there. Exact paths only,
# no globs: an exception excuses that one file from that one check, every other check still runs on it.
exempt="$list_dir/public-guard.exempt"
[ -f "$exempt" ] || exempt=""
is_exempt(){ [ -n "$exempt" ] && grep -vE '^[[:space:]]*(#|$)' "$exempt" | grep -qxF -- "$1 $2"; }
deny_rel=""
case "$deny" in "$root_real"/*) deny_rel="${deny#"$root_real"/}";; esac
exempt_rel=""   # the exception file names denylist words, so it is not scanned for them either
case "$exempt" in "$root_real"/*) exempt_rel="${exempt#"$root_real"/}";; esac
public_rel=""   # the public word list holds the patterns themselves
case "$public_words" in "$root_real"/*) public_rel="${public_words#"$root_real"/}";; esac

hits=0
flag(){ echo "public-guard: $1"; hits=$((hits+1)); }

files=$(git ls-files -co --exclude-standard | grep -v '^contracts/lib/' || true)   # vendored upstream libraries (see contracts/lib/VERSIONS.md)
while IFS= read -r f; do
  [ -z "$f" ] && continue
  case "$f" in
    *.pdf|*.mp4|*.mov|*.docx|*.key|*.pem) is_exempt "$f" filetype || flag "$f: private file type";;
    docs/*|*/docs/*|plans/*|*/plans/*|todos/*|*/todos/*|*RESUME*|*STATUS.md) flag "$f: private path";;
    .env.example|*/.env.example) ;;
    .env|.env.*|*/.env|*/.env.*) flag "$f: env file must not be committed";;
  esac
done <<< "$files"

text_files=$(echo "$files" | grep -vE '\.(png|jpg|jpeg|webp|gif|ico|lock|lockb)$' | grep -vxF "${deny_rel:-//none//}" | grep -vxF ".githooks/commit-msg" | grep -vxF "${exempt_rel:-//none//}" | grep -vxF "${public_rel:-//none//}" || true)   # commit-msg lists the AI-tool names the denylist also bans
if [ -n "$text_files" ]; then
  tmp=$(mktemp "${TMPDIR:-/tmp}/public-guard.XXXXXX")
  # 32-byte hex = possible private key. Allowed only with a marker on the same line, or when every 32-byte hex
  # value on the line is an exact entry of public-guard.allowlist (public constants such as Pyth feed ids).
  echo "$text_files" | tr '\n' '\0' | xargs -0 grep -nIE '0x[0-9a-fA-F]{64}' 2>/dev/null \
    | grep -vE '// (test-key|not-a-key)|# (test-key|not-a-key)' \
    | awk -v allow="$allow" '
        BEGIN { if (allow != "") while ((getline a < allow) > 0) { if (a ~ /^[[:space:]]*(#|$)/) continue; split(a, f, /[[:space:]]+/); ok[tolower(f[1])] = 1 } }
        { s = $0; bad = 0
          while (match(s, /0x[0-9a-fA-F]+/)) { t = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
            if (length(t) >= 66 && !(tolower(t) in ok)) { bad = 1; break } }
          if (bad) print }' \
    | while IFS= read -r l; do echo "public-guard: possible private key: $l"; done > "$tmp"
  if [ -s "$tmp" ]; then cat "$tmp"; hits=$((hits+$(wc -l < "$tmp"))); fi; rm -f "$tmp"
  while IFS= read -r pat; do
    [ -z "$pat" ] && continue
    m=$(echo "$text_files" | tr '\n' '\0' | xargs -0 grep -nIiE -- "$pat" 2>/dev/null \
      | while IFS= read -r l; do is_exempt "${l%%:*}" "$pat" || echo "$l"; done | head -5)
    [ -n "$m" ] && { echo "$m" | while IFS= read -r l; do printf "public-guard: denylisted '%s': %s\n" "$pat" "$l"; done; hits=$((hits+1)); }
  done <<< "$patterns"
fi

if [ "$hits" -gt 0 ]; then echo "public-guard: $hits problem(s). Backend is public, fix before committing."; exit 1; fi
if [ "$mode" = "public" ]; then echo "public-guard: clean (public word list: ${public_rel:-$public_words})"
else echo "public-guard: clean (denylist: ${deny_rel:-$deny}, plus ${public_rel:-$public_words})"; fi
