#!/usr/bin/env bash
# Run every browser suite and report one line each.
#
#   ./tests/run.sh              all suites
#   ./tests/run.sh ptp growth   only those
#
# Exits non-zero if any suite fails, so it can gate a deploy.
set -uo pipefail
cd "$(dirname "$0")"

ALL=(ui badge_tut myjobs delivered mobile_myjobs lastseen ptp deadclient regress notif medgas replace toolasof baddata growth monkey lookahead super push)
SUITES=("${@:-}"); [ -z "${SUITES[0]:-}" ] && SUITES=("${ALL[@]}")

echo "==> lint + the format.js <-> email_import.py contract + the importer replace logic"
( cd .. && npx --yes eslint ./*.js ) || { echo "FAIL  eslint"; exit 1; }
( cd .. && python3 contract_check.py ) || { echo "FAIL  contract_check"; exit 1; }
python3 py_replace.py || { echo "FAIL  py_replace"; exit 1; }
echo "==> push notifications: the importer's queue step, the encryption, the worker, the service worker"
python3 py_push.py || { echo "FAIL  py_push"; exit 1; }
node push-check.mjs || { echo "FAIL  push-check"; exit 1; }
node worker-check.mjs || { echo "FAIL  worker-check"; exit 1; }
node sw-check.mjs || { echo "FAIL  sw-check"; exit 1; }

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
