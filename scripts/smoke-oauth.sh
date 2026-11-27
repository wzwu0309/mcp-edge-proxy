#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -x node_modules/.bin/mcphub ]]; then
  echo "MCPHub is not installed. Run: npm install --registry=https://registry.npmmirror.com" >&2
  exit 1
fi

mkdir -p data logs
cp config/mcp_settings.example.json data/mcp_settings.oauth-smoke.json
rm -f data/oauth-smoke-token.json

UPSTREAM_PID=""
HUB_PID=""
cleanup() {
  if [[ -n "$HUB_PID" ]]; then kill "$HUB_PID" 2>/dev/null || true; fi
  if [[ -n "$UPSTREAM_PID" ]]; then kill "$UPSTREAM_PID" 2>/dev/null || true; fi
  for port in 39100 39101 39102; do
    pid="$(lsof -tiTCP:$port -sTCP:LISTEN 2>/dev/null || true)"
    if [[ -n "$pid" ]]; then kill $pid 2>/dev/null || true; fi
  done
}
trap cleanup EXIT

wait_for_hub() {
  python3 - "$1" <<'PY'
import sys, time, urllib.request
url = 'http://127.0.0.1:39100/.well-known/oauth-authorization-server'
label = sys.argv[1]
deadline = time.time() + 20
last = None
while time.time() < deadline:
    try:
        with urllib.request.urlopen(url, timeout=1) as response:
            if response.status == 200:
                raise SystemExit(0)
    except Exception as exc:
        last = exc
        time.sleep(0.5)
raise SystemExit(f'MCPHub did not become ready {label}: {last}')
PY
}

start_hub() {
  PORT=39100 \
  MCPHUB_SETTING_PATH="$ROOT/data/mcp_settings.oauth-smoke.json" \
  DISABLE_WEB=true \
  INSTALL_BASE_URL=http://127.0.0.1:39100 \
  ADMIN_PASSWORD=oauth-smoke-password \
  node_modules/.bin/mcphub >>logs/mcphub-oauth-smoke.log 2>&1 &
  HUB_PID=$!
}

node scripts/demo-upstreams.js >logs/demo-upstreams.oauth.log 2>&1 &
UPSTREAM_PID=$!

: >logs/mcphub-oauth-smoke.log
start_hub
wait_for_hub "initially"

MCPHUB_BASE_URL=http://127.0.0.1:39100 \
MCPHUB_ADMIN_PASSWORD_FOR_SMOKE=oauth-smoke-password \
OAUTH_SMOKE_TOKEN_FILE="$ROOT/data/oauth-smoke-token.json" \
node scripts/oauth-flow-client.mjs

kill "$HUB_PID" 2>/dev/null || true
wait "$HUB_PID" 2>/dev/null || true
HUB_PID=""

start_hub
wait_for_hub "after restart"

MCPHUB_BASE_URL=http://127.0.0.1:39100 \
OAUTH_SMOKE_TOKEN_FILE="$ROOT/data/oauth-smoke-token.json" \
node scripts/oauth-refresh-check.mjs
