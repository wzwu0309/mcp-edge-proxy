#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -x node_modules/.bin/mcphub ]]; then
  echo "MCPHub is not installed. Run: npm install --registry=https://registry.npmmirror.com" >&2
  exit 1
fi

mkdir -p data logs
python3 - <<'PY'
import json
from pathlib import Path
src = Path('config/mcp_settings.example.json')
dst = Path('data/mcp_settings.smoke.json')
settings = json.loads(src.read_text())
settings['systemConfig']['routing']['enableBearerAuth'] = False
dst.write_text(json.dumps(settings, indent=2) + '\n')
PY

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

node scripts/demo-upstreams.js >logs/demo-upstreams.log 2>&1 &
UPSTREAM_PID=$!

PORT=39100 \
MCPHUB_SETTING_PATH="$ROOT/data/mcp_settings.smoke.json" \
DISABLE_WEB=true \
INSTALL_BASE_URL=http://127.0.0.1:39100 \
node_modules/.bin/mcphub >logs/mcphub-smoke.log 2>&1 &
HUB_PID=$!

python3 - <<'PY'
import time, urllib.request
url = 'http://127.0.0.1:39100/.well-known/oauth-authorization-server'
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
raise SystemExit(f'MCPHub did not become ready: {last}')
PY

init_headers="$(mktemp)"
init_body="$(mktemp)"
curl -sS -D "$init_headers" -o "$init_body" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:39100/mcp/demo \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"mcp-edge-proxy-smoke","version":"0.1.0"}}}'

session_id="$(awk 'tolower($1)=="mcp-session-id:" {print $2}' "$init_headers" | tr -d '\r')"
if [[ -z "$session_id" ]]; then
  echo "initialize did not return mcp-session-id" >&2
  cat "$init_body" >&2
  exit 1
fi

curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $session_id" \
  -X POST http://127.0.0.1:39100/mcp/demo \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' | grep -q '^202$'

tools_body="$(mktemp)"
curl -sS -o "$tools_body" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $session_id" \
  -X POST http://127.0.0.1:39100/mcp/demo \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

python3 - "$tools_body" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
tools = payload['result']['tools']
names = sorted(tool['name'] for tool in tools)
expected = ['demo-alpha-echo_alpha', 'notes-echo_beta']
if names != expected:
    raise SystemExit(f'unexpected tools: {names}; expected {expected}')
print('smoke ok: /mcp/demo initialize + tools/list returned ' + ', '.join(names))
PY

python3 - <<'PY'
import json, urllib.request
metadata = json.load(urllib.request.urlopen('http://127.0.0.1:39100/.well-known/oauth-authorization-server', timeout=2))
required = {'authorization_endpoint', 'token_endpoint', 'registration_endpoint'}
missing = sorted(required - set(metadata))
if missing:
    raise SystemExit(f'OAuth metadata missing keys: {missing}')
print('smoke ok: OAuth authorization-server metadata exposes authorization/token/registration endpoints')
PY
