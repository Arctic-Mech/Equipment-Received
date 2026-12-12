#!/usr/bin/env bash
# Run every browser suite and report one line each.
#
#   ./tests/run.sh              all suites
#   ./tests/run.sh ptp growth   only those
#
# Exits non-zero if any suite fails, so it can gate a deploy.
set -uo pipefail
cd "$(dirname "$0")"

ALL=(ui badge_tut myjobs delivered mobile_myjobs lastseen ptp deadclient regress notif medgas replace toolasof baddata growth monkey lookahead super)
SUITES=("${@:-}"); [ -z "${SUITES[0]:-}" ] && SUITES=("${ALL[@]}")

echo "==> lint + the format.js <-> email_import.py contract + the importer replace logic"
( cd .. && npx --yes eslint ./*.js ) || { echo "FAIL  eslint"; exit 1; }
( cd .. && python3 contract_check.py ) || { echo "FAIL  contract_check"; exit 1; }
python3 py_replace.py || { echo "FAIL  py_replace"; exit 1; }

fail=0
for s in "${SUITES[@]}"; do
  printf '%-18s ' "$s"
  out=$(timeout 600 node "$s.mjs" 2>&1)
  if [ $? -eq 0 ]; then echo "PASS"
  else
    fail=1; echo "FAIL"
    echo "$out" | tail -25 | sed 's/^/    /'
  fi
done
[ $fail -eq 0 ] && echo "==> all suites passed" || echo "==> SOME SUITES FAILED"
exit $fail
