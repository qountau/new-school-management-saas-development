#!/usr/bin/env bash
# Refuse to create a commit that the Quality job will reject.
#
# WHY: twice in one session a commit was pushed with `npx tsc --noEmit` reported clean and a
# type error in it. The check was read from a pipeline's exit status (`tsc | tail`), which is
# tail's status, not tsc's. A repo that ships a typecheck gate should not depend on a human
# reading the right exit code; this hook runs the same gate and refuses the commit.
#
# Install:  git config core.hooksPath scripts/hooks   (or run scripts/install-hooks.sh)
set -euo pipefail
echo "[pre-commit] typecheck"
npx tsc --noEmit
echo "[pre-commit] typecheck ok"
