# repo-config.sh -- the single authoritative definition of "where does each
# Lambda's real source live, and exactly which files does it need." Sourced
# by both deploy.sh (production/dev-sandbox code pushes) and bootstrap.sh
# (from-scratch environment stand-up) so there is exactly one place this
# ever gets defined. Previously deploy.sh had its own copy of this and
# infrastructure/<stack>/src/ held a second, manually-copied, never-
# resynced copy for SAM to build from -- that's what let QRScanner's
# AWS_REGION/STATIC_WEBSITE_URL bug (and the sms-utils/ticket-pdf-lib
# layer migration) go unnoticed in the SAM-deployed sandbox for weeks.
# Not meant to be run directly -- source it.
#
# The one-package layers this replaced; attach-layer shared-layer-<repo>
# removes them from the function.
OLD_SHARED_LAYERS="smsUtils ticketPdfLib squareApiLib"

# Requires the sourcing script to have already set SCRIPT_DIR to its own
# directory before sourcing this file, same convention both deploy.sh and
# bootstrap.sh already use.

ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

ALL_REPOS="getSquareOrders clientSetup-Teardown clientReporting expireQRCodeSquareModifiers DailyPgQueryAndSftp smsOptInOptOut square-queue-forwarder QRScanner marketingEngine"

# ---------------------------------------------------------------------------
# Per-repo config. Sets AWS_FN, SRC_DIR, FILES (newline-separated, relative
# to SRC_DIR), LAYER_NAME (empty if none), LAYER_PKG_DIR (dir containing the
# layer's package.json; empty if LAYER_NAME is empty or has no separate
# package dir to rebuild from), USES_SHARED_LAYER ("true" when the
# function imports any package of the combined indietixShared layer; see
# shared-layer/README.md).
#
# Every function's file list below was verified by diffing a fresh build
# against the actual live code.zip on 2026-10-13 -- not guessed. If you add
# a new source file to a function, add it here too, or deploys will keep
# working but silently omit it (exactly the failure mode we caught by hand
# with QRScanner's missing crypto-utils.mjs/data-filter-utils.mjs).
# ---------------------------------------------------------------------------
load_config() {
  AWS_FN=""; SRC_DIR=""; FILES=""; LAYER_NAME=""; LAYER_PKG_DIR=""; DEV_FN=""; LAYER_INCLUDE_SELF=""; USES_SHARED_LAYER=""; LAYER_SHARED=""

  case "$1" in
    getSquareOrders)
      AWS_FN="getSquareOrders"
      SRC_DIR="$ROOT/getSquareOrders/src"
      FILES=$'index.mjs\nnative-events.mjs\ndatabaseSetup.sql'
      LAYER_NAME="ticketing"
      LAYER_PKG_DIR="$ROOT/getSquareOrders/ticketing"
      DEV_FN="indietix-sandbox-get-square-orders"
      USES_SHARED_LAYER="true"
      ;;
    clientSetup-Teardown)
      AWS_FN="clientSetup_Teardown"
      SRC_DIR="$ROOT/clientSetup-Teardown/src"
      FILES=$'index.js'
      LAYER_NAME="clientSetup_Teardown"
      LAYER_PKG_DIR="$ROOT/clientSetup-Teardown/nodejs"
      DEV_FN="indietix-sandbox-client-setup-teardown"
      USES_SHARED_LAYER="true"
      ;;
    clientReporting)
      AWS_FN="clientReporting"
      SRC_DIR="$ROOT/clientReporting/src"
      FILES=$'index.js'
      LAYER_NAME="clientSetup_Teardown"
      LAYER_PKG_DIR="$ROOT/clientSetup-Teardown/nodejs"
      DEV_FN="indietix-sandbox-client-reporting"
      USES_SHARED_LAYER="true"
      ;;
    expireQRCodeSquareModifiers)
      AWS_FN="expireQRCodeSquareModifiers"
      SRC_DIR="$ROOT/expireQRCodeSquareModifiers/src"
      FILES=$'index.mjs\nnative-events.mjs'
      LAYER_NAME="expiredModifiers"
      LAYER_PKG_DIR="$ROOT/expireQRCodeSquareModifiers/src/nodejs"
      DEV_FN="indietix-sandbox-expire-modifiers"
      USES_SHARED_LAYER="true"
      ;;
    DailyPgQueryAndSftp)
      AWS_FN="DailyPgQueryAndSftp"
      SRC_DIR="$ROOT/DailyPgQueryAndSftp/src"
      FILES=$'index.js'
      LAYER_NAME="dailyPGBdor"
      LAYER_PKG_DIR="$ROOT/DailyPgQueryAndSftp/dependencies"
      DEV_FN="indietix-sandbox-daily-pg-sftp"
      USES_SHARED_LAYER="true"
      ;;
    smsOptInOptOut)
      AWS_FN="textingOpt_In-Opt_Out"
      SRC_DIR="$ROOT/smsOptInOptOut/src"
      FILES=$'index.mjs'
      LAYER_NAME="smsOptIn_OptOut"
      LAYER_PKG_DIR=""
      DEV_FN="indietix-sandbox-sms-inbound"
      USES_SHARED_LAYER="true"
      ;;
    squareTokenRefresher)
      # Bootstrap-only for now: no production function exists, so it's
      # deliberately NOT in ALL_REPOS (deploy-all/status would look for one).
      AWS_FN="squareTokenRefresher"
      SRC_DIR="$ROOT/squareTokenRefresher/src"
      FILES=$'index.mjs'
      LAYER_NAME=""
      LAYER_PKG_DIR=""
      DEV_FN="indietix-sandbox-square-token-refresher"
      USES_SHARED_LAYER="true"
      ;;
    square-queue-forwarder)
      AWS_FN="square-queue-forwarder"
      SRC_DIR="$ROOT/square-queue-forwarder/src"
      FILES=$'index.mjs'
      LAYER_NAME=""
      LAYER_PKG_DIR=""
      DEV_FN="indietix-sandbox-square-queue-forwarder"
      ;;
    QRScanner)
      AWS_FN="QRScanner"
      SRC_DIR="$ROOT/QRScanner/src"
      FILES=$'index.mjs\napp.mjs\nmodels/index.mjs\nmodels/client.mjs\nmodels/order.mjs\nmodels/product.mjs\nmodels/user.mjs\nutils/crypto-utils.mjs\nutils/data-filter-utils.mjs\nutils/legal.mjs\nutils/privacy-requests.mjs\nutils/box-office-files.mjs\nutils/zip.mjs\nutils/native-events.mjs\nutils/memberships.mjs\nutils/membership-sync.mjs\nutils/member-pass-delivery.mjs\nutils/event-pages.mjs\nutils/aws-clients.mjs\nlegal/terms.html\nlegal/privacy.html'
      LAYER_NAME="qrscannerWebsite"
      LAYER_PKG_DIR="$ROOT/QRScanner/nodePackages"
      DEV_FN="indietix-sandbox-qrscanner"
      USES_SHARED_LAYER="true"
      ;;
    marketingEngine)
      AWS_FN="marketingEngine"
      SRC_DIR="$ROOT/marketingEngine/src"
      FILES=$'index.mjs\nfonts/Electrolize-Regular.ttf\nfonts/OFL.txt'
      LAYER_NAME="marketingEngine"
      LAYER_PKG_DIR="$ROOT/marketingEngine/src/nodejs"
      DEV_FN="indietix-sandbox-marketing-engine"
      USES_SHARED_LAYER="true"
      ;;
    shared-layer|shared-layer-*)
      # The combined layer of IndieTix's own shared packages (sms-utils,
      # ticket-pdf-lib, square-api-lib, db-tls; the list is in
      # shared-layer/package.json). Not a Lambda of its own, so NOT in
      # ALL_REPOS. `deploy-layer shared-layer` publishes it once;
      # `attach-layer shared-layer-<repo>` attaches it to that repo's
      # function (e.g. shared-layer-QRScanner), replacing the old
      # one-package layers. Replaced smsUtils/ticketPdfLib/squareApiLib
      # 2026-12-19: QRScanner was at Lambda's 5-layer limit.
      if [ "$1" = "shared-layer" ]; then
        load_config QRScanner
      else
        load_config "${1#shared-layer-}"
        if [ "$USES_SHARED_LAYER" != "true" ]; then
          echo "${1#shared-layer-} doesn't use the shared layer (USES_SHARED_LAYER)." >&2
          exit 1
        fi
      fi
      SRC_DIR=""
      FILES=""
      LAYER_NAME="indietixShared"
      LAYER_PKG_DIR="$ROOT/shared-layer"
      LAYER_SHARED="true"
      ;;
    *)
      echo "Unknown repo: '$1'" >&2
      echo "Known repos: $ALL_REPOS" >&2
      exit 1
      ;;
  esac
}
