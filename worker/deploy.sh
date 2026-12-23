#!/bin/sh
# Deploy the notification worker to this site's own Cloudflare account.
#
#   CF_ACCOUNT=<account id> sh worker/deploy.sh
#
# Uploads the three files in worker/ as ES modules, exactly as they are in the repo (no build
# step, same as the rest of the site). Needs a Cloudflare API token with Workers Scripts: Edit,
# either in CLOUDFLARE_API_TOKEN or injected by the environment's network proxy.
#
# The VAPID signing key is a secret set on the worker once (VAPID_PRIVATE_KEY); a redeploy keeps
# it. The once-a-minute check that drains anything a lost ping missed is a Cron Trigger set once
# on the worker, not here and not in GitHub Actions.
set -e
ACCOUNT="${CF_ACCOUNT:?set CF_ACCOUNT to the Cloudflare account id}"
NAME="${CF_WORKER:-equipment-received-push}"
TOKEN="${CLOUDFLARE_API_TOKEN:-proxy-injected}"
DIR=$(dirname "$0")
API="https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/scripts/$NAME"
META=$(mktemp)
trap 'rm -f "$META"' EXIT
echo '{"main_module":"index.js","compatibility_date":"2026-11-01"}' > "$META"
OUT=$(curl -sS -X PUT "$API" -H "Authorization: Bearer $TOKEN" \
  -F "metadata=@$META;type=application/json" \
  -F "index.js=@$DIR/index.js;type=application/javascript+module" \
  -F "webpush.js=@$DIR/webpush.js;type=application/javascript+module" \
  -F "firestore.js=@$DIR/firestore.js;type=application/javascript+module")
if echo "$OUT" | grep -q '"success": *true'; then echo "deployed $NAME"; else echo "deploy failed: $OUT"; exit 1; fi
