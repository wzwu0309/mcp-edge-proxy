# 路由、工具筛选与运维指南

MCPHub 的实用操作手册：路由模型、上游接入、能力裁剪、运行时行为边界、公网演进与验证清单。配置以锁定版本 `@samanhappy/mcphub` 的声明式 `mcp_settings.json` 为准。

## 1. 路由模型与暴露方式

MCPHub 的路由由两层配置决定：

```text
mcpServers（怎么连 upstream、用什么凭据）
  -> groups（按场景组合与裁剪 capability）
       -> /mcp/<group>   组合暴露（composed virtual MCP server）
       -> /mcp/<server>  单上游直通（passthrough）
```

- `/mcp/<group>` 把多个 upstream 的部分能力组合成一个 MCP endpoint；`/mcp/<server>` 把单个 upstream 原样暴露为 endpoint。同名冲突时 **group 优先**。
- 配置可以通过 Dashboard UI（`http://127.0.0.1:39100/` 或公网 Worker 域名）可视化编辑，也可以直接编辑运行时文件 `mcphub/data/mcp_settings.json`（首次启动自动从 `mcphub/config/mcp_settings.example.json` 复制）。
- `mcphub/data/mcp_settings.json` 是运行时文件：MCPHub 会把 OAuth client/token 等状态回写进去。它已被 `.gitignore` 排除，**不要提交**。

## 2. 上游接入与凭据隔离

- upstream `type` 支持 `streamable-http`、`sse`、`stdio`。本地 HTTP upstream 用 `streamable-http` 即可。
- 上游密钥放在 `mcphub/.env`，配置里以 `${ENV_VAR}` 引用注入 `headers`：

  ```json
  "headers": {
    "Authorization": "Bearer ${TRILIUM_ETAPI_TOKEN}"
  }
  ```

- **默认 anti-passthrough**：客户端的 OAuth bearer token 不会透传给 upstream（`allowAuthorizationPassthrough` 默认关闭）。downstream token 与 upstream credential 是两套体系。
- 如需透传特定非认证业务头（如对话 ID），用 `passthroughHeaders` 白名单显式声明；**绝不转发 `Authorization` 或 `Cookie`**。

## 3. 工具筛选与命名空间（Capability Curation）

- **命名空间前缀**：group 成员设置 `alias` 后，对外工具名变为 `<alias>-<tool>`（如 `notes-search_notes`）；未设 `alias` 时使用 `<server>-<tool>`。
- **`preserveToolNames: true`**：该字段属于 **group 的单个 server 条目**（`servers[].preserveToolNames`），不是 group 顶层字段。置为 `true` 时剥掉 `<server>-` 前缀、对外保留上游工具原名（仅建议单上游 group 使用，多上游易撞名）。
- **`tools` 白名单 vs `"all"`**：`tools` 填显式数组只暴露指定工具——这是**快照**，上游以后新增的工具不会自动暴露；填 `"all"` 则暴露全部。`prompts`、`resources` 同理。
- **最小权限原则**：公网端点建议只读优先。以 Trilium 为例，模板中的 `notes-readonly` group 用 alias `notes` 只放行读/查工具（`search_notes`、`get_note`、`get_note_content` 等），剔除 `delete_note`、`edit_note_content`、`set_note_content`、`move_note` 等写/删工具；写能力应单独建组按需挑选，不要直接 `tools: "all"`。

## 4. 运行时行为与安全边界

- **热更新边界**：修改 `groups` 成员后，**新建立**的 MCP session 按新配置过滤；但新增、修改或启停 upstream 等连接级改动需要**重启 MCPHub**，不要当作热更新能力。
- **`install.baseUrl` 覆盖陷阱**：运行时 `mcp_settings.json` 中的 `systemConfig.install.baseUrl` 优先级高于环境变量 `INSTALL_BASE_URL`。模板已省略该字段；若 OAuth metadata 的 `issuer` 异常，优先排查 settings 中是否写入了旧值。
- **`ADMIN_PASSWORD` 仅首次生效**：只在用户库为空的首次启动时生效一次，之后修改 `.env` 不覆盖已有密码，需在 Dashboard 内修改。
- **SSRF / loopback**：MCPHub 默认阻断回环地址 upstream。模板通过 `systemConfig.network.allowedCidrs` 显式放行 `127.0.0.0/8` 与 `::1/128`——这是本机 trusted upstream 的例外，不要扩大成任意内网或全网放行。
- **Worker 与管理面边界**：Cloudflare Worker 只做反代、不是访问控制层，必须保持 `enableBearerAuth: true` 与 `oauthServer.enabled: true`。注意 `DISABLE_WEB` 不等同于关闭管理 API；如需更细粒度的公网路径收敛，应在边缘层（Worker/防火墙）限制。

## 5. 长期公网演进：Cloudflare Named Tunnel

- Quick Tunnel [官方不支持 SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/#limitations)，且可能受出口限流或本机代理干扰。它是快速验证手段，不是长期公网方案。
- 需要 SSE 或更高稳定性时，建议换用 Named Tunnel（独立固定域名）：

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

  （只有这种脱离 `start.mjs` 的手工拓扑才需要手配——quick tunnel 路径下启动器会把 `WORKER_PUBLIC_URL` 自动注入 MCPHub 进程环境。）

  Named Tunnel 直连本机 MCPHub，可**省去 Worker 反代与 `/_upstream` 注册**整层。
- 无论哪条路径，都建议给 MCPHub 一个**独占 origin**：MCPHub 倾向独占根 OAuth 命名空间（`/oauth/*`、`/.well-known/*` 挂在根路径），不建议在共享域名下做 `/hub` 路径改写。

## 6. 公网接入验证清单

公网端点上线前后，按以下顺序做端到端检查：

1. `GET /.well-known/oauth-authorization-server` 返回的 `issuer` 等于公网 Worker/tunnel origin（不是 localhost 或 tunnel 临时地址）。
2. `GET /.well-known/oauth-protected-resource/mcp/<group>` 返回的 `resource` 等于完整公网 URL。
3. 未带 token 请求 MCP 端点返回 `401` 及 `WWW-Authenticate`。
4. 客户端完成 DCR + 浏览器 OAuth 授权 + PKCE token 交换。
5. `tools/list` 返回按 group 配置裁剪后的工具面。
6. 一个只读工具的 `tools/call` 调用成功。
7. access token 过期或 MCPHub 重启后，refresh token 能换取新 token 并重新 initialize。
