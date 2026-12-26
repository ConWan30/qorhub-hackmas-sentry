#!/usr/bin/env bash
# One-command deployment for QorHub Receipt Sentry on a Fly.io Sprite.
# Prerequisites:
#   1. Authenticated Fly CLI (fly auth login)
#   2. A GitHub Sprites Connector created in Fly.io (pass its connection ID as GITHUB_CONNECTION_ID)
#
# Usage:
#   SPRITE_NAME=qorhub-sentry GITHUB_CONNECTION_ID=conn_xxx WATCH_REPO=ConWan30/qorhub ./deploy/setup-sprite.sh

set -euo pipefail

SPRITE_NAME="${SPRITE_NAME:-qorhub-sentry}"
REPO_URL="${REPO_URL:-https://github.com/ConWan30/qorhub-hackmas-sentry.git}"
SPRITES_GATEWAY_BASE="${SPRITES_GATEWAY_BASE:-http://sprite.internal}"
GITHUB_CONNECTION_ID="${GITHUB_CONNECTION_ID:-}"
WATCH_REPO="${WATCH_REPO:-}"
PATROL_INTERVAL_MS="${PATROL_INTERVAL_MS:-300000}"

echo "==> Creating or reusing Fly.io Sprite: ${SPRITE_NAME}"
fly sprites create "${SPRITE_NAME}" || true

echo "==> Installing and starting QorHub Receipt Sentry inside Sprite"
fly sprites exec "${SPRITE_NAME}" -- bash -lc "
  set -euo pipefail
  sudo mkdir -p /opt /data
  sudo chown -R \$(id -u):\$(id -g) /data
  if [ ! -d /opt/qorhub-hackmas-sentry ]; then
    sudo git clone '${REPO_URL}' /opt/qorhub-hackmas-sentry
  else
    sudo git -C /opt/qorhub-hackmas-sentry pull --ff-only
  fi

  cat <<'EOF' | sudo tee /etc/qorhub-sentry.env >/dev/null
PORT=8080
HOST=0.0.0.0
LEDGER_PATH=/data/sentry-ledger.jsonl
SPRITES_GATEWAY_BASE=${SPRITES_GATEWAY_BASE}
GITHUB_CONNECTION_ID=${GITHUB_CONNECTION_ID}
WATCH_REPO=${WATCH_REPO}
PATROL_INTERVAL_MS=${PATROL_INTERVAL_MS}
EOF

  sudo cp /opt/qorhub-hackmas-sentry/deploy/systemd/qorhub-sentry.service /etc/systemd/system/qorhub-sentry.service
  sudo systemctl daemon-reload
  sudo systemctl enable --now qorhub-sentry.service
  sudo systemctl status qorhub-sentry.service --no-pager | head -n 20
"

echo "==> Running local health check inside Sprite"
fly sprites exec "${SPRITE_NAME}" -- curl -fsS http://127.0.0.1:8080/healthz
echo ""
echo "==> Done. Open your Sprite URL on port 8080 (https://${SPRITE_NAME}.sprites.app)."
