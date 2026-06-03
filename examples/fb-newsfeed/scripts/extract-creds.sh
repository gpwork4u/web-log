#!/usr/bin/env bash
# 從 web-log collector 撈最新的 CometNewsFeedPaginationQuery，把 token 填好成 creds.json
# 用法：bash scripts/extract-creds.sh > creds.json
set -euo pipefail

COLLECTOR="${WEB_LOG_COLLECTOR:-http://127.0.0.1:9999}"
HERE="$(cd "$(dirname "$0")" && pwd)"

curl -sf --max-time 5 "$COLLECTOR/status" >/dev/null || {
  echo "collector not reachable at $COLLECTOR" >&2; exit 2;
}

curl -s "$COLLECTOR/events?host=facebook.com&urlContains=graphql&method=POST&summary=0&limit=20" \
  | python3 "$HERE/_extract.py"
