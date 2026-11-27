# GitHub MCP proxy / gateway 开源项目调研

> **Provenance**: 本文从 `chatgpt-web-local-runtime/docs/` 迁移到本仓库。调研结论用于解释为什么优先评估 MCPHub；最新验证状态以 `docs/pilot-runbook.md` 为准。

**Date**: 2026-11-27  
**Status**: research note / 供 `docs/design-mcp-edge-proxy.md` 决策使用  
**Method**: 只以 GitHub 仓库元数据、README、文档、配置示例和源码为一手来源；stars/activity 是 2026-11-27 的近似快照，不代表质量。

**Scope update（v0.2）**: owner 后续补充目标：系统不仅要直通暴露单个 upstream，还要能把 m 个 MCP server 的 n 个 capability 组合成新的 MCP server，并且 exposure route 可配置。因此，本文中的“narrow reverse proxy 优先”只能视为 passthrough 子模式的结论；对 v0.2 的完整目标，MCP-aware aggregator/composer 比 sigbit 更接近核心需求，其中 MCPHub 的 group/capability selection 模型与需求最直接重合。

## 1. 总结论

**类似项目已经存在，而且比上一版笔记判断得更接近。最重要的遗漏是 [`sigbit/mcp-auth-proxy`](https://github.com/sigbit/mcp-auth-proxy)：它不是 aggregator，而是单 upstream 的透明 OAuth reverse proxy，安全语义与本文目标高度一致。**

但即使把 `sigbit/mcp-auth-proxy` 算进去，**仍没有一个项目能零改造替代本仓库现有的 ChatGPT-compatible OAuth + DSH gateway**：

- `sigbit`/`xnyzer` 都是**单 upstream**；没有 configurable multi-exposure route，也不能组合多个 upstream 的 capability。
- 它们不包含现有 DSH adapter，也不能直接迁移现有 OAuth client/state、Worker/cloudflared 拓扑和 `/chatgpt/mcp`、`/gemini/mcp`、`/mcp` 挂载面。
- MCPHub/R0Wi/mspstack/tbxark 多数是 **MCP-aware aggregator/proxy**：重新 initialize、维护上游 MCP client、聚合或重新暴露 tools/resources/prompts。对 v0.2 的 composed exposure 目标，这反而是更相关的产品形态；但它们的 route/control-plane/OAuth/DSH 集成方式仍不是我们的形状。
- ChatGPT Web 兼容性方面，`sigbit` README/docs 自称已验证 ChatGPT Web/Desktop；这是最接近的一手证据。其他项目多验证 Claude/Codex/Cursor，未见同等明确的 ChatGPT Web 验证。

因此建议修正为：

> **passthrough 子模式优先 reference/spike `sigbit/mcp-auth-proxy`；composed exposure 则应优先 spike/对照 MCPHub，其次参考 R0Wi/mspstack/tbxark。** 仍没有一个项目同时满足 configurable exposure route、capability composition、本仓库现有 OAuth/DSH adapter、Worker/tunnel 拓扑和轻量运维。注意 sigbit 的 ChatGPT 验证附带上游须实现 `search`/`fetch` 的限制，不能自动证明任意 upstream 可作为 ChatGPT connector。

## 2. 需求与关键语义

| 编号 | 需求 |
|---|---|
| R1 | client-facing OAuth/DCR/PKCE，适合公网 MCP client |
| R2 | 多 upstream / exposure route 可配置，例如 `/trilium/mcp`、`/workbench/mcp` |
| R3 | upstream `Authorization` / API key 留在服务端注入 |
| R4 | Streamable HTTP/SSE，尤其不能把 SSE 缓冲成普通 JSON 响应 |
| R5 | 能与现有 OAuth authority、DSH adapter、Worker/tunnel 共存 |
| R6 | 单 owner/self-hosted 可运维 |
| R7 | 能从多个 upstream 选择 tools/resources/prompts，组合成新的 virtual MCP server |

还必须区分两种产品语义：

1. **透明 HTTP reverse proxy**：不解析/重写 JSON-RPC；upstream 自己持有 initialize、capability、`mcp-session-id`、SSE stream。`sigbit`/`xnyzer` 属于此类。
2. **MCP-aware aggregator/proxy**：gateway 自己作为 MCP server，同时作为 MCP client 连接 upstream，重新初始化、聚合/路由/命名空间化能力。MCPHub/R0Wi/mspstack/tbxark/AuthMCP 基本属于此类。

v0.2 后的目标不是二选一：passthrough 仍适合单 upstream 原生暴露；但核心新增需求已经偏向第二类 MCP-aware composer。

## 3. 能力矩阵

| 项目 | 成熟度 / License | 命名 upstream 路由 | Streamable HTTP/SSE | client OAuth/DCR | server-side upstream headers | anti-passthrough | 结论 |
|---|---|---|---|---|---|---|---|
| [sigbit/mcp-auth-proxy](https://github.com/sigbit/mcp-auth-proxy) | 约191 stars，MIT，活跃 | **否；单 target**。URL upstream 保留原 path，stdio upstream 暴露为 `/mcp` | stdio/SSE/HTTP；HTTP 走透明 reverse proxy，`FlushInterval: -1` | 是；OAuth 2.1/OIDC/password，PKCE，`/.idp/register` DCR；未见 CIMD | 是；`PROXY_BEARER_TOKEN`、`PROXY_HEADERS` | 是；默认删除 inbound `Authorization`，仅显式 `PROXY_FORWARD_AUTHORIZATION=true` 才透传 | **最贴近 narrow proxy**；但无多 upstream，不能替代 DSH gateway |
| [xnyzer/mcp-oauth-gateway](https://github.com/xnyzer/mcp-oauth-gateway) | 0 stars，Apache-2.0，pre-1.0；`sigbit` hard fork | **否；SPEC 明确 exactly one upstream** | streamable HTTP/SSE passthrough；支持 2026 spec，同时可面向旧 upstream | 是；CIMD-first + DCR fallback、PKCE、passkey/OIDC | 是；`PROXY_BEARER_TOKEN`、`PROXY_HEADERS` | 是，默认不透传 | 语义也很贴近且更现代，但极新、无社区验证；自称 Claude web/iOS 已测，未见 ChatGPT 验证 |
| [samanhappy/mcphub](https://github.com/samanhappy/mcphub) | 约2.7k stars，Apache-2.0，活跃 | 是；`/mcp/{server}`，另有 group/user/smart routes | upstream/downstream 支持 stdio/SSE/Streamable HTTP，含 2026 协议工作 | 是；内置 OAuth authorization server、DCR、PKCE、bearer keys | 是；upstream `headers`；另有可选 `passthroughHeaders` | 默认不允许 `Authorization` passthrough；可显式开启 | 功能最全但非常重，是 control plane/aggregator，不是窄透明反代 |
| [loglux/authmcp-gateway](https://github.com/loglux/authmcp-gateway) | 约13 stars，MIT，新项目 | 是；`POST /mcp/{server_name}` | 只注册 GET/POST，无 DELETE；会解析 upstream SSE 响应，但不是端到端透明 streaming | 是；OAuth + DCR | **有限**：`auth_type` 为 bearer/basic，未见 arbitrary static headers | 是；重新构造 upstream headers，未转发 client token | 抽象接近，但协议实现偏旧且是 JSON-RPC mediation，不是透明反代 |
| [R0Wi/mcp-gateway](https://github.com/R0Wi/mcp-gateway) | 约2 stars，很新；`LICENSE` 是 AGPL-3.0，但 `pyproject.toml` 标 MIT，许可元数据冲突 | **否；只有聚合 `/mcp`**，backend 能力按名字 prefix | Streamable HTTP；声称同时支持 2026-07-28 与 handshake-era upstream/client | 是；OAuth 2.1、PKCE、DCR、CIMD | 是；`bearer`、arbitrary `headers`、upstream OAuth | 是；源码专门禁止 inbound headers 进入 upstream | 安全语义优秀且较轻，但许可需先澄清、极新，且无单 upstream 路由 |
| [mspstack/mcp-gateway](https://github.com/mspstack/mcp-gateway) | 约2 stars，MIT，很新 | **否；一个聚合 `/mcp`** | HTTP/stdio upstream，Streamable HTTP endpoint | 是；OIDC resource server + DCR authorization-server facade | 是；headers/env/OpenBao/Key Vault secret refs | 是，README 明确 anti-passthrough | 设计成熟但治理面大；resources/prompts federation 仍在 roadmap，OpenBao/Entra 不是硬依赖（env-only 可跑） |
| [tbxark/mcp-proxy](https://github.com/tbxark/mcp-proxy) | 约747 stars，MIT，活跃 | 是；server key 成为 `/<name>/mcp` 或 `/<name>/sse` | upstream stdio/SSE/Streamable HTTP；downstream SSE/Streamable HTTP | **否**；client-facing 是静态 `authTokens`。其 OAuth 是 gateway 作为 upstream OAuth client | 是；upstream `headers` | 实际上是：upstream client 独立持凭据；但未见像 R0Wi 那样的显式规范保证 | 成熟实用的 per-server upstream manager/reference；有过滤但不是一个可配置的 multi-server composed endpoint，也不适合作为公网 OAuth edge |
| [sparfenyuk/mcp-proxy](https://github.com/sparfenyuk/mcp-proxy) | 约2.8k stars，MIT，活跃 | **部分**；`/servers/<name>/` 只用于 named **stdio** servers | 重点是 stdio ↔ SSE/Streamable HTTP bridge | 否；inbound 只有 shared static bearer token，README 明确不等于 MCP OAuth | URL reverse-client 模式支持 `--headers` | 未见明确 anti-passthrough 保证 | 不是目标 gateway；但 session/404/close 语义是高价值参考 |
| [microsoft/mcp-gateway](https://github.com/microsoft/mcp-gateway) | 约928 stars，MIT，活跃 | 是；`/adapters/{name}/mcp` | 当前版本要求 MCP `2026-07-28`，不提供 legacy initialize/session/downgrade | 否（非 self-contained AS）；主要是 Entra ID 验证/角色授权 | sample proxy 支持 Key Vault 中的 upstream headers JSON | 结构上使用独立 workload/upstream secret，但 Kubernetes control plane 复杂 | 企业/Kubernetes 路线，不适合本机轻量 edge；协议口径也不匹配现有 2025 栈 |

## 4. 关键项目证据与修正

### sigbit/mcp-auth-proxy（上一版的重大遗漏）

一手来源：[README](https://github.com/sigbit/mcp-auth-proxy)、[configuration docs](https://github.com/sigbit/mcp-auth-proxy/blob/main/docs/docs/configuration.md)、[`pkg/proxy/proxy.go`](https://github.com/sigbit/mcp-auth-proxy/blob/main/pkg/proxy/proxy.go)、[`pkg/backend/transparent.go`](https://github.com/sigbit/mcp-auth-proxy/blob/main/pkg/backend/transparent.go)。

- README 明确称为 drop-in OAuth 2.1/OIDC gateway；URL upstream “proxied as-is”，stdio upstream 转为 `/mcp`。
- README/docs 自称已验证 Claude、Claude Code、**ChatGPT Web/Desktop**、GitHub Copilot、Cursor；ChatGPT 条目附带 “需要 search/fetch tools” 的限制。
- OAuth server metadata 包含 `registration_endpoint`；DCR 实现位于 `/.idp/register`，PKCE 强制。
- 默认删除 inbound `Authorization`；`PROXY_BEARER_TOKEN` / `PROXY_HEADERS` 在服务端注入；`PROXY_FORWARD_AUTHORIZATION` 默认 false。
- HTTP backend 使用 `httputil.ReverseProxy`，`FlushInterval: -1`，并处理 307/308 same-host redirect。
- 使用细节要 spike 验证：URL target 文档示例是 **backend host/base URL**（如 `http://localhost:8080`），不是任意 endpoint rewrite；Go [`httputil.ProxyRequest.SetURL`](https://pkg.go.dev/net/http/httputil#ProxyRequest.SetURL) 会把 target base path 与 inbound path 拼接。因此 trilium 若在 `/mcp`，通常应传 `http://127.0.0.1:37840` 并沿用 public `/mcp`，不能简单按 `http://127.0.0.1:37840/mcp` 指望路径不变，也没有 per-route path remapping。
- 更关键的部署限制：[`pkg/mcp-proxy/main.go`](https://github.com/sigbit/mcp-auth-proxy/blob/main/pkg/mcp-proxy/main.go) 明确拒绝带 path 的 `external-url`（`external URL must not have a path`）。也就是说一个 sigbit 实例预期拥有整个 public origin 的根命名空间；它不能自然挂成我们现有 Worker origin 下的 `/proxy/trilium/`。若直接使用，HTTP upstream 的 public `/mcp` 还会和现有 DSH canonical `/mcp` 冲突。要么使用独立 hostname/origin，要么做非平凡的 path/issuer rewriting。

**判断**：这是目前最接近“公网 OAuth -> 本地 HTTP MCP upstream + 服务端凭据注入”的轻量项目，且非常适合做 spike/reference。但它的单 target、root-origin、path-shape 限制意味着：**在我们当前“同一个 Worker URL 下同时挂 DSH 与多个 named upstream”的目标里，它不是 drop-in replacement**。

### xnyzer/mcp-oauth-gateway

一手来源：[README](https://github.com/xnyzer/mcp-oauth-gateway)、[`SPEC.md`](https://github.com/xnyzer/mcp-oauth-gateway/blob/main/SPEC.md)、[`FORK.md`](https://github.com/xnyzer/mcp-oauth-gateway/blob/main/FORK.md)。

- 是 `sigbit/mcp-auth-proxy` 的 hard fork，且明确独立维护。
- SPEC 明确 exactly one upstream target；支持 static bearer/custom headers/none；client token 默认不透传。
- 增加 CIMD-first、passkey、key rotation、更完整 2026 authorization-spec conformance；README 自称已 live 验证 Claude web/iOS。
- 项目为 pre-1.0、0 stars，且有 AI-generated-code disclosure；即便设计正确，也不能当成熟依赖。

**判断**：作为 spec/reference 很有价值，作为生产依赖风险高于 sigbit。

### MCPHub

一手来源：[README](https://github.com/samanhappy/mcphub)、[MCP settings](https://github.com/samanhappy/mcphub/blob/main/docs/configuration/mcp-settings.mdx)、[authentication docs](https://github.com/samanhappy/mcphub/blob/main/docs/features/authentication.mdx)、[HTTP endpoint docs](https://github.com/samanhappy/mcphub/blob/main/docs/api-reference/mcp-http.mdx)。

- `/mcp/{server}` 单 server route 确实存在；`/mcp/{group}`、`/:user/mcp/...` 也存在。
- [`src/types/index.ts`](https://github.com/samanhappy/mcphub/blob/main/src/types/index.ts) 中的 group model 与 v0.2 需求高度重合：`IGroup.servers` 可以包含 `IGroupServerConfig`，后者支持 `name`、`alias`、`preserveToolNames`、`tools?: string[] | "all"`、`prompts?: string[] | "all"`、`resources?: string[] | "all"`。也就是“从多个 server 中选择部分 tools/prompts/resources 组成一个 group endpoint”已经是现成产品语义。
- [group management docs](https://github.com/samanhappy/mcphub/blob/main/docs/features/group-management.mdx) 进一步明确 group endpoint 用于 fine-grained capability exposure，并支持按 tool/prompt/resource 批量选择；显式子集是 snapshot，不会自动包含未来新增 tool。
- upstream `sse`/`streamable-http` 支持 static `headers` 与可选 `passthroughHeaders`。
- `systemConfig.oauthServer.enabled` 时暴露 OAuth authorization server、`POST /oauth/register` DCR、PRM/AS metadata；这不仅是 upstream OAuth client。
- `allowAuthorizationPassthrough` 默认 false；若要转发 caller 的 upstream `Authorization`，必须显式启用并配置 trusted server 的 passthrough list。
- route 仍受 MCPHub 形态约束：核心是 `/mcp/{server}`、`/mcp/{group}` 及其 user-scoped 变体，不是任意 public path；但 owner 后续已确认固定接口命名规则可接受，因此这不再是关键 blocker。
- 文档有 OpenAI/ChatGPT conversation metadata 的兼容逻辑，但未看到“ChatGPT Web custom connector 完整验证”的一等声明。

**判断**：对 v0.2 的 composed exposure，MCPHub 是目前最接近的成熟开源实现，甚至已经覆盖“多 server + capability subset + group endpoint + upstream headers + OAuth server”的大部分核心语义。它不是路线契合度不足，而是**部署/控制平面边界过重**：若选择它，是架构替换或前置控制平面，不是给现有 edge 增加一个窄 route。由于 owner 已确认固定 route shape 可接受，MCPHub 的 route 约束不再是关键 blocker；启动自研 composer 前应优先做一次 MCPHub spike。

### AuthMCP Gateway

一手来源：[README](https://github.com/loglux/authmcp-gateway)、[`src/authmcp_gateway/mcp/proxy.py`](https://github.com/loglux/authmcp-gateway/blob/main/src/authmcp_gateway/mcp/proxy.py)、[`src/authmcp_gateway/app.py`](https://github.com/loglux/authmcp-gateway/blob/main/src/authmcp_gateway/app.py)。

- `/mcp/{server_name}` 与 OAuth + DCR 存在。
- 但源码按 JSON-RPC method 分派，重新生成 initialize/tools/resources/prompts 响应；不是透明 reverse proxy。
- backend auth model 是 `none/bearer/basic` + `auth_token`；没有看到 arbitrary static headers。README 中的 `backend_token` 表述与源码/API 的 `auth_token` 命名不完全一致。
- route 只注册 GET/POST；没有 MCP Streamable HTTP session termination 常用的 DELETE route。它会解析 upstream SSE body，但客户端响应通常是 JSONResponse，不是端到端流式透传。

**判断**：上一版对它“非常接近”的评价需要下调。它可 spike，但不应视为 narrow pass-through 的现成的实现。

### R0Wi / MSPStack / tbxark / sparfenyuk

- **R0Wi**：[`README`](https://github.com/R0Wi/mcp-gateway) 与 [`config.example.yaml`](https://github.com/R0Wi/mcp-gateway/blob/master/config.example.yaml) 证实 client OAuth 2.1/DCR/CIMD、backend `bearer/headers/oauth`、anti-passthrough；[`upstream.py`](https://github.com/R0Wi/mcp-gateway/blob/master/src/mcp_gateway/upstream.py) 还专门覆盖 FastMCP header forwarding。差距是单聚合 `/mcp`、无 per-upstream public route、许可元数据冲突（`LICENSE` AGPL-3.0 vs `pyproject.toml` MIT）、极新。文档明确覆盖 Claude Code 与 Claude.ai custom connector，但仍未见 ChatGPT Web。
- **MSPStack**：[`README`](https://github.com/mspstack/mcp-gateway) 证实 DCR facade、server-side secret refs、anti-passthrough、roles/policy。修正上一版两点：OpenBao/Key Vault/Entra 并非全部硬依赖，env-only standalone 可跑；resources/prompts federation 在 roadmap，不应假定已完整支持。
- **tbxark**：[`CONFIGURATION.md`](https://github.com/tbxark/mcp-proxy/blob/master/docs/CONFIGURATION.md) 证实 server key 变 route、upstream static `headers`、upstream interactive OAuth；client-facing auth 仍只是 `authTokens`，不是 OAuth AS/DCR。
- **sparfenyuk**：[`README`](https://github.com/sparfenyuk/mcp-proxy) 证实 named server route，但 named servers 的配置模型是 stdio command；HTTP URL 模式是另一个单 target reverse-client 模式。shared token 明确不是 OAuth compliance。

### microsoft/mcp-gateway

一手来源：[README](https://github.com/microsoft/mcp-gateway)、[mcp-proxy sample](https://github.com/microsoft/mcp-gateway/blob/main/sample-servers/mcp-proxy/README.md)。

- 确有 direct route `POST /adapters/{name}/mcp` 和 control-plane adapter CRUD。
- 当前 README 明确要求 MCP `2026-07-28`，不提供 legacy initialization、transport sessions 或 protocol downgrade。
- remote HTTP proxy sample 可通过 `MCP_PROXY_HEADERS_SECRET_URL` 从 Azure Key Vault 注入 upstream headers，且拒绝 raw `MCP_PROXY_HEADERS`。
- 认证边界是 Kubernetes/Entra ID/workload identity 体系，不是 self-contained OAuth+DCR MCP edge。

**判断**：不是 drop-in；只适合 Kubernetes 平台化长期参考。

## 5. 其他检查过但不更接近的项目

| 项目 | 为什么不改变化论 |
|---|---|
| [isanjosgon/mcp-gateway](https://github.com/isanjosgon/mcp-gateway) | HTTP→HTTP proxy、GET/POST/DELETE、upstream API key 注入、allowlist 转发 headers、明确不转发 gateway credentials；语义接近。但 client-facing 是 API key，不是 OAuth/DCR；star 极少；路由是规则/方法级而非 per-upstream public path。可作 transparent-proxy 参考。 |
| [jonfairbanks/mcp-gateway](https://github.com/jonfairbanks/mcp-gateway) | 多 upstream、streamable HTTP、static headers，但需要 Postgres，client auth 是 shared bearer/API keys，无 OAuth/DCR；聚合 `/mcp`/`/mcp/full`，无 named upstream route。 |
| [atrawog/mcp-oauth-gateway](https://github.com/atrawog/mcp-oauth-gateway) | 有 OAuth 2.1 + DCR、Traefik ForwardAuth、多服务拓扑，但 README 自己标注 reference/experimental、生产需审查；依赖 GitHub IdP/Traefik/Redis/多容器，未看到 upstream static token 注入能力。 |
| [docker/mcp-gateway](https://github.com/docker/mcp-gateway) | 约1.65k stars、MIT、成熟，擅长 Docker catalog/profile、secrets、upstream OAuth、stdio/container server lifecycle；但不是 self-contained public OAuth authorization server，也不是轻量 HTTP upstream reverse proxy。 |
| [supercorp-ai/supergateway](https://github.com/supercorp-ai/supergateway) | 约3k stars、MIT，成熟 transport bridge；支持 API key 和 upstream headers/bearer，但无 OAuth AS/DCR，主要解决 stdio/SSE/Streamable HTTP 转换。 |
| [IBM/mcp-context-forge](https://github.com/IBM/mcp-context-forge) / [agentgateway](https://github.com/agentgateway/agentgateway) / [metamcp](https://github.com/metatool-ai/metamcp) | 前两者是企业/基础设施级 control plane；metamcp 仓库已 archived。均不适合本题窄 edge route。 |
| [leandro-jm/mcp-gateway](https://github.com/leandro-jm/mcp-gateway) | OAuth 2.1/DCR 与 credential vault 很强，但目标是把 REST/OpenAPI API 转成 governed MCP tools；不是代理现有 MCP upstream，且 Postgres/Redis/S3/多进程复杂度高。 |

## 6. 对设计决策的影响

### 6.1 passthrough 与 composition 都不是伪需求

`sigbit`/`xnyzer` 证明“OAuth edge + transparent upstream pass-through + server-side credential injection”是独立存在的产品形态；MCPHub/R0Wi/mspstack/tbxark 则证明“多 upstream capability aggregation/composition”同样是成熟需求。这同时增强了两种 exposure mode 的设计置信度。

### 6.2 但自研边界必须按两种 mode 重新评估

如果短期目标只是原样暴露一个 trilium，`sigbit` 单 upstream 已可能够用；但 v0.2 的核心目标已经超过它。真正需要自研/集成的是：

- 一个进程内多个 configurable exposures；
- composed virtual MCP server 的 capability 选择、改名、冲突处理和 session 映射；
- 与现有 OAuth authority 共用同一 client/token/approval 体系；
- 与 DSH adapter 同进程或同 edge 共存；
- 不引入第二套公网 OAuth issuer。

### 6.3 推荐的验证顺序

1. **spike sigbit**：trilium HTTP upstream + `PROXY_BEARER_TOKEN`/headers + ChatGPT Web OAuth connector + SSE/streaming 行为。这个 spike 主要验证安全/协议/客户端兼容性；由于 sigbit 要占有 public origin 根路径，它不能原样验证 `/proxy/trilium/mcp` 部署形态。
2. 对 composed exposure，另做 MCP-aware spike/reference review：重点对照 MCPHub 的 server/group route、capability 管理，R0Wi 的 upstream credential 边界，tbxark 的 named upstream lifecycle/session 行为。
3. 如果 spike 通过，再决定：
   - passthrough mode 参考 sigbit 的 header filtering、streaming、metadata path；
   - compose mode 在现有 gateway 内实现 minimum viable composer，而不是复制 MCPHub 的完整 control plane。
4. 只有在 owner 明确想要完整 aggregation/control plane/admin UI/RBAC 时，才考虑直接采用 MCPHub/ContextForge/agentgateway；不要把第一版自研做成它们。

## 7. 最终建议

- **不要声称“没有接近的开源实现”**：`sigbit/mcp-auth-proxy` 已非常接近，且自称验证 ChatGPT Web（仍受 `search`/`fetch` 工具前提约束）。
- **也不要声称“已有 drop-in replacement”**：没有项目同时满足 capability composition、现有 DSH adapter、现有 OAuth state/issuer、Worker/tunnel 拓扑和轻量运维；即使是最接近 passthrough 的 sigbit，也要求独占 public origin 根路径；而最接近 compose 的 MCPHub 则是完整控制平面，不能直接吸收现有 DSH/OAuth edge。
- `docs/design-mcp-edge-proxy.md` v0.2 应同时保留 passthrough 与 compose 两种 exposure mode：
  1. passthrough reference/spike `sigbit/mcp-auth-proxy`；
  2. compose reference MCPHub/R0Wi/mspstack/tbxark，但第一版只做 minimum viable composer，不做完整 control plane/admin UI/RBAC。
