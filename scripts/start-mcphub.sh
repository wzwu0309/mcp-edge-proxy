#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [[ ! -x node_modules/.bin/mcphub ]]; then
  echo "MCPHub is not installed. Run: npm install --registry=https://registry.npmmirror.com" >&2
  exit 1
fi

mkdir -p data logs
if [[ ! -f data/mcp_settings.json ]]; then
  cp config/mcp_settings.example.json data/mcp_settings.json
  echo "Created data/mcp_settings.json from config/mcp_settings.example.json"
fi

export PORT="${PORT:-39100}"
export MCPHUB_SETTING_PATH="${MCPHUB_SETTING_PATH:-$ROOT/data/mcp_settings.json}"

# MCPHub itself loads .env via dotenv. This shell export also makes values visible
# to configuration expansion and to operators inspecting the process environment.
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

echo "Starting MCPHub on port ${PORT}"
echo "Settings: ${MCPHUB_SETTING_PATH}"
echo "Dashboard: http://127.0.0.1:${PORT}/"
echo "Demo group MCP endpoint: http://127.0.0.1:${PORT}/mcp/demo"
exec node_modules/.bin/mcphub
