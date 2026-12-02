#!/usr/bin/env bash
# Internal first-run init helper, invoked by start.sh on every launch.
# Seeds missing .env files, generates purely-local secrets, and reports
# which externally-managed values still need manual filling. Idempotent:
# never overwrites an existing real value.
set -euo pipefail
set +x 2>/dev/null || true

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

seed_if_missing() {
  local target="$1"
  local example="$2"
  if [ ! -f "$target" ]; then
    if [ ! -f "$example" ]; then
      echo "missing template: $example" >&2
      exit 1
    fi
    cp "$example" "$target"
    chmod 600 "$target"
    echo "$target: seeded from $example"
  fi
}

key_state() {
  python3 - "$1" "$2" <<'PY'
import re
import sys

path, key = sys.argv[1], sys.argv[2]
key_b = key.encode('ascii')
pattern = re.compile(rb'^' + re.escape(key_b) + rb'=(.*)$')
try:
    with open(path, 'rb') as fh:
        data = fh.read()
except OSError as exc:
    print('error')
    sys.exit(0)

for raw in data.splitlines():
    match = pattern.match(raw)
    if not match:
        continue
    value = match.group(1).strip()
    inner = value
    if len(value) >= 2 and value[:1] == value[-1:] and value[:1] in (b'"', b"'"):
        inner = value[1:-1]
    if len(inner) == 0:
        print('empty')
    elif inner == b'change-me-local-only':
        print('placeholder')
    else:
        print('set')
    sys.exit(0)
print('absent')
PY
}

write_key_value() {
  local file="$1"
  local key="$2"
  local value="$3"
  SETUP_VALUE="$value" python3 - "$file" "$key" <<'PY'
import os
import re
import sys

path, key = sys.argv[1], sys.argv[2]
value = os.environ['SETUP_VALUE'].encode('ascii')
key_b = key.encode('ascii')
pattern = re.compile(rb'^' + re.escape(key_b) + rb'=(.*)$')
replacement = key_b + b'=' + value

with open(path, 'rb') as fh:
    data = fh.read()

lines = data.splitlines(keepends=True)
out = []
replaced = False
for line in lines:
    if line.endswith(b'\r\n'):
        body, ending = line[:-2], b'\r\n'
    elif line.endswith(b'\n'):
        body, ending = line[:-1], b'\n'
    elif line.endswith(b'\r'):
        body, ending = line[:-1], b'\r'
    else:
        body, ending = line, b''
    if not replaced and pattern.match(body):
        out.append(replacement + ending)
        replaced = True
    else:
        out.append(line)

if not replaced:
    if out and not out[-1].endswith((b'\n', b'\r')):
        out[-1] += b'\n'
    out.append(replacement + b'\n')

with open(path, 'wb') as fh:
    fh.write(b''.join(out))
PY
}

generate_hex() {
  local bytes="$1"
  local chars="$2"
  local value
  if ! command -v openssl >/dev/null 2>&1; then
    echo "openssl is required to generate secrets" >&2
    exit 1
  fi
  value="$(openssl rand -hex "$bytes")"
  if [ "${#value}" -ne "$chars" ]; then
    echo "openssl returned an invalid secret length" >&2
    exit 1
  fi
  case "$value" in
    *[!0123456789abcdef]*)
      echo "openssl returned a non-hex secret" >&2
      exit 1
      ;;
  esac
  printf '%s' "$value"
}

ensure_secret() {
  local file="$1"
  local key="$2"
  local bytes="$3"
  local chars="$4"
  local placeholder="${5:-}"
  local state
  local value

  state="$(key_state "$file" "$key")"
  case "$state" in
    absent|empty)
      value="$(generate_hex "$bytes" "$chars")"
      write_key_value "$file" "$key" "$value"
      chmod 600 "$file"
      echo "$file: generated $key"
      ;;
    placeholder)
      if [ -n "$placeholder" ]; then
        value="$(generate_hex "$bytes" "$chars")"
        write_key_value "$file" "$key" "$value"
        chmod 600 "$file"
        echo "$file: generated $key"
      else
        echo "$file: kept existing $key"
      fi
      ;;
    set)
      echo "$file: kept existing $key"
      ;;
    *)
      echo "could not inspect $key in $file" >&2
      exit 1
      ;;
  esac
}

key_needs_manual() {
  # True when the key is empty or still holds an angle-bracket template
  # placeholder (e.g. https://mcphub.<account-subdomain>.workers.dev).
  python3 - "$1" "$2" <<'PY'
import re
import sys

path, key = sys.argv[1], sys.argv[2]
key_b = key.encode('ascii')
pattern = re.compile(rb'^' + re.escape(key_b) + rb'=(.*)$')
try:
    with open(path, 'rb') as fh:
        data = fh.read()
except OSError:
    sys.exit(0)

for raw in data.splitlines():
    match = pattern.match(raw)
    if not match:
        continue
    value = match.group(1).strip()
    inner = value
    if len(value) >= 2 and value[:1] == value[-1:] and value[:1] in (b'"', b"'"):
        inner = value[1:-1]
    sys.exit(0 if len(inner) == 0 or b'<' in inner or b'>' in inner else 1)
sys.exit(0)
PY
}

seed_if_missing "mcphub/.env" "mcphub/.env.example"
ensure_secret "mcphub/.env" "ADMIN_PASSWORD" 16 32 "change-me-local-only"

seed_if_missing "cloudflare/worker/.env" "cloudflare/worker/.env.example"

# ADMIN_SECRET is a shared secret whose authoritative copy lives in the
# Cloudflare dashboard — the local file is a manual copy, like WORKER_PUBLIC_URL.
manual_keys=""
if key_needs_manual "cloudflare/worker/.env" "ADMIN_SECRET"; then
  manual_keys="ADMIN_SECRET"
fi
if key_needs_manual "cloudflare/worker/.env" "WORKER_PUBLIC_URL"; then
  if [ -n "$manual_keys" ]; then
    manual_keys="$manual_keys WORKER_PUBLIC_URL"
  else
    manual_keys="WORKER_PUBLIC_URL"
  fi
fi
if key_needs_manual "mcphub/.env" "INSTALL_BASE_URL"; then
  if [ -n "$manual_keys" ]; then
    manual_keys="$manual_keys INSTALL_BASE_URL"
  else
    manual_keys="INSTALL_BASE_URL"
  fi
fi
if [ -n "$manual_keys" ]; then
  echo "Summary: still need manual values: $manual_keys"
else
  echo "Summary: no manual values are empty."
fi
