#!/bin/sh
# Stand-in for the installed buyer kit, for the local no-money stack only.
#
# The installed kit is pinned to its own (staging/production) Client Enabler and ignores
# SUPERTAB_CE_URL / SUPERTAB_CARD_ID, so the local run uses a repo build of the same CLI,
# pointed at the local Client Enabler (mock minter) and its seeded demo card. HOME is a
# throwaway dir so this never reads or rewrites the real ~/.supertab setup.
set -e
# Default: the supertab-agentic-payments checkout next to this repo's main checkout.
AP="${AGENTIC_PAYMENTS_DIR:-$(git -C "$(dirname "$0")" rev-parse --path-format=absolute --git-common-dir)/../../supertab-agentic-payments}"
HOME="$(mktemp -d)" \
SUPERTAB_CE_URL="${LOCAL_CE_URL:-http://localhost:18002}" \
SUPERTAB_CARD_ID=card_visa_demo \
SUPERTAB_API_KEY=stk_demousercred01_demo-secret-not-for-production \
  exec node "$AP/agent/supertab-mpp-sdk/dist/cli/index.mjs" "$@"
