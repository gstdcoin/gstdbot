#!/usr/bin/env bash
# Rolls back an automatic node update that never became healthy.
#
# The node writes .update-pending.json before restarting into a new build and removes
# it after "boot complete". If the marker is still present after GRACE_SECONDS and the
# local /health endpoint does not answer, this script restores the previous commit,
# rebuilds and restarts the service.
set -euo pipefail

INSTALL_DIR="${GSTD_INSTALL_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
PORT="${GSTD_DASHBOARD_PORT:-8080}"
GRACE_SECONDS="${GSTD_UPDATE_GRACE_SECONDS:-300}"
STATE="$INSTALL_DIR/.update-pending.json"
LOG_DIR="$INSTALL_DIR/logs"
LOG="$LOG_DIR/update-watchdog.log"

mkdir -p "$LOG_DIR"
[ -f "$STATE" ] || exit 0

prev=$(sed -n 's/.*"previousHash"[[:space:]]*:[[:space:]]*"\([a-fA-F0-9]\{40,64\}\)".*/\1/p' "$STATE" | head -n1)
started=$(sed -n 's/.*"startedAt"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$STATE" | head -n1)

if [ -z "$prev" ]; then
    echo "$(date -u +%FT%TZ) invalid update marker; removing" >> "$LOG"
    rm -f "$STATE"
    exit 0
fi

started_epoch=$(date -u -d "$started" +%s 2>/dev/null || echo 0)
now=$(date -u +%s 2>/dev/null || echo 0)
if [ "$started_epoch" -eq 0 ] || [ "$now" -eq 0 ] || [ $((now - started_epoch)) -lt "$GRACE_SECONDS" ]; then
    exit 0
fi

if curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    # Healthy but the marker was not cleared (e.g. crash after boot); keep the new build.
    echo "$(date -u +%FT%TZ) healthy on new build; clearing marker" >> "$LOG"
    rm -f "$STATE"
    exit 0
fi

echo "$(date -u +%FT%TZ) new build unhealthy after ${GRACE_SECONDS}s; rolling back to $prev" >> "$LOG"
cd "$INSTALL_DIR"
git reset --merge "$prev" >> "$LOG" 2>&1
npm ci --include=dev --quiet >> "$LOG" 2>&1
node_modules/.bin/tsc --skipLibCheck >> "$LOG" 2>&1

if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet gstd-node 2>/dev/null; then
    systemctl restart gstd-node 2>/dev/null || sudo systemctl restart gstd-node 2>/dev/null || true
elif command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet gstd-node 2>/dev/null; then
    systemctl --user restart gstd-node 2>/dev/null || true
elif command -v pm2 >/dev/null 2>&1; then
    pm2 restart gstdbot >> "$LOG" 2>&1 || true
else
    echo "$(date -u +%FT%TZ) no supported service manager; restart the node manually" >> "$LOG"
fi

rm -f "$STATE"
echo "$(date -u +%FT%TZ) rollback complete" >> "$LOG"
