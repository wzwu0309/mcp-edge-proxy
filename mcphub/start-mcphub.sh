#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [[ ! -x node_modules/.bin/mcphub ]]; then
  echo "MCPHub is not installed. Run: npm ci --prefix mcphub --registry=https://registry.npmmirror.com (from the repository root)" >&2
  exit 1
fi

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

umask 077
export PORT="${PORT:-39100}"
export MCPHUB_HOST="${MCPHUB_HOST:-127.0.0.1}"
export INSTALL_BASE_URL="${INSTALL_BASE_URL:-http://127.0.0.1:$PORT}"
if [[ -z "${MCPHUB_SETTING_PATH:-}" ]]; then
  export MCPHUB_SETTING_PATH="$ROOT/data/mcp_settings.json"
  mkdir -p data
  if [[ ! -f "$MCPHUB_SETTING_PATH" ]]; then
    cp -n config/mcp_settings.example.json "$MCPHUB_SETTING_PATH"
  fi
fi

printf 'Starting MCPHub on %s:%s\nSettings: %s\n' "$MCPHUB_HOST" "$PORT" "$MCPHUB_SETTING_PATH"
exec node_modules/.bin/mcphub
