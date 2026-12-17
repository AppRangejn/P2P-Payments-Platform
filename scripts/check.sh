#!/usr/bin/env bash
# Runs typecheck, lint (read-only, no --fix) and unit tests for every app.
# Usage: scripts/check.sh [app ...]   e.g. scripts/check.sh ledger-service
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APPS=("$@")
[ ${#APPS[@]} -eq 0 ] && APPS=(ledger-service payments-service notifications-service bff frontend)

failed=()
for app in "${APPS[@]}"; do
  dir="$ROOT/apps/$app"
  echo "=== $app"
  (
    cd "$dir" || exit 1
    npm run -s typecheck && npm run -s lint:check || exit 1
    # Frontend uses vitest; Nest services use jest (and may have no tests yet).
    if [ "$app" = "frontend" ]; then npx vitest run || exit 1; else npx jest --passWithNoTests || exit 1; fi
  ) || failed+=("$app")
done

if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "All checks passed."
