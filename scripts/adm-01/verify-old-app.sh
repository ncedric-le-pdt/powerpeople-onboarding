#!/usr/bin/env bash
# ADM-01: run the PREVIOUS application against a local database that already has M1 (the rollback state).
# Local only. Builds a copy of the previous commit in a temporary directory; the repository is not changed.
#
#   scripts/adm-01/verify-old-app.sh <empty-work-dir> [playwright spec ...]
#
# Needs .env.test.local pointing at the local stack (tests/helpers/environment.ts refuses anything else).
# Without extra arguments it runs the rollback spec. Extra arguments are specs of the previous commit,
# for example tests/e2e/office-auth.spec.ts tests/e2e/lohn-portal.spec.ts.
set -euo pipefail

BASELINE=b32a5f591fe94b489353af73ffe27e549b2f263b
repo="$(git rev-parse --show-toplevel)"
work="${1:?usage: verify-old-app.sh <empty-work-dir> [spec ...]}"
shift

mkdir -p "$work"
[ -z "$(ls -A "$work")" ] || { echo "work directory is not empty: $work" >&2; exit 1; }

git -C "$repo" archive "$BASELINE" | tar -x -C "$work"
# A copy (copy-on-write on macOS): the build tool refuses a node_modules link that leaves the project.
cp -cR "$repo/node_modules" "$work/node_modules" 2>/dev/null || cp -R "$repo/node_modules" "$work/node_modules"
cp "$repo/.env.test.local" "$work/.env.test.local"

# The rollback spec and its fixture come from the current tree.
mkdir -p "$work/tests/rollback"
cp "$repo/tests/rollback/old-app.spec.ts" "$work/tests/rollback/"
cp "$repo/tests/helpers/admin-fixtures.ts" "$work/tests/helpers/"
sed 's#testDir: "./tests/e2e",#testDir: "./tests",#' "$work/playwright.config.ts" > "$work/playwright.rollback.config.ts"

if [ "$#" -eq 0 ]; then
  set -- tests/rollback/old-app.spec.ts
fi

cd "$work"
PLAYWRIGHT_FORCE_FRESH_SERVER=true npx playwright test --config playwright.rollback.config.ts --workers=1 "$@"
