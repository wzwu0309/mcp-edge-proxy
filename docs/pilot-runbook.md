# MCPHub Pilot Runbook

状态：本地 pilot / 非生产  
日期：2026-11-27

## 1. Pilot 要回答的问题

1. MCPHub 是否能稳定连接本地 streamable-HTTP MCP upstream。
2. trilium 是否能通过 static `Authorization` header 接入。已验证：是。
3. 现有 DSH gateway `/mcp` 是否能作为 upstream 接入。
4. 组合 group 是否能作为普通 MCP server 被 ChatGPT Web 使用。
5. MCPHub OAuth 的 DCR + PKCE + consent + refresh token 是否和 ChatGPT Web 兼容。
6. 是否接受 MCPHub 的运维面、secret 存储和 dashboard/user model。
7. 是否能把现有公网入口切换到 MCPHub 独立 hostname。

## 2. 本地 smoke

```bash
npm install --registry=https://registry.npmmirror.com
npm run smoke
npm run smoke:oauth
```

已验证语义：

```text
POST /mcp/demo initialize
POST /mcp/demo notifications/initialized
POST /mcp/demo tools/list
POST /mcp/demo tools/call
GET  /.well-known/oauth-authorization-server
POST /oauth/register
GET/POST /oauth/authorize
POST /oauth/token           # authorization_code + PKCE
POST /oauth/token           # refresh_token
```

期望组合工具名：

```text
demo-alpha-echo_alpha
notes-echo_beta
```

额外已验证：

- static upstream header `X-Upstream-Test` 会到达 demo upstream；
- downstream OAuth bearer token 不会默认到达 upstream；
- OAuth access token 可以调用 bearer-protected `/mcp/demo`；
- refresh token grant 能返回新 access token。
- MCPHub 重启后 refresh token 仍能换新 access token，且新 token 能 initialize MCP。
- 人工 hot-reload 验证：编辑 settings 中 group 成员后，新 session 的 tools/list 按新配置过滤。

这验证的是 local composition + local OAuth flow；真实 trilium 验证见下文，DSH 和 ChatGPT Web 仍未验证。

## 3. 配置模型

模板：`config/mcp_settings.example.json`

运行时：`data/mcp_settings.json`

启动脚本首次运行会复制模板：

```bash
cp config/mcp_settings.example.json data/mcp_settings.json
```

不要提交 `data/mcp_settings.json`。MCPHub 会把 OAuth client/token 等运行时状态写回 settings 文件。

### demo upstream

```json
"demo-alpha": {
  "type": "streamable-http",
  "url": "http://127.0.0.1:39101/mcp",
  "enabled": true,
  "owner": "admin"
}
```

### trilium upstream

```json
"trilium": {
  "type": "streamable-http",
  "url": "http://127.0.0.1:37840/mcp",
  "enabled": false,
  "owner": "admin",
  "headers": {
    "Authorization": "Bearer ${TRILIUM_ETAPI_TOKEN}"
  }
}
```

启用步骤：

1. 把真实 token 放进 `.env`：
   ```bash
   TRILIUM_ETAPI_TOKEN=...
   ```
2. 在 `data/mcp_settings.json` 把 `trilium.enabled` 改为 `true`。
3. 重启 MCPHub。不要把连接级热更新当作已验证能力。

已执行验证：

```bash
npm run smoke:trilium
```

验证结果：

- `/mcp/trilium` initialize 成功；
- `tools/list` 返回 23 个 trilium tools；
- read-only `get_help_toc` tools/call 成功；
- `/mcp/workbench` 能作为 composed group 暴露 `trilium-` 前缀工具；
- composed `/mcp/workbench` 中调用 `trilium-get_help_toc` 成功；
- `/mcp/notes-readonly` 只暴露 curated read-only trilium tools，未暴露 `delete/edit/move/set` 等写工具。

注意：`smoke-trilium.sh` 为了隔离验证 upstream，会在临时 settings 中关闭 MCPHub bearer auth；这不代表公网部署应该关闭认证。client-facing OAuth 已由 `npm run smoke:oauth` 独立验证。

### DSH upstream

```json
"dsh": {
  "type": "streamable-http",
  "url": "http://127.0.0.1:8766/mcp",
  "enabled": false,
  "owner": "admin"
}
```

当前不能直接假设可用，因为现有 gateway `/mcp` 受 OAuth 保护。可选路径：

1. **upstream OAuth**：让 MCPHub 作为 OAuth client 走现有 gateway 的 DCR/authorize/token/refresh。需要真实联调。
2. **loopback trusted adapter**：修改现有 gateway，增加明确的 loopback-only/no-auth/trusted-edge mount。MCPHub 是唯一公网 OAuth authority。这是更简单的长期方向，但需要改 gateway。
3. **static token**：不推荐，除非现有 gateway 专门引入受控长期 service credential。


## 3.1 对外暴露面建议

trilium 的完整 tool surface 包含写和删除能力，例如 `delete_note`、`edit_note_content`、`move_note`。在公网暴露前，不建议默认把完整 `workbench` 直接给通用聊天客户端。当前模板增加了 `notes-readonly` group，用 alias `notes` 暴露只读能力：

```text
/mcp/notes-readonly
```

已验证其中不包含：

```text
notes-delete_note
notes-set_note_content
notes-edit_note_content
notes-rename_note
notes-delete_attribute
notes-move_note
```

如果未来需要写操作，建议单独建立 explicit-write group，并按业务场景挑选最小工具集，而不是暴露 `tools: "all"`。

## 4. SSRF / loopback

MCPHub 默认会阻断 loopback upstream。模板已配置：

```json
"network": {
  "allowedCidrs": ["127.0.0.0/8", "::1/128"]
}
```

这应被理解为本机 trusted upstream 的显式例外，不要扩大成任意内网或全网放行。

## 5. OAuth 验证清单

本地自动 smoke 已验证 1-7：

1. `GET /.well-known/oauth-authorization-server` 返回正确 issuer。
2. `POST /oauth/register` 创建 public client。
3. authorize consent 可通过 dashboard JWT 完成。
4. redirect URI 能收到 authorization code。
5. `/oauth/token` 能用 PKCE verifier 换 token。
6. access token 能调用 `/mcp/demo` 并完成 tools/list/tools/call。
7. refresh token 能轮换并返回新 access token。

仍需验证：

8. 浏览器真实交互式 login/consent 体验。
9. ChatGPT Web 的 DCR/metadata/redirect/tool-call 全流程。
10. upstream server 连接参数变更后的热重建；当前操作建议仍是重启。

不要只用本地 curl 推断 ChatGPT Web 兼容；最终仍必须用真实 ChatGPT Web 实测。

## 6. Cloudflare 暴露建议

优先使用独立 hostname：

```text
https://<hub-host>/mcp/workbench
```

不要用复杂 path rewrite 作为第一版。

可选实现：

### named tunnel ingress

```yaml
ingress:
  - hostname: hub.example.com
    service: http://localhost:39100
  - service: http_status:404
```

同时配置：

```bash
INSTALL_BASE_URL=https://hub.example.com
```

### Worker host routing

如果需要保留 Worker 层，可按 hostname 分发到不同 tunnel/service。避免第一版做 `/hub` path rewrite。

## 7. ChatGPT Web 验证清单

1. ChatGPT 添加 custom MCP server，URL 使用：
   ```text
   https://<hub-host>/mcp/workbench
   ```
2. 验证 discovery 是否拿到正确的 protected-resource metadata。
3. 验证 DCR 是否成功。
4. 验证 authorize redirect/browser consent 是否成功。
5. 验证 token exchange 和首次 tools/list。
6. 调用一个 read-only upstream tool。
7. 等 access token 过期后验证 refresh。
8. 重启 MCPHub 后重复一次 tool call。

## 8. 已知风险

- MCPHub 是完整 control plane，运维面大。
- 文件模式会把 OAuth 状态写回 settings 文件。
- group capability filter 的 hot reload 已做本地验证；upstream server 连接参数修改后的连接级热更新不能假设可靠，先以重启为准。
- group/server route segment 冲突时 group 优先。
- 高级 MCP 能力（elicitation、sampling、roots、复杂 notifications）未必等价于自研 composer 的语义。
- 当前 demo upstream 是最小 JSON-RPC fake，只用于 smoke，不是完整 MCP SDK server。

## 9. Pilot 后决策标准

建议 adopt MCPHub 的条件：

- trilium upstream 可稳定调用：已完成本地验证。
- DSH upstream 至少有一种可接受集成方式。
- ChatGPT Web OAuth + tools/list + tools/call 真实通过。
- refresh/restart 可接受。
- secret 存储和 dashboard 运维可接受。
- 独立 hostname topology 可接受。

任一关键项失败，则回到自研 minimum viable composer，并复用 MCPHub 的 group/config 语义。
