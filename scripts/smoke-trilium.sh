#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -x node_modules/.bin/mcphub ]]; then
  echo "MCPHub is not installed. Run: npm install --registry=https://registry.npmmirror.com" >&2
  exit 1
fi

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

if [[ -z "${TRILIUM_ETAPI_TOKEN:-}" ]]; then
  echo "TRILIUM_ETAPI_TOKEN is empty. Put the real ETAPI token in .env first." >&2
  exit 2
fi

mkdir -p data logs
python3 - <<'PY'
import json
from pathlib import Path
src = Path('config/mcp_settings.example.json')
dst = Path('data/mcp_settings.trilium-smoke.json')
settings = json.loads(src.read_text())
settings['mcpServers']['demo-alpha']['enabled'] = False
settings['mcpServers']['demo-beta']['enabled'] = False
settings['mcpServers']['dsh']['enabled'] = False
settings['mcpServers']['trilium']['enabled'] = True
settings['systemConfig']['routing']['enableBearerAuth'] = False
settings['groups'][1]['servers'] = [dict(item) for item in settings['groups'][1]['servers'] if item.get('name') == 'trilium']
dst.write_text(json.dumps(settings, indent=2) + '\n')
PY

HUB_PID=""
cleanup() {
  if [[ -n "$HUB_PID" ]]; then kill "$HUB_PID" 2>/dev/null || true; fi
  pid="$(lsof -tiTCP:39110 -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "$pid" ]]; then kill $pid 2>/dev/null || true; fi
}
trap cleanup EXIT

PORT=39110 \
MCPHUB_SETTING_PATH="$ROOT/data/mcp_settings.trilium-smoke.json" \
DISABLE_WEB=true \
INSTALL_BASE_URL=http://127.0.0.1:39110 \
TRILIUM_ETAPI_TOKEN="$TRILIUM_ETAPI_TOKEN" \
node_modules/.bin/mcphub >logs/mcphub-trilium-smoke.log 2>&1 &
HUB_PID=$!

python3 - <<'PY'
import time, urllib.request
url = 'http://127.0.0.1:39110/.well-known/oauth-authorization-server'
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

hdr="$(mktemp)"
body="$(mktemp)"
curl -sS -D "$hdr" -o "$body" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:39110/mcp/trilium \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"trilium-smoke","version":"0.1.0"}}}'

session_id="$(awk 'tolower($1)=="mcp-session-id:" {print $2}' "$hdr" | tr -d '\r')"
if [[ -z "$session_id" ]]; then
  echo "trilium initialize did not return mcp-session-id; see logs/mcphub-trilium-smoke.log" >&2
  cat "$body" >&2
  exit 1
fi

status="$(curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $session_id" \
  -X POST http://127.0.0.1:39110/mcp/trilium \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}')"
if [[ "$status" != "202" ]]; then
  echo "notifications/initialized returned HTTP $status" >&2
  exit 1
fi

tools_body="$(mktemp)"
curl -sS -o "$tools_body" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $session_id" \
  -X POST http://127.0.0.1:39110/mcp/trilium \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

python3 - "$tools_body" <<'PY'
import json, sys
from pathlib import Path
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
if 'error' in payload:
    raise SystemExit('tools/list returned JSON-RPC error: ' + json.dumps(payload['error'], ensure_ascii=False))
tools = payload.get('result', {}).get('tools', [])
if not tools:
    raise SystemExit('tools/list returned zero tools; check MCPHub upstream logs')
Path('data/trilium-tools-list.json').write_text(json.dumps(payload['result'], indent=2, ensure_ascii=False) + '\n')
print('trilium smoke ok: MCPHub connected to trilium and tools/list returned:')
for tool in tools:
    annotations = tool.get('annotations') or {}
    flags = []
    if annotations.get('readOnlyHint') is True:
        flags.append('readOnly')
    if annotations.get('destructiveHint') is True:
        flags.append('destructive')
    required = (tool.get('inputSchema') or {}).get('required') or []
    if required:
        flags.append('required:' + ','.join(required))
    suffix = ' [' + '; '.join(flags) + ']' if flags else ''
    print('- ' + tool.get('name', '<unnamed>') + suffix)
print('saved full tool schemas to data/trilium-tools-list.json')
PY

python3 - <<'PY'
import json
from pathlib import Path
result = json.loads(Path('data/trilium-tools-list.json').read_text())
tool = next((tool for tool in result.get('tools', []) if tool.get('name') == 'get_help_toc'), None)
if not tool:
    raise SystemExit('get_help_toc not found')
required = (tool.get('inputSchema') or {}).get('required') or []
if required:
    raise SystemExit(f'get_help_toc unexpectedly requires arguments: {required}')
PY

call_body="$(mktemp)"
curl -sS -o "$call_body" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $session_id" \
  -X POST http://127.0.0.1:39110/mcp/trilium \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_help_toc","arguments":{}}}'

python3 - "$call_body" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
if 'error' in payload:
    raise SystemExit('get_help_toc returned JSON-RPC error: ' + json.dumps(payload['error'], ensure_ascii=False))
result = payload.get('result') or {}
if result.get('isError'):
    raise SystemExit('get_help_toc returned tool error: ' + json.dumps(result, ensure_ascii=False)[:1000])
print('trilium smoke ok: read-only get_help_toc tools/call succeeded')
PY

group_hdr="$(mktemp)"
group_init="$(mktemp)"
curl -sS -D "$group_hdr" -o "$group_init" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:39110/mcp/workbench \
  -d '{"jsonrpc":"2.0","id":11,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"trilium-group-smoke","version":"0.1.0"}}}'

group_session="$(awk 'tolower($1)=="mcp-session-id:" {print $2}' "$group_hdr" | tr -d '\r')"
if [[ -z "$group_session" ]]; then
  echo "workbench initialize did not return mcp-session-id" >&2
  cat "$group_init" >&2
  exit 1
fi

curl -sS -o /dev/null \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $group_session" \
  -X POST http://127.0.0.1:39110/mcp/workbench \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

group_tools="$(mktemp)"
curl -sS -o "$group_tools" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $group_session" \
  -X POST http://127.0.0.1:39110/mcp/workbench \
  -d '{"jsonrpc":"2.0","id":12,"method":"tools/list","params":{}}'

python3 - "$group_tools" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
if 'error' in payload:
    raise SystemExit('workbench tools/list returned JSON-RPC error: ' + json.dumps(payload['error'], ensure_ascii=False))
names = sorted(tool.get('name', '') for tool in payload.get('result', {}).get('tools', []))
if 'trilium-get_help_toc' not in names:
    raise SystemExit('workbench does not expose expected composed trilium tool; got: ' + ','.join(names))
print('trilium smoke ok: /mcp/workbench exposes composed trilium tools with trilium- prefix')
PY

group_call="$(mktemp)"
curl -sS -o "$group_call" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $group_session" \
  -X POST http://127.0.0.1:39110/mcp/workbench \
  -d '{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"trilium-get_help_toc","arguments":{}}}'

python3 - "$group_call" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
if 'error' in payload:
    raise SystemExit('workbench get_help_toc returned JSON-RPC error: ' + json.dumps(payload['error'], ensure_ascii=False))
result = payload.get('result') or {}
if result.get('isError'):
    raise SystemExit('workbench get_help_toc returned tool error: ' + json.dumps(result, ensure_ascii=False)[:1000])
print('trilium smoke ok: composed /mcp/workbench tools/call succeeded')
PY

readonly_hdr="$(mktemp)"
readonly_init="$(mktemp)"
curl -sS -D "$readonly_hdr" -o "$readonly_init" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -X POST http://127.0.0.1:39110/mcp/notes-readonly \
  -d '{"jsonrpc":"2.0","id":21,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"trilium-readonly-smoke","version":"0.1.0"}}}'
readonly_session="$(awk 'tolower($1)=="mcp-session-id:" {print $2}' "$readonly_hdr" | tr -d '\r')"
if [[ -z "$readonly_session" ]]; then
  echo "notes-readonly initialize did not return mcp-session-id" >&2
  cat "$readonly_init" >&2
  exit 1
fi
curl -sS -o /dev/null \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $readonly_session" \
  -X POST http://127.0.0.1:39110/mcp/notes-readonly \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
readonly_tools="$(mktemp)"
curl -sS -o "$readonly_tools" \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  -H "mcp-session-id: $readonly_session" \
  -X POST http://127.0.0.1:39110/mcp/notes-readonly \
  -d '{"jsonrpc":"2.0","id":22,"method":"tools/list","params":{}}'
python3 - "$readonly_tools" <<'PY'
import json, sys
raw = open(sys.argv[1], encoding='utf-8').read()
if raw.startswith('event:'):
    lines = [line[5:].strip() for line in raw.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1])
else:
    payload = json.loads(raw)
if 'error' in payload:
    raise SystemExit('notes-readonly tools/list returned JSON-RPC error: ' + json.dumps(payload['error'], ensure_ascii=False))
names = sorted(tool.get('name','') for tool in payload.get('result',{}).get('tools',[]))
for forbidden in ('notes-delete_note','notes-set_note_content','notes-edit_note_content','notes-rename_note','notes-delete_attribute','notes-move_note'):
    if forbidden in names:
        raise SystemExit('notes-readonly exposes destructive tool: ' + forbidden)
if 'notes-get_help_toc' not in names or 'notes-search_notes' not in names:
    raise SystemExit('notes-readonly missing expected read-only tools; got: ' + ','.join(names))
print('trilium smoke ok: /mcp/notes-readonly exposes curated read-only trilium tools only')
PY
