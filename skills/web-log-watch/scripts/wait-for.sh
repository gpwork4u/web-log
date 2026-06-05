#!/usr/bin/env bash
# wait-for.sh — poll Web Log Capture collector until a matching event appears.
# Exit codes: 0 matched, 124 timeout, 2 collector offline, 1 usage / other.

set -u

COLLECTOR="http://127.0.0.1:9999"
TIMEOUT=120
INTERVAL=1
LIMIT=5
CONTAINS=""

# Build query string from cli args.
QUERY=""
add() { QUERY="${QUERY}${QUERY:+&}$1=$2"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)       add host "$2"; shift 2 ;;
    --method)     add method "$2"; shift 2 ;;
    --path)       add path "$2"; shift 2 ;;
    --url)        add urlContains "$2"; shift 2 ;;
    --status)     add status "$2"; shift 2 ;;
    --source)     add source "$2"; shift 2 ;;
    --kind)       add kind "$2"; shift 2 ;;
    --direction)  add direction "$2"; shift 2 ;;
    --contains)   CONTAINS="$2"; shift 2 ;;
    --timeout)    TIMEOUT="$2"; shift 2 ;;
    --interval)   INTERVAL="$2"; shift 2 ;;
    --limit)      LIMIT="$2"; shift 2 ;;
    --collector)  COLLECTOR="$2"; shift 2 ;;
    -h|--help)
      sed -n '1,30p' "$0" | sed 's/^# \{0,1\}//'
      exit 0 ;;
    *)
      echo "{\"ok\":false,\"error\":\"unknown flag $1\"}" >&2
      exit 1 ;;
  esac
done

# Verify collector reachable.
if ! curl -sf --max-time 3 "$COLLECTOR/status" >/dev/null; then
  # Resolve collector dir relative to this script: skills/web-log-watch/scripts -> <repo>/collector
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  COLLECTOR_DIR="$(cd "$SCRIPT_DIR/../../../collector" 2>/dev/null && pwd || echo "<repo>/collector")"
  cat >&2 <<EOF
{"ok":false,"error":"collector offline at $COLLECTOR","collectorDir":"$COLLECTOR_DIR","hint":"ask the user before starting it — cd '$COLLECTOR_DIR' && node server.js"}
EOF
  exit 2
fi

# Use ISO timestamp for since. Mac date supports -u; portable form:
SINCE="$(date -u +"%Y-%m-%dT%H:%M:%S.%3NZ" 2>/dev/null || date -u +"%Y-%m-%dT%H:%M:%SZ")"

URL_BASE="$COLLECTOR/events?limit=$LIMIT&order=asc&summary=0&since=$SINCE"
if [[ -n "$QUERY" ]]; then
  URL="$URL_BASE&$QUERY"
else
  URL="$URL_BASE"
fi

START_EPOCH=$(date +%s)
echo "{\"ok\":true,\"watching\":\"$URL\",\"timeout\":$TIMEOUT,\"interval\":$INTERVAL,\"contains\":\"$CONTAINS\"}" >&2

while true; do
  RESP="$(curl -sf --max-time 5 "$URL" || echo '')"
  if [[ -n "$RESP" ]]; then
    COUNT="$(printf '%s' "$RESP" | sed -n 's/.*"count":\([0-9]*\).*/\1/p' | head -n1)"
    COUNT="${COUNT:-0}"
    if [[ "$COUNT" -gt 0 ]]; then
      if [[ -z "$CONTAINS" ]]; then
        printf '%s\n' "$RESP"
        exit 0
      fi
      # Need to grep for CONTAINS in the body/payload text.
      if printf '%s' "$RESP" | grep -F -q -- "$CONTAINS"; then
        printf '%s\n' "$RESP"
        exit 0
      fi
    fi
  fi

  NOW=$(date +%s)
  ELAPSED=$((NOW - START_EPOCH))
  if [[ "$TIMEOUT" -gt 0 && "$ELAPSED" -ge "$TIMEOUT" ]]; then
    echo "{\"ok\":false,\"reason\":\"timeout\",\"elapsed\":$ELAPSED}"
    exit 124
  fi
  sleep "$INTERVAL"
done
