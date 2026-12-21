#!/usr/bin/env bash
# Tests for the repo guards. Everything that commits runs in a throwaway repository under $TMPDIR (hooks copied from
# this tree), never in the real repository. Banned words are built by concatenation so this file never holds them.
#   no_<base>_words       the base project's words are gone from every tracked file outside contracts/lib (case name below)
#   precommit_blocks      a staged file with a private word fails pre-commit; a clean one passes
#   key_check             a 64-hex value fails unless marked; a marked one passes
#   commit_msg_blocks     a message naming an AI tool or a co-author trailer fails; a plain one passes
#   public_mode           without the private denylist (the public copy) the guard runs the public word list: a clean
#                         tree passes, a home-folder path or a private key block fails, and pre-commit refuses (exit 2)
#   private_mode          with the denylist the guard names it and blocks a denylisted word (skipped on the public copy)
# On the public copy the private denylist is absent; the commit cases then use a throwaway denylist with a test word.
set -u
root="$(cd "$(dirname "$0")/../.." && pwd)"
fail=0
ok() { echo "ok   $1"; }
ko() { echo "FAIL $1"; fail=1; }

# The first case: `git grep` over tracked and untracked-not-ignored files, minus vendored libs and the denylist
# (the denylist is the one file that must hold the words).
# Only the base project's own names: the chain, its id and the token (USDG on Robinhood Chain, 4663) are Kestrel's too,
# so they are not leftovers and are not searched for.
sp="spin""dle"; w2="sp""dl"
hits=$(cd "$root" && git grep -nIiE --untracked -e "$sp" -e "$w2" -- . \
  ':!contracts/lib' ':!.githooks/public-guard.denylist' ':!app/bun.lock' ':!web/bun.lock' | head -5)
case_name="no_""spin""dle_words"
if [ -z "$hits" ]; then ok "$case_name"; else ko "$case_name: $hits"; fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/kestrel-guard.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo"
cp -R "$root/.githooks" "$repo/.githooks"
if [ -f "$root/.githooks/public-guard.denylist" ]; then
  have_private=1; leak_word="$(printf '%s' got my gat | tr -d ' ')"
else
  have_private=0; leak_word="guardtest""word"; echo "guard""test""word" > "$repo/.githooks/public-guard.denylist"
  echo "note: no private denylist here (public copy); commit cases use a throwaway denylist"
fi
(
  cd "$repo" || exit 1
  git init -q . && git config user.email "guard@test.invalid" && git config user.name "guard test" \
    && git config commit.gpgsign false && git config core.hooksPath .githooks
) || { ko "setup: throwaway repo"; exit 1; }

try_commit() { # try_commit <message> -> exit status of git commit
  (cd "$repo" && git commit -q -m "$1" >/dev/null 2>&1)
}

# precommit_blocks
(cd "$repo" && echo "owner is $leak_word" > leak.txt && git add leak.txt)
if try_commit "chore: add file"; then ko "precommit_blocks: a private word was committed"; else ok "precommit_blocks (private word refused)"; fi
(cd "$repo" && git rm -q --cached leak.txt && rm leak.txt && echo "plain text" > fine.txt && git add fine.txt)
if try_commit "chore: add a plain file"; then ok "precommit_blocks (clean file committed)"; else ko "precommit_blocks: a clean commit was refused"; fi

# key_check: 64 hex digits behind 0x
h8="0123abcd"; key="0x$h8$h8$h8$h8$h8$h8$h8$h8"
(cd "$repo" && echo "value $key" > k.txt && git add k.txt)
if try_commit "chore: add value"; then ko "key_check: unmarked 32-byte hex committed"; else ok "key_check (unmarked 32-byte hex refused)"; fi
(cd "$repo" && echo "value $key // not-a-key" > k.txt && git add k.txt)
if try_commit "chore: add marked value"; then ok "key_check (marked value passes)"; else ko "key_check: marked value refused"; fi

# commit_msg_blocks (skipped where the message guard is not part of the copy)
if [ -f "$root/.githooks/commit-msg" ]; then
(cd "$repo" && echo more >> fine.txt && git add fine.txt)
tool="clau""de"
if try_commit "chore: change, written with $tool"; then ko "commit_msg_blocks: AI tool name accepted"; else ok "commit_msg_blocks (AI tool name refused)"; fi
if try_commit "chore: change

Co-""Authored-By: Someone <a@b.invalid>"; then ko "commit_msg_blocks: co-author trailer accepted"; else ok "commit_msg_blocks (co-author trailer refused)"; fi
if try_commit "chore: change the file"; then ok "commit_msg_blocks (plain message passes)"; else ko "commit_msg_blocks: plain message refused"; fi
else
  echo "skip commit_msg_blocks (this copy has no commit message guard)"
fi

# private_mode: the real denylist is used and named
if [ "$have_private" = 1 ]; then
  out=$(cd "$repo" && .githooks/public-guard.sh 2>&1); rc=$?
  case "$out" in *"clean (denylist: .githooks/public-guard.denylist"*) [ "$rc" = 0 ] && ok "private_mode (denylist named, clean tree passes)" || ko "private_mode: rc $rc";;
    *) ko "private_mode: guard did not name the denylist: $out";; esac
  (cd "$repo" && echo "owner is $leak_word" > leak2.txt)
  (cd "$repo" && .githooks/public-guard.sh >/dev/null 2>&1); rc=$?
  if [ "$rc" = 1 ]; then ok "private_mode (denylisted word refused, exit 1)"; else ko "private_mode: denylisted word gave exit $rc"; fi
  rm -f "$repo/leak2.txt"
else
  echo "skip private_mode (public copy: no private denylist)"
fi

# public_mode: a copy of the hooks without the private denylist, like the public repository
pub="$tmp/pub"
mkdir -p "$pub"
cp -R "$root/.githooks" "$pub/.githooks"
rm -f "$pub/.githooks/public-guard.denylist"
(
  cd "$pub" || exit 1
  git init -q . && git config user.email "guard@test.invalid" && git config user.name "guard test" \
    && git config commit.gpgsign false && git config core.hooksPath .githooks && echo "plain text" > fine.txt
) || { ko "setup: public throwaway repo"; exit 1; }
out=$(cd "$pub" && .githooks/public-guard.sh 2>&1); rc=$?
case "$out" in *"public word list"*) [ "$rc" = 0 ] && ok "public_mode (clean tree passes on the public word list)" || ko "public_mode: clean tree gave exit $rc: $out";;
  *) ko "public_mode: no public-mode message: $out";; esac
(cd "$pub" && echo "path /Use""rs/someone/x" > p.txt)
(cd "$pub" && .githooks/public-guard.sh >/dev/null 2>&1); rc=$?
if [ "$rc" = 1 ]; then ok "public_mode (home-folder path refused, exit 1)"; else ko "public_mode: home-folder path gave exit $rc"; fi
rm -f "$pub/p.txt"
(cd "$pub" && printf '%s\n' "-----BEGIN OPENSSH PRIV""ATE KEY-----" > id.txt)
(cd "$pub" && .githooks/public-guard.sh >/dev/null 2>&1); rc=$?
if [ "$rc" = 1 ]; then ok "public_mode (private key block refused, exit 1)"; else ko "public_mode: private key block gave exit $rc"; fi
rm -f "$pub/id.txt"
(cd "$pub" && git add fine.txt && git commit -q -m "chore: add file" >/dev/null 2>&1); rc=$?
if [ "$rc" != 0 ]; then ok "public_mode (pre-commit refuses without the private denylist)"; else ko "public_mode: commit passed without the private denylist"; fi
(cd "$pub" && PUBLIC_GUARD_REQUIRE_DENYLIST=1 .githooks/public-guard.sh >/dev/null 2>&1); rc=$?
if [ "$rc" = 2 ]; then ok "public_mode (required denylist missing gives exit 2)"; else ko "public_mode: required denylist missing gave exit $rc"; fi

exit "$fail"
