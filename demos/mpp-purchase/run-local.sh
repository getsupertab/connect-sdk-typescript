#!/bin/sh
# Run buy-token.mts against a fully local stack where no money can move:
#  - Client Enabler on :18002 with the mock minter and the seeded card_visa_demo
#  - Server Enabler on :18006 with the e2e fake PSP (each charge needs an armed case)
#  - Connect backend on :18000 with the /mpp/token route (supertab-connect, branch mpp-token-mvp)
# See README.md for how to boot them.
set -e
cd "$(dirname "$0")"
SE="${LOCAL_SE_URL:-http://localhost:18006}"

# The fake PSP refuses a payment nobody armed; arm one approval for this run
# (409 = an earlier run already armed one that was never used, which is fine).
status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$SE/_e2e/charge-cases" \
  -H 'Content-Type: application/json' \
  -d "{\"case_id\":\"connect-mvp-$(date +%s)\",\"outcome\":\"approved\"}")
case "$status" in 201|409) ;; *) echo "could not arm the fake PSP at $SE (HTTP $status)" >&2; exit 1 ;; esac

CONNECT_BASE_URL="${CONNECT_BASE_URL:-http://localhost:18000}" \
RESOURCE_URL="${RESOURCE_URL:-https://news.example.com/article-1}" \
SUPERTAB_MPP_CLI="$PWD/local-kit.sh" \
  npx tsx buy-token.mts
