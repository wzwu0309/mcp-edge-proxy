# Cloudflare setup

English | [中文](../zh-CN/cloudflare.md)

The Worker façade provides a **stable public origin** for remote MCP
connectors while the quick tunnel rotates. One-time setup in the
Cloudflare dashboard; the free tier is more than enough (100k
requests/day, KV included).

```
start.mjs ──PUT /_upstream──> Worker (mcphub.<you>.workers.dev)
                                       │  stores tunnel URL in KV (UPSTREAM)
                                       ▼
MCP clients ──all other requests──>  proxied verbatim to the current tunnel → local MCPHub
```

> The screenshots were taken during the original deployment and some show
> the worker name `dsh-gw`; use `mcphub` as described below — the dashboard
> flow is identical.

## Steps

### 1. Create the Worker

**(1) [Cloudflare dashboard](https://dash.cloudflare.com) → Compute → Workers & Pages → Create application →**
![Workers & Pages → Create application](../images/create-worker-1.png)

**(2) Start with Hello World! →**
![Start with Hello World!](../images/create-worker-2.png)

**(3) Worker name `mcphub` → Deploy (ignore the hello-world code for now) →**
![Worker name + Deploy](../images/create-worker-3.png)

**(4) Open the worker → Edit code →**
![worker → Edit code](../images/create-worker-4.png)

**(5) Replace the entire contents with this repo's [`cloudflare/worker/_worker.js`](../../../cloudflare/worker/_worker.js) → Deploy**
![Paste _worker.js → Deploy](../images/create-worker-5.png)

### 2. Create the KV namespace

**[Cloudflare dashboard](https://dash.cloudflare.com) → Storage & databases → Workers KV → Create a KV namespace** — name it e.g.
`mcphub-upstream`. The namespace name is yours; what matters is the
**binding name** in the next step.
![Storage & databases → Workers KV](../images/create-kv-1.png)
![Create a KV namespace](../images/create-kv-2.png)

### 3. Bind KV to the Worker as `UPSTREAM`

**Back to the worker → Settings → Bindings → Add binding → KV namespace →**
variable name **`UPSTREAM`** (exact — the code reads `env.UPSTREAM`) →
select the `mcphub-upstream` you just created → save.
![worker → Settings → Bindings](../images/bind-upstream-1.png)
![Add binding](../images/bind-upstream-2.png)
![KV namespace binding](../images/bind-upstream-3.png)
![Variable name UPSTREAM + select namespace](../images/bind-upstream-4.png)

### 4. Add the `ADMIN_SECRET`

`ADMIN_SECRET` is **not a Cloudflare API token — it is a random passphrase you generate yourself**. Every time `start.mjs` obtains a new ephemeral tunnel address it calls `PUT /_upstream` with this passphrase to register the address with the Worker, so strangers can't repoint your public entry.

```bash
openssl rand -hex 32
```

**Back to the worker → Settings → Variables and Secrets → Add →**
type **Secret** → name **`ADMIN_SECRET`** →

Keep a copy of the value before saving — Cloudflare hides Secret values after saving, and the next step needs exactly the same value in `cloudflare/worker/.env` (the launcher does not auto-generate it).
![Variables and Secrets → Add](../images/admin-secret-1.png)
![Type Secret + name ADMIN_SECRET](../images/admin-secret-2.png)

### 5. Fill the local configuration

The worker's URL is shown on its overview page
(`https://mcphub.<subdomain>.workers.dev`) — the red-boxed field below:
![worker overview page workers.dev URL](../images/env-conf-1.png)

First create both local config files so later steps never hit a missing file: run `node start.mjs` once from the repo root — it auto-seeds `cloudflare/worker/.env` and `mcphub/.env` from their templates (and auto-generates MCPHub's `ADMIN_PASSWORD`), then lists the remaining manual values and exits. Alternatively copy both templates by hand: `cp cloudflare/worker/.env.example cloudflare/worker/.env && cp mcphub/.env.example mcphub/.env`.

Fill `cloudflare/worker/.env`:

```bash
WORKER_PUBLIC_URL=https://mcphub.<subdomain>.workers.dev
ADMIN_SECRET=<the same string as the Worker's secret>
# PROXY=http://127.0.0.1:7897   # if this machine cannot reach *.workers.dev directly
```

`INSTALL_BASE_URL` does not need configuring: the launcher injects
`WORKER_PUBLIC_URL` into MCPHub's process environment, so its OAuth metadata
advertises the stable Worker origin rather than the rotating tunnel URL.
Only set it manually when running MCPHub outside `start.mjs`.

## Verify

```bash
# KV binding + code wired? (expected: "upstream not registered yet", HTTP 503)
curl -i "$WORKER_PUBLIC_URL/"

# Admin endpoint protected? (expected: "forbidden", HTTP 403)
curl -i -X PUT "$WORKER_PUBLIC_URL/_upstream" \
  -H "Authorization: Bearer wrong" -d "https://x.trycloudflare.com"
```

Then run `node start.mjs` — its "published to worker
facade" line means the PUT succeeded. Final check (full chain Worker →
tunnel → MCPHub):

```bash
curl "$WORKER_PUBLIC_URL/.well-known/oauth-authorization-server"
# OAuth JSON; issuer should equal the Worker origin
curl "$WORKER_PUBLIC_URL/.well-known/oauth-protected-resource/mcp/notes-readonly"
# The resource field should equal "$WORKER_PUBLIC_URL/mcp/notes-readonly".
# (notes-readonly is the example group in the settings template — substitute
# any group name you have configured)
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| `KV binding UPSTREAM is not configured` (500) | binding missing or misnamed — must be exactly `UPSTREAM` |
| `upstream not registered yet` (503) after `start.mjs` | the `/_upstream` PUT failed — check `ADMIN_SECRET` and `PROXY` in `cloudflare/worker/.env` |
| `forbidden` (403) on PUT | secret mismatch between Worker and `cloudflare/worker/.env` |
| `ADMIN_SECRET is not configured` (500) | the `ADMIN_SECRET` secret is missing in the Worker's settings |
| Worker URL unreachable from your machine | network blocks `*.workers.dev` — set `PROXY=` in `cloudflare/worker/.env` (external clients are unaffected) |
| OAuth metadata advertises localhost or a tunnel URL as issuer | `INSTALL_BASE_URL` in `mcphub/.env` is not the Worker origin, or `systemConfig.install.baseUrl` in the settings file overrides it |

## Security notes

- TLS terminates at Cloudflare, so the Worker can read requests and
  responses. With the template configuration all MCP routes require MCPHub
  OAuth Bearer tokens; tunnel-URL leakage alone grants nothing.
- `ADMIN_SECRET` only guards `PUT /_upstream`; every other path is proxied
  verbatim. It is a tunnel-registration credential only — distinct from
  MCPHub's `ADMIN_PASSWORD` (the dashboard / OAuth login password), and the
  two must be different random values. A leaked secret lets an attacker
  repoint your façade at *their* upstream — rotate it if that ever happens
  (update both the Worker secret and `cloudflare/worker/.env`).
- KV stores exactly one value: the current tunnel origin. No credentials,
  no traffic data.
