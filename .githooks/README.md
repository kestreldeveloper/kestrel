# Git hooks

The hooks are committed in `.githooks/`; point each clone at them once:
```bash
git config core.hooksPath .githooks    # or: bash .github/scripts/setup-hooks.sh (also sets the executable bits)
```
- `pre-commit`: the public guard (`.githooks/public-guard.sh`).
- `commit-msg`: refuses a message that names an AI tool or carries a co-author trailer.
- `pre-push`: tests exactly the commit being pushed, not the working tree. It refuses the push when the working tree
  has uncommitted changes, exports each pushed sha with `git archive` into a fresh temporary directory, runs that
  commit's `.github/scripts/ci-local.sh --fail-fast` there, and refuses the push on the first failed job. The logs are
  copied to `.ci-local/logs/<timestamp>-<sha>/`, and their `HEAD` file names the pushed sha. It needs everything the
  local CI needs (Bun, Foundry, Python, semgrep, gitleaks, slither, Postgres `kestrel_test` and Redis on localhost).
  The GitHub jobs skip themselves on a private copy of the repository, so there this hook is the CI on every push. The only supported skip
  is explicit and printed: `KESTREL_SKIP_PREPUSH=1 git push`; a skipped commit still needs a green `ci-local.sh` run
  before any release. (`git push --no-verify` bypasses every hook; do not use it.)
