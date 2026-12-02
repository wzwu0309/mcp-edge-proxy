# 架构选型与调研摘要

本仓库的架构定位、暴露语义、开源 MCP proxy/gateway 选型调研结论，以及架构边界与权衡。

## 1. 架构定位

```text
MCP client（如 ChatGPT Web）
  -> https://<your-worker>.workers.dev/mcp/<group>   ← Cloudflare Worker 反代（稳定公网入口）
  -> Quick Tunnel（临时地址轮换，对客户端不可见）
  -> 本机 MCPHub :39100                               ← OAuth、路由、能力组合
       └─ 本机 MCP servers（例如 Trilium、其他本地工具）
```

- **核心控制面是锁定版本的 `@samanhappy/mcphub` npm 发行包**——不 vendor、不 fork、不构建上游源码，升级路径是改 `mcphub/package.json` 中的版本号后重新 `npm ci`。
- **本仓库只做薄部署封装**：Cloudflare Worker + Quick Tunnel 提供稳定公网入口（解决 tunnel 地址轮换对客户端不可见的问题）、`start.mjs` 一键初始化与部署、三层凭据隔离（`ADMIN_SECRET` / `ADMIN_PASSWORD` / upstream token）。
- 选择这个形态的原因：MCPHub 已经把"多 upstream 聚合 + capability 裁剪 + 内置 OAuth authorization server（DCR + PKCE + refresh token）"做成了成熟产品语义，自研 composer 的工程量远高于接入成本；缺的那块只是"稳定公网暴露"，恰好是薄封装能补上的。

## 2. 两种暴露语义

| 模式 | 端点 | 语义 | 适用场景 |
|---|---|---|---|
| **Passthrough（单上游直通）** | `/mcp/<server>` | edge 不重组能力，upstream 自己的 initialize/session/tool surface 原样暴露 | 只想把某一个本地 MCP server 安全地暴露出去；语义最忠实、最容易排查 |
| **Composed（组合暴露）** | `/mcp/<group>` | edge 作为 MCP client 连接多个 upstream，按 group 规则重新暴露 capability 子集 | 把多个 upstream 的部分工具组合成面向特定场景的 endpoint；最小权限裁剪 |

两者并存而非互替：passthrough 对单 upstream 更忠实、更少协议损耗；composed 才能做能力筛选与聚合。需要最小权限暴露时（如只读端点），用 composed group 配 `tools` 白名单。

## 3. 开源 MCP Proxy / Gateway 选型对比

先区分两类产品形态：

1. **透明 HTTP reverse proxy**：不解析/重写 JSON-RPC；upstream 自己持有 initialize、capability、`mcp-session-id`、SSE stream。`sigbit`、`xnyzer` 属此类。
2. **MCP-aware aggregator / composer**：gateway 自己作为 MCP server，同时作为 MCP client 连接 upstream，重新初始化、聚合/路由/命名空间化能力。MCPHub、R0Wi、mspstack、tbxark、loglux 基本属此类。

调研结论（基于 GitHub 一手源码/文档，stars 为调研时近似快照）：

| 项目 | 形态 | 成熟度 / License | 命名路由 | client OAuth/DCR | upstream 凭据注入 | 要点 |
|---|---|---|---|---|---|---|
| [samanhappy/mcphub](https://github.com/samanhappy/mcphub) | aggregator/composer | ~2.7k stars，Apache-2.0，活跃 | `/mcp/{server}`、`/mcp/{group}` 及 user 变体 | 内置 OAuth AS：DCR、PKCE、refresh token | `headers` + 可选 `passthroughHeaders`；`allowAuthorizationPassthrough` 默认关 | 功能最全的 control plane：group capability 选择、alias、`preserveToolNames`、tools/prompts/resources 白名单 |
| [sigbit/mcp-auth-proxy](https://github.com/sigbit/mcp-auth-proxy) | 透明反代 | ~191 stars，MIT，活跃 | 单 target（无多 upstream） | OAuth 2.1/OIDC、PKCE、`/.idp/register` DCR | `PROXY_BEARER_TOKEN` / `PROXY_HEADERS`；默认剥离 inbound `Authorization` | 最贴近"公网 OAuth → 本地 HTTP upstream + 服务端凭据注入"的轻量实现；自称验证 ChatGPT Web/Desktop（受 search/fetch 工具前提约束）；要求独占 public origin 根路径 |
| [xnyzer/mcp-oauth-gateway](https://github.com/xnyzer/mcp-oauth-gateway) | 透明反代 | 0 stars，Apache-2.0，pre-1.0（sigbit hard fork） | 明确 exactly one upstream | CIMD-first + DCR fallback、PKCE、passkey | static bearer/custom headers；默认不透传 | 设计现代但极新、无社区验证，作 spec/reference 价值高于作依赖 |
| [loglux/authmcp-gateway](https://github.com/loglux/authmcp-gateway) | JSON-RPC mediation | ~13 stars，MIT，新 | `POST /mcp/{server_name}` | OAuth + DCR | `bearer`/`basic`，无 arbitrary static headers | 只注册 GET/POST；解析 upstream SSE 但非端到端透传 |
| [R0Wi/mcp-gateway](https://github.com/R0Wi/mcp-gateway) | aggregator | ~2 stars，极新；LICENSE 为 AGPL-3.0 而 `pyproject.toml` 标 MIT（元数据冲突） | 单聚合 `/mcp`，backend 能力按名加前缀 | OAuth 2.1、PKCE、DCR、CIMD | `bearer`、arbitrary `headers`、upstream OAuth；显式禁止 inbound headers 进 upstream | 安全语义优秀且较轻；极新、许可需澄清、无 per-upstream 路由 |
| [mspstack/mcp-gateway](https://github.com/mspstack/mcp-gateway) | aggregator + 治理 | ~2 stars，MIT，很新 | 单聚合 `/mcp` | OIDC resource server + DCR facade | headers/env/secret refs（OpenBao/Key Vault） | 设计成熟但治理面大；resources/prompts federation 仍在 roadmap |
| [tbxark/mcp-proxy](https://github.com/tbxark/mcp-proxy) | per-server upstream manager | ~747 stars，MIT，活跃 | server key 成为 `/<name>/mcp`、`/<name>/sse` | client-facing 是静态 `authTokens`，非 OAuth AS | upstream `headers`、upstream 交互式 OAuth | 成熟实用，有 tool filtering，但不是可配置的 multi-server composed endpoint，不适合公网 OAuth edge |
| [sparfenyuk/mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) | transport bridge | ~2.8k stars，MIT，活跃 | named **stdio** server `/servers/<name>/` | 无 OAuth AS（shared static bearer） | URL 模式支持 `--headers` | 主要解决 stdio↔SSE/HTTP 转换；session/404/close 语义是高价值参考 |
| [microsoft/mcp-gateway](https://github.com/microsoft/mcp-gateway) | aggregator/K8s control plane | ~928 stars，MIT，活跃 | `/adapters/{name}/mcp` | 非自包含 AS，绑定 Entra ID | Key Vault 注入 upstream headers | 企业/Kubernetes 路线，不适合本机轻量 edge |

**选型结论**：

- 只需要"公网 OAuth + 单 upstream 透明透传"时，`sigbit/mcp-auth-proxy` 是最佳参考实现（注意其独占 origin 根路径的限制）。
- 需要"多 upstream 组合 + 工具级筛选 + 内置 OAuth/DCR"时，`MCPHub` 是目前最成熟的开源实现——本仓库据此选型。
- 没有任何项目能零改造同时满足：capability composition、服务端凭据隔离、轻量自托管运维与自定义拓扑；这就是为什么本仓库只做薄封装而不是再自研或换形。

## 4. 架构边界与权衡

- **控制面运维面**：MCPHub 是完整 control plane（dashboard、多用户、smart routing、market 等），攻击面与升级审查面远大于一个 thin adapter。这是接受的主要架构成本；通过最小权限 group、loopback-only 绑定和 gitignore 运行时状态收敛。
- **独占 origin 的 OAuth root namespace**：MCPHub 的 `/oauth/*`、`/.well-known/*` 挂在根路径，应给它独占 public origin（独立 Worker 或独立 Named Tunnel hostname），不建议与其他服务共享域名做路径改写。
- **高级 MCP 特性依赖上游演进**：elicitation、sampling、roots、复杂 notifications 等双向能力的组合语义取决于 MCPHub 上游实现，不能假定与自研 composer 等价；选型后随上游版本演进跟踪。
- **Quick Tunnel vs Named Tunnel**：Quick Tunnel 部署快但官方不支持 SSE、可能受限流/代理干扰，适合验证；Named Tunnel 提供独立固定域名且可省掉 Worker 反代层，是长期形态。详见 [routing-and-operations.md](routing-and-operations.md#5-长期公网演进cloudflare-named-tunnel)。
