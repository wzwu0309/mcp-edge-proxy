# MCP Edge Proxy Pilot

这个目录是 MCPHub adopt/pilot 的隔离实验区，目标是验证：

> 是否可以用 MCPHub 作为新的公网 MCP edge/composition plane，把多个本地 MCP server 的部分能力组合成 OAuth-protected MCP endpoint。

当前不是生产实现，也不改变现有 `chatgpt-web-local-runtime` 的部署。

## 目标拓扑

```text
ChatGPT / Gemini / MCP client
  -> https://<mcphub-public-host>/mcp/<group>
  -> Cloudflare Tunnel 或 Worker
  -> 本地 MCPHub :39100
       ├─ trilium  -> http://127.0.0.1:37840/mcp
       ├─ dsh      -> http://127.0.0.1:8766/mcp
       └─ other local MCP servers
```

认证分两层：

```text
client -> MCPHub      使用 MCPHub OAuth
MCPHub -> upstream    使用服务端预先配置的 upstream credential
```

客户端不应持有 trilium/DSH 等 upstream 凭据。

## 当前目录内容

- `config/mcp_settings.example.json` — MCPHub 配置模板，不含真实 secret。
- `.env.example` — 环境变量模板。
- `scripts/start-mcphub.sh` — 启动本地 MCPHub。
- `scripts/demo-upstreams.js` — 两个最小 streamable-HTTP MCP demo upstream。
- `scripts/smoke-local.sh` — 本地 composition smoke test。
- `scripts/smoke-oauth.sh` / `scripts/oauth-flow-client.mjs` — 本地完整 OAuth flow smoke test。
- `scripts/smoke-trilium.sh` — 真实 trilium upstream 与 `/mcp/workbench` composition smoke test。
- `docs/pilot-runbook.md` — pilot 操作手册与验证清单。
- `docs/design-mcp-edge-proxy.md` — 设计决策脉络与目标架构。
- `docs/research-mcp-proxy-projects.md` — 同类开源项目调研。
- `docs/evaluation-mcphub-adaptation.md` — MCPHub 适配评估。
- `docs/README.md` — 文档索引与阅读顺序。

## 快速验证

要求：Node.js >= 22。

```bash
npm install --registry=https://registry.npmmirror.com
npm run smoke
npm run smoke:oauth

# 填好 .env 里的 TRILIUM_ETAPI_TOKEN 后：
npm run smoke:trilium
```

预期输出类似：

```text
smoke ok: /mcp/demo initialize + tools/list returned demo-alpha-echo_alpha, notes-echo_beta
smoke ok: OAuth authorization-server metadata exposes authorization/token/registration endpoints
oauth smoke ok: DCR + PKCE authorization code + bearer MCP initialize/tools/call + refresh token
oauth restart smoke ok: refresh token survived MCPHub restart and refreshed token can initialize MCP
```

这表示：

- MCPHub 能连接本地 streamable-HTTP upstream；
- `/mcp/demo` 能作为普通 MCP endpoint initialize；
- group composition 生效；
- OAuth metadata、DCR、PKCE authorization code、token exchange、refresh token 都可用；
- OAuth bearer token 能完成 MCP initialize/tools/list/tools/call；
- 配置里的 static upstream header 会注入上游；
- downstream bearer token 没有默认透传到 upstream。
- MCPHub 重启后 refresh token 仍可换取新 access token。
- 真实 trilium upstream 已通过 static `Authorization` header 接入，`/mcp/trilium` 可 initialize/tools/list/tools/call。
- `/mcp/workbench` 已验证能以 `trilium-` prefix 暴露并调用组合后的 trilium tools。
- `/mcp/notes-readonly` 已验证 capability curation：只暴露 read-only trilium tools，不暴露 delete/edit/move/set 等写工具。
- 另做过一次人工 hot-reload 验证：编辑 settings 中 group 成员后，新 session 的 tools/list 会按新 group 过滤；但 upstream 连接级变更仍建议重启。

## 启动交互式 pilot

先启动 demo upstream：

```bash
npm run upstreams
```

另开一个终端：

```bash
cp .env.example .env
npm start
```

默认地址：

```text
Dashboard:   http://127.0.0.1:39100/
Demo group:  http://127.0.0.1:39100/mcp/demo
Workbench:   http://127.0.0.1:39100/mcp/workbench
Read-only:   http://127.0.0.1:39100/mcp/notes-readonly
```

首次 dashboard 用户名通常是 `admin`，密码来自 `.env` 的 `ADMIN_PASSWORD` 或 MCPHub 启动日志。

## 安全边界

`data/mcp_settings.json` 是运行时文件，已被 `.gitignore` 排除。不要提交它，因为 MCPHub 可能把 OAuth client/token/upstream token 持久化进去。

真实 secret 放在 `.env`，例如：

```bash
TRILIUM_ETAPI_TOKEN=...
```

配置中只保留引用：

```json
"Authorization": "Bearer ${TRILIUM_ETAPI_TOKEN}"
```

## 重要限制

- 本地 upstream 默认会被 MCPHub SSRF guard 阻断；配置里已显式允许 `127.0.0.0/8` 和 `::1/128`。
- 这只是 local pilot。真实 trilium 已验证；Cloudflare public hostname、DSH upstream OAuth/loopback trust、ChatGPT Web connector 还没有端到端验证。
- MCPHub 是完整 control plane，不是 thin adapter。是否长期采用要依据 pilot 结果决定。
