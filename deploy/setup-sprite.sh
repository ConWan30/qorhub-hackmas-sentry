#!/usr/bin/env bash
# One-command deployment for QorHub Receipt Sentry on a Fly.io Sprite (Sprites 2).
# Prerequisites:
#   1. Authenticated Sprites CLI (sprite login)
#   2. A GitHub Sprites Connector created in Fly.io with access policy allowing this Sprite
#      (pass its connection ID as GITHUB_CONNECTION_ID)
#
# Usage:
#   SPRITE_ORG=contravious-battle SPRITE_NAME=qorhub-receipt-sentry \
#   GITHUB_CONNECTION_ID=C02yXRR93wWJAVyl0tz9gA ./deploy/setup-sprite.sh

set -euo pipefail

SPRITE_ORG="${SPRITE_ORG:-contravious-battle}"
SPRITE_NAME="${SPRITE_NAME:-qorhub-receipt-sentry}"
REPO_URL="${REPO_URL:-https://github.com/ConWan30/qorhub-hackmas-sentry.git}"
SPRITES_GATEWAY_BASE="${SPRITES_GATEWAY_BASE:-http://sprite.internal}"
GITHUB_CONNECTION_ID="${GITHUB_CONNECTION_ID:-}"
WATCH_REPO="${WATCH_REPO:-ConWan30/qorhub-hackmas-sentry}"
PATROL_INTERVAL_MS="${PATROL_INTERVAL_MS:-300000}"

echo "==> Creating or reusing Fly.io Sprite: ${SPRITE_NAME} (org: ${SPRITE_ORG})"
sprite create -o "${SPRITE_ORG}" "${SPRITE_NAME}" || true
sprite config update -o "${SPRITE_ORG}" -s "${SPRITE_NAME}" --url-auth public

echo "==> Deploying QorHub Receipt Sentry inside Sprite"
sprite exec --no-stdin -o "${SPRITE_ORG}" -s "${SPRITE_NAME}" -- bash -lc "
  set -euo pipefail
  sudo mkdir -p /app /data
  sudo chown -R \$(id -u):\$(id -g) /app /data
  if [ ! -d /app/qorhub-hackmas-sentry ]; then
    git clone '${REPO_URL}' /app/qorhub-hackmas-sentry
  else
    git -C /app/qorhub-hackmas-sentry pull --ff-only
  fi

  NODE_BIN=\$(which node)
  sprite-env services delete qorhub-sentry >/dev/null 2>&1 || true
  sprite-env services create qorhub-sentry \
    --cmd \"$NODE_BIN\" \
    --args /app/qorhub-hackmas-sentry/src/server.mjs \
    --dir /app/qorhub-hackmas-sentry \
    --http-port 8080 \
    --env PORT=8080 \
    --env HOST=0.0.0.0 \
    --env LEDGER_PATH=/data/sentry-ledger.jsonl \
    --env SPRITES_GATEWAY_BASE='${SPRITES_GATEWAY_BASE}' \
    --env GITHUB_CONNECTION_ID='${GITHUB_CONNECTION_ID}' \
    --env DEMO_MODE=0 \
    --env WATCH_REPO='${WATCH_REPO}' \
    --env PATROL_INTERVAL_MS='${PATROL_INTERVAL_MS}'
  sprite-env services start qorhub-sentry || true
"

echo "==> Running local health check inside Sprite"
sprite exec --no-stdin -o "${SPRITE_ORG}" -s "${SPRITE_NAME}" -- curl -fsS http://127.0.0.1:8080/healthz
echo ""
sprite info -o "${SPRITE_ORG}" -s "${SPRITE_NAME}"
