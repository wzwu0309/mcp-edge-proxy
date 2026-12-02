#!/usr/bin/env bash
# Public MCPHub edge launcher: quick tunnel -> Worker registration -> MCPHub.
# mcphub/start-mcphub.sh owns plain local MCPHub startup; this script adds the
# Cloudflare exposure path for public access.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# First-run init: seed missing .env files and generate purely-local secrets.
# Idempotent — existing real values are never overwritten.
bash scripts/init-env.sh

CONF="cloudflare/worker/.env"
if [[ ! -f "$CONF" ]]; then
  echo "Missing $CONF — copy cloudflare/worker/.env.example and fill WORKER_PUBLIC_URL / ADMIN_SECRET" >&2
  exit 1
fi
# Plain source (no set -a): values stay shell-local and are NOT exported
# into the MCPHub child process environment.
source "$CONF"

: "${WORKER_PUBLIC_URL:?set WORKER_PUBLIC_URL in $CONF — the real URL of your mcphub Worker}"
: "${ADMIN_SECRET:?set ADMIN_SECRET in $CONF — copy the exact value configured as the Worker secret in the Cloudflare dashboard}"
WORKER_PUBLIC_URL="${WORKER_PUBLIC_URL%/}"
case "$WORKER_PUBLIC_URL" in
  *"<"*|*">"*)
    echo "WORKER_PUBLIC_URL is still the template placeholder — set the real Worker URL in $CONF" >&2
    exit 1
    ;;
esac

PORT="${PORT:-39100}"

# cloudflared binary: explicit config -> PATH.
CLOUDFLARED="${CLOUDFLARED:-$(command -v cloudflared || true)}"
[[ -n "$CLOUDFLARED" && -x "$CLOUDFLARED" ]] || { echo "cloudflared not found" >&2; exit 1; }

# OAuth metadata must advertise the stable Worker origin, never the rotating
# tunnel origin — fail fast if mcphub/.env disagrees.
ENV_INSTALL_URL="$(python3 - <<'PY'
import re
try:
    for line in open('mcphub/.env'):
        m = re.match(r'\s*INSTALL_BASE_URL=(.*)', line)
        if m:
            print(m.group(1).strip().strip('"').strip("'").rstrip('/'))
            break
except FileNotFoundError:
    pass
PY
)"
if [[ -z "$ENV_INSTALL_URL" ]]; then
  echo "mcphub/.env must set INSTALL_BASE_URL=$WORKER_PUBLIC_URL for the public deployment" >&2
  exit 1
fi
if [[ "$ENV_INSTALL_URL" != "$WORKER_PUBLIC_URL" ]]; then
  echo "INSTALL_BASE_URL in mcphub/.env ($ENV_INSTALL_URL) != WORKER_PUBLIC_URL ($WORKER_PUBLIC_URL)" >&2
  echo "OAuth issuer metadata would be inconsistent — set both to the Worker origin." >&2
  exit 1
fi
# Saved settings override env vars inside MCPHub — warn loudly on conflict.
if [[ -f mcphub/data/mcp_settings.json ]]; then
  SETTINGS_BASE_URL="$(python3 - <<'PY'
import json
try:
    print((json.load(open('mcphub/data/mcp_settings.json')).get('systemConfig', {}).get('install', {}) or {}).get('baseUrl', '').rstrip('/'))
except Exception:
    pass
PY
)"
  if [[ -n "$SETTINGS_BASE_URL" && "$SETTINGS_BASE_URL" != "$WORKER_PUBLIC_URL" ]]; then
    echo "WARNING: mcphub/data/mcp_settings.json systemConfig.install.baseUrl overrides INSTALL_BASE_URL and does not match $WORKER_PUBLIC_URL" >&2
    echo "Fix or remove that field in the settings file before real OAuth validation." >&2
  fi
fi

mkdir -p logs
echo "[1/3] cloudflared quick tunnel -> 127.0.0.1:$PORT"
TUNNEL_URL=""
# Quick-tunnel provisioning is rate-limited per egress IP and cloudflared exits
# immediately on failure — retry with backoff. Each attempt starts clean.
for attempt in 1 2 3; do
  # Only stop tunnels targeting this port, leaving other cloudflared tunnels untouched.
  pkill -f "cloudflared.*--url http://127\.0\.0\.1:$PORT" 2>/dev/null || true
  sleep 1
  : > logs/cloudflared-public.log
  bash -c 'log="$1"; shift; (exec nohup "$@" </dev/null >>"$log" 2>&1 &)' \
    _ logs/cloudflared-public.log "$CLOUDFLARED" tunnel \
    --url "http://127.0.0.1:$PORT" --protocol http2 --no-autoupdate
  for i in $(seq 1 30); do
    sleep 2
    TUNNEL_URL=$(grep -ao "https://[a-z0-9-]*\.trycloudflare\.com" logs/cloudflared-public.log | head -1 || true)
    [ -n "$TUNNEL_URL" ] && break
    pgrep -f "cloudflared.*--url http://127\.0\.0\.1:$PORT" >/dev/null || break
  done
  [ "${TUNNEL_URL#https://}" != "$TUNNEL_URL" ] || TUNNEL_URL=""
  [ -n "$TUNNEL_URL" ] && break
  [ "$attempt" -lt 3 ] && echo "  provisioning attempt $attempt failed (see logs/cloudflared-public.log); retrying in 15s"
  [ "$attempt" -lt 3 ] && sleep 15
done
[ -n "$TUNNEL_URL" ] || { echo "  FAILED — see logs/cloudflared-public.log"; exit 1; }
echo "  $TUNNEL_URL"

echo "[2/3] register upstream with worker"
CURL_PROXY_ARGS=()
[ -n "${PROXY:-}" ] && CURL_PROXY_ARGS=(--proxy "$PROXY")
# bash 3.2 (stock macOS) treats empty-array expansion as unbound under set -u;
# the + guard expands to nothing when the array is empty.
if curl -sf --max-time 15 ${CURL_PROXY_ARGS[@]+"${CURL_PROXY_ARGS[@]}"} -X PUT "$WORKER_PUBLIC_URL/_upstream" \
    -H "Authorization: Bearer $ADMIN_SECRET" -d "$TUNNEL_URL" >/dev/null; then
  echo "  published to worker facade: $WORKER_PUBLIC_URL"
else
  echo "  FAILED: worker upstream registration (check WORKER_PUBLIC_URL/PROXY/ADMIN_SECRET)" >&2
  exit 1
fi

echo "[3/3] starting MCPHub (foreground; tunnel keeps running in background)"
echo "  once up, verify: curl $WORKER_PUBLIC_URL/.well-known/oauth-authorization-server"

# Connector cheat sheet. Group names are read from the live settings when
# available; the password VALUE is never printed (stdout often ends up in
# log files) — only the command to view it.
GROUP_NAMES="$(python3 - <<'PY'
import json
try:
    s = json.load(open('mcphub/data/mcp_settings.json'))
    names = [g.get('name') for g in s.get('groups', []) if g.get('name')]
    print(' '.join(names))
except Exception:
    pass
PY
)"
echo ""
echo "  === ChatGPT connector cheat sheet ==="
if [ -n "$GROUP_NAMES" ]; then
  for g in $GROUP_NAMES; do
    echo "  connector URL: $WORKER_PUBLIC_URL/mcp/$g"
  done
else
  echo "  connector URL: $WORKER_PUBLIC_URL/mcp/<group>"
fi
echo "  OAuth login:   username 'admin', password = ADMIN_PASSWORD in mcphub/.env"
echo "  view password: grep '^ADMIN_PASSWORD=' mcphub/.env | cut -d= -f2"
echo "  (password applies to the first-initialized admin user; change it later in the dashboard)"
echo ""
if [ -n "${PROXY:-}" ]; then
  echo "  (locally add --proxy $PROXY if workers.dev is unreachable; external clients are unaffected)"
fi
echo "  stop the tunnel later with: pkill -f 'cloudflared.*--url http://127.0.0.1:$PORT'"
exec bash mcphub/start-mcphub.sh
