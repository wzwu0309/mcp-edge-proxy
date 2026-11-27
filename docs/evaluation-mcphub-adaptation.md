# MCPHub 适配评估

> **Provenance**: 本文从 `chatgpt-web-local-runtime/docs/` 迁移到本仓库。第 11–12 节已经包含本仓库 pilot 的自动化验证和真实 trilium 接入结果；早期“未接入真实 trilium/DSH”的表述应理解为当时评估边界。

状态：评估记录 / 未批准迁移  
日期：2026-11-27  
对象：[`samanhappy/mcphub`](https://github.com/samanhappy/mcphub)，npm 包 `@samanhappy/mcphub@1.3.2`  
方法：一手源码/文档审查 + 本地最小运行 smoke test。未接入真实 DSH、trilium、ChatGPT Web 或 Worker。

## 1. 结论

**MCPHub 能完成我们要的“组合 m 个 MCP server 的 n 个能力并重新暴露”的核心功能，但不能作为现有公网 edge 的零改造替换。**

更准确地说：

1. **作为独立的 composition plane：可行性中高。** 它已经支持 streamable HTTP upstream、静态 headers、声明式 `mcp_settings.json`、group 级 tools/prompts/resources 选择、alias、prefix、OAuth authorization server、DCR、PKCE、refresh token。
2. **作为当前 `dsh-mcp-gateway` 的同 origin/同 Worker 替代品：不建议。** 它是完整 control plane，不是 thin edge adapter；它要求占有根路径 OAuth 路由，和现有 gateway 的 `/oauth`/`/.well-known`/`/mcp` 语义冲突；并且不能反向代理现有 gateway 的非 MCP OAuth/API 页面。
3. **作为参考实现或受限外挂服务：有价值。** 如果接受单独 hostname / 单独入口，MCPHub 可以成为最快获得 composition 能力的路径；如果坚持现有单 Worker URL 和 thin adapter 边界，自研 minimum viable composer 仍更贴合。

因此建议决策不是简单的“采用/不采用”，而是先确认目标拓扑：

- **可以接受新增独立 public endpoint/hostname** → 可做 MCPHub spike pilot。
- **必须保持当前单一 Worker URL、现有 DSH routes 和轻量运维** → 不建议采用 MCPHub 作为 edge；继续自研窄 composer，并把 MCPHub 当语义参考。

## 2. 本地 smoke test 结果

在 `/tmp/mcphub-eval` 安装 `@samanhappy/mcphub@1.3.2`，用两个本地 Python streamable-HTTP MCP server 验证：

```text
alpha: tool echo_alpha
beta:  tool echo_beta
group: workbench
  alpha tools=["echo_alpha"]
  beta  alias="notes", tools=["echo_beta"]
```

验证结果：

- MCPHub 正常启动：`PORT=39100 MCPHUB_SETTING_PATH=/tmp/mcphub-eval/mcp_settings.json DISABLE_WEB=true npx mcphub`。
- OAuth authorization-server metadata 可访问，包含：
  - `authorization_endpoint`
  - `token_endpoint`
  - `registration_endpoint`
  - `grant_types_supported=["authorization_code","refresh_token"]`
  - `code_challenge_methods_supported=["S256"]`
- DCR smoke test 成功，`POST /oauth/register` 返回 `client_id` 与 `registration_client_uri`。
- path-aware protected-resource metadata 成功：

```json
{
  "resource": "http://127.0.0.1:39100/mcp/workbench",
  "authorization_servers": ["http://127.0.0.1:39100"],
  "scopes_supported": ["read", "write"],
  "bearer_methods_supported": ["header"]
}
```

- `/mcp/workbench` initialize 成功，返回 MCP session。
- `tools/list` 返回组合后的两个工具：

```text
alpha-echo_alpha
notes-echo_beta
```

这证明：**声明式 group composition、alias、tool selection、streamable HTTP upstream 和 OAuth metadata 的基本链路是真实可用的。**

同时发现一个关键默认行为：MCPHub 的 SSRF guard 默认阻断 `127.0.0.1` upstream。必须显式配置类似：

```json
{
  "systemConfig": {
    "network": {
      "allowedCidrs": ["127.0.0.0/8", "::1/128"]
    }
  }
}
```

否则日志报 `UnsafeUrlError: Blocked target IP: 127.0.0.1`。这对我们的 localhost upstream 场景是必要配置，不是可选项。

## 3. 与目标能力的匹配矩阵

| 需求 | MCPHub 状态 | 评估 |
|---|---|---|
| 连接本地 streamable HTTP MCP upstream | 支持；本地 smoke 已验证 | ✅ |
| upstream static headers | `ServerConfig.headers` 支持 | ✅ |
| trilium bearer token server-side 注入 | 可通过 `headers.Authorization` 配置 | ✅，但 secret 存取策略要另行设计 |
| 组合多个 upstream 的部分 tools | group `servers[].tools` 支持 | ✅，本地已验证 |
| 选择 prompts/resources | `prompts` / `resources` 字段支持 | ✅，未 smoke |
| upstream alias | `alias` 支持 | ✅，本地已验证 |
| tool 前缀/命名控制 | 默认 `server-tool`；`preserveToolNames` 可控制 | ✅ |
| 声明式配置文件 | `mcp_settings.json` 支持 groups | ✅，本地已验证 |
| 配置热加载 | 文件 mtime 变化会重读 settings；upstream reconcile 语义仍需验证 | ⚠️ |
| client-facing OAuth authorization server | 支持，默认启用 | ✅，metadata/DCR 已 smoke |
| DCR | 支持 RFC 7591 风格端点 | ✅，本地已验证 |
| PKCE | metadata 宣称 S256 | ✅，未完成浏览器授权链路 |
| refresh token | grant metadata 支持 | ✅，未 smoke |
| ChatGPT Web connector 兼容 | 有 OAuth/DCR/PKCE 基础，但未验证实际 ChatGPT 流程 | ⚠️ 必须实测 |
| 单用户轻量部署 | 可文件模式运行，不需 PostgreSQL | ⚠️ 可运行但偏重 |
| thin adapter / 小攻击面 | MCPHub 是完整 control plane | ❌ |
| 与现有同 origin gateway 共存 | 根路径 OAuth 冲突，非 drop-in | ❌ |
| 替代现有 DSH adapter | MCPHub 不理解 DSH ToolRuntime/workspace/binding 语义 | ❌ |

## 4. 关键适配问题

### 4.1 最大拓扑问题：MCPHub 倾向独占 root OAuth namespace

MCPHub route 结构是：

- `/oauth/authorize`
- `/oauth/token`
- `/oauth/register`
- `/.well-known/oauth-authorization-server`
- `/.well-known/oauth-protected-resource[/...]`
- `/<BASE_PATH>/mcp/<server-or-group>`

`BASE_PATH` 可以改变 MCP endpoint 前缀，但 OAuth endpoint 仍挂在根路径。这和现有 `dsh-mcp-gateway` 的 OAuth endpoint 完全冲突。

因此它不能简单地被挂到现有 gateway 下面的 `/hub`：

- 即使 MCP endpoint 变成 `/hub/mcp/workbench`；
- OAuth endpoint 仍然需要 `/oauth/authorize`、`/oauth/token` 等；
- 这些路径当前属于现有 gateway；
- `install.baseUrl` 如果带 `/hub`，metadata 会 advertise `/hub/oauth/...`，但 MCPHub 自身实际 serve 的仍是 `/oauth/...`，需要额外 rewrite，不是原生干净支持。

结论：**MCPHub 更适合独占一个 public origin，或至少需要非常明确的路径重写层。**

### 4.2 它不能反向代理现有 gateway

如果把 MCPHub 放到最前面，现有 gateway 的以下能力仍需保留：

- `/chatgpt/mcp`
- `/gemini/mcp`
- `/mcp`
- DSH OAuth authorize/approve/token/register/revoke
- remote-worker / health / admin-ish endpoints

MCPHub 不是通用 reverse proxy，不会把这些路径透明转给现有 gateway。它只能把“MCP server”当 upstream 聚合，不能理解或代理 DSH gateway 的 OAuth authorization server 页面与控制面。

所以“MCPHub 放前面，DSH gateway 挂后面”不是开箱拓扑。

### 4.3 DSH gateway 可以作为 upstream，但认证集成未验证

理论上现有 `/mcp` 是普通 streamable HTTP MCP endpoint，可以配置为 MCPHub upstream。问题在于它受现有 OAuth 保护。

MCPHub upstream OAuth 支持比较完整：

- static client credentials；
- dynamic registration；
- PKCE；
- refresh token；
- upstream authorization callback；
- RFC8707 resource 参数；
- per-server token persistence。

可能的集成方式：

1. **MCPHub 作为 OAuth client 走现有 gateway DCR + authorize + token。**
   - 最干净，保留现有 gateway 安全边界。
   - 需要管理员在 MCPHub dashboard 完成一次 upstream OAuth 授权。
   - 需要验证 redirect URI、DCR metadata、resource indicator、refresh rotation 是否和现有 Python OAuth server 完全兼容。
2. **手工预置 access/refresh token。**
   - 技术上可能，但 bootstrap/轮换不透明，不建议作为正式方案。
3. **给 gateway 增加 loopback-only trusted/no-auth upstream mount。**
   - MCPHub 本机连接最容易。
   - 但这需要改现有 gateway，并引入 trusted-edge/network-namespace 安全设计；不是零改造。
4. **static bearer key / 长期 token。**
   - 当前 gateway 没有这种一等概念，不建议为了 MCPHub 倒退安全模型。

因此“能不能把 DSH 当 upstream”答案是：**协议上很可能可以，但必须做一次真实 OAuth compatibility spike；这不是已确认能力。**

### 4.4 ChatGPT Web client-facing OAuth 未验证

MCPHub metadata/DCR/PKCE 基础是有的，但 ChatGPT Web 的实际要求不仅是 endpoint 存在：

- DCR client metadata 兼容性；
- redirect URI 注册；
- consent/authorize 页面 cookie/session 行为；
- refresh token rotation；
- protected-resource discovery；
- connector 对 tool surface 的期望。

MCPHub 的 consent 流程绑定自己的用户系统/dashboard login，而不是我们现有 PIN approval。单用户场景也许可接受，但安全模型、登录体验和公网会话管理都不同，必须实测。

### 4.5 loopback SSRF guard 是必要安全配置

本地 upstream 是我们的核心场景，但 MCPHub 默认阻止 `127.0.0.1`。可通过 `allowedCidrs` 放行。这个设计本身合理，但意味着：

- 配置生成器必须显式写入 loopback allowlist；
- 文档必须说明这是本机 trusted upstream 的例外；
- 不应 broad 放行 `0.0.0.0/0`；
- 如果 upstream 使用 `localhost`，还要注意 IPv4/IPv6 双栈解析。

### 4.6 运维面显著扩大

npm smoke 安装了 404 个包。MCPHub 包含 dashboard、多用户、smart routing、market、skills、OpenAPI、file staging、activity log、PostgreSQL/replica mode 等大量能力。即使 `DISABLE_WEB=true` 可 headless，攻击面和升级审查面仍远大于当前 Python gateway。

对本 repo 的产品 invariant——thin access/MCP adapter around DSH——这是主要架构成本。

## 5. 可选集成架构

### 方案 A：独立 MCPHub public origin

```text
dsh.<public>      -> 现有 Worker/cloudflared/gateway
hub.<public>      -> MCPHub
trilium local     -> MCPHub upstream
DSH public /mcp   -> MCPHub upstream OAuth client
```

优点：

- 最少 path conflict；
- MCPHub 原生 OAuth metadata/root routes 不被扭曲；
- composition 快速可用。

缺点：

- 用户要配置第二个 URL；
- 多一套 public OAuth/user/session 系统；
- 需要真实验证 DSH upstream OAuth；
- 运维面翻倍。

### 方案 B：同一 hostname 下由 Worker 按 path 分发

```text
/hub/mcp/...           -> MCPHub
/hub/oauth/...         -> rewrite 到 MCPHub /oauth/...
/hub/.well-known/...   -> rewrite 到 MCPHub well-known
其余路径               -> 现有 gateway
```

优点：用户仍看一个 hostname。

缺点：

- Worker 需要复杂 rewrite/dispatch；
- MCPHub protected-resource metadata、issuer、redirect URI 必须全都 rewrite 一致；
- `BASE_PATH` 与 root OAuth route 的组合并不自然；
- cloudflared/Worker 当前拓扑要改；
- 最容易出现“本地能跑、ChatGPT 真实 OAuth 不通”的隐性失败。

除非强烈坚持单 hostname，否则不推荐优先走这条。

### 方案 C：不采用 MCPHub，自研 minimum viable composer

在现有 Python gateway 内实现：

- upstream registry；
- passthrough exposure；
- composed exposure；
- group-like capability selection；
- 统一沿用现有 OAuth issuer/token/store。

优点：

- 完全贴合现有 Worker/cloudflared/DSH 拓扑；
- 不引入第二套用户系统；
- 安全边界和 thin adapter 定位一致；
- `/<exposure>/mcp` 可自然与 `/chatgpt/mcp`、`/gemini/mcp` 一致。

缺点：

- 要实现 composition/session/capability fan-out；
- 需要自己做冲突、rename、upstream failure、cancellation、session isolation；
- 工期高于直接运行 MCPHub。

### 方案 D：fork/嵌入 MCPHub

不建议。它与我们 Python gateway 技术栈不同，且功能面过大；fork 后长期维护成本最高。

## 6. 建议

### 当前建议

**不要把 MCPHub 当作现有 gateway 的替换品。**

更合理的判断是：

1. 如果 composition 是近期强需求，而且你可以接受独立 endpoint/hostname：做 **MCPHub pilot spike**。
2. 如果 single public URL、现有 OAuth、安全收敛和轻量运维优先级更高：自研 minimum viable composer。
3. 不管选择哪条路，MCPHub 都是 composition 语义的重要参考，尤其是 group config、alias、prefix、per-capability selection。

### 如果继续做 MCPHub pilot，最小验证清单

1. 用真实 trilium 配置 streamable HTTP upstream + `Authorization` static header。
2. 把现有 DSH `/mcp` 配成 MCPHub upstream，完成一次真实 upstream OAuth authorization。
3. 验证 refresh token rotation 后 upstream 仍可用。
4. 用 ChatGPT Web 连接 MCPHub group endpoint，完成 DCR + PKCE + consent + tool call。
5. 验证 Gemini Custom App 是否能完成同样流程。
6. 验证重启后 tokens/config/group/session 行为。
7. 审查 `mcp_settings.json` 中 secret/token 的存储方式。
8. 明确部署形态：独立 hostname，或者 Worker path rewrite。

### 如果转向自研，应该复用 MCPHub 的哪些语义

- `IGroupServerConfig`：`name/alias/preserveToolNames/tools/prompts/resources`。
- 默认 prefixed tool name：`server-tool`。
- alias 作为对外 namespace，而不是直接暴露 upstream 内部名。
- group instructions 可配置。
- per-server/per-group capability selection，而不是只支持全部转发。

## 7. 最终判断

MCPHub 是**功能上最接近目标 composition 模型的成熟开源项目**，本地 smoke 已证明核心组合能力不是纸面功能。但它也是**架构上最不“thin”的候选**：

- 它不是 edge proxy，而是 control plane；
- 它倾向于拥有自己的 root OAuth namespace；
- 它不能理解或替代 DSH adapter；
- 它和现有单 Worker URL 的集成需要非平凡拓扑改造。

因此当前推荐排序：

1. **短期验证能力/产品价值**：独立部署 MCPHub pilot。
2. **长期贴合本 repo 架构**：自研 minimum viable composer。
3. **不推荐**：直接把 MCPHub 替换为现有公网 gateway，或在同一 path namespace 下强行缝合。

## 8. 后台源码核查补充

后续对 MCPHub 源码的二次核查补充了以下重要事实：

- `ServerConfig.headers` 支持 `${VAR}` 环境变量展开；这比纯 plaintext secret 稍好，但 secret 仍取决于本地 env/secret 管理。
- upstream OAuth client 实现比初评更完整：DCR、AS discovery、PKCE、resource indicator、refresh 都有实现。因此“MCPHub 作为现有 DSH gateway 的 OAuth client”在协议上可行性上调，但仍需真实联调验证 redirect/DCR/resource/refresh 细节。
- groups 的文件声明式配置确认存在；group/capability filtering 会随 settings 重读生效，但新增/修改 upstream server 后的连接级 reconcile 不应假定为完全热更新，正式运行建议重启或走 reload API。
- MCPHub 还有 forward-auth/JWKS 模式，可信任上游网关断言身份；这对未来“统一 edge 在前、MCPHub 只做 composition”的架构有参考价值，但不能解决它不能反向代理现有 DSH OAuth/API routes 的问题。
- 授权码和 registration access token 部分状态在内存，client/token 持久化到 settings/DB；重启恢复语义与多实例一致性需要按部署模式另行评估。

这些补充不改变总结论：MCPHub composition 能力真实且比预期更完整，但仍更适合独立 pilot/control-plane，而不是现有 thin edge gateway 的零改造替换。

## 9. Owner 拓扑约束更新（2026-11-27）

Owner 已确认项目可以接受更换对外 URL。因此“必须保持单一 Cloudflare Worker URL”不再是约束。MCPHub 更适合按独立 public endpoint/hostname pilot，而不是强行嵌入现有 Worker path namespace。剩余关键验证项收敛为：真实 trilium upstream、DSH upstream OAuth、ChatGPT Web OAuth connector、重启/refresh 后的稳定性与 secret 存储。

## 10. Owner 架构倾向更新：MCPHub 接管边缘层（2026-11-27）

Owner 倾向于让 MCPHub 接管现有 gateway 的对外角色。这会使“MCPHub pilot/ adopt”权重进一步上升，但不改变核心事实：现有 gateway 仍承担 DSH harness -> MCP 的 adapter 职责。可行迁移方向是先让 MCPHub 成为公网边缘/聚合层、gateway 降级为 loopback upstream；若要完全删除 gateway，必须先证明 DSH harness 能以其他方式提供等价 MCP 能力及 workspace/session/binding 语义。

## 11. mcp-edge-proxy pilot 结果（2026-11-27）

已在独立实验目录 `/Users/wenzhengwu/data/workspace/mcp-edge-proxy` 搭建可重复 MCPHub pilot harness。相比此前一次性 smoke，新增自动化验证结果：

- group composition：`/mcp/demo` 返回 `demo-alpha-echo_alpha`、`notes-echo_beta`；
- OAuth client-facing flow：DCR、PKCE authorization code、token exchange、refresh token 全部通过；
- OAuth bearer token 可完成 MCP initialize/tools/list/tools/call；
- static upstream header 会注入上游；
- downstream bearer token 默认不会透传到 upstream；
- MCPHub 重启后 refresh token 仍可使用，且新 access token 可 initialize MCP；
- group 成员过滤的 settings hot reload 已验证；upstream 连接参数热重建仍建议按重启处理。

这进一步上调 MCPHub 作为独立 public edge/composition plane 的可行性。仍未验证真实 trilium、现有 DSH gateway upstream、Cloudflare public hostname、浏览器真实 consent 体验和 ChatGPT Web end-to-end connector。

## 12. trilium upstream pilot 结果（2026-11-27）

在 `/Users/wenzhengwu/data/workspace/mcp-edge-proxy` 已接入真实本地 trilium：

- trilium MCP endpoint `http://127.0.0.1:37840/mcp` 确认要求 ETAPI bearer token；
- MCPHub 可通过 server-side `headers.Authorization` 注入 token；
- `/mcp/trilium` initialize/tools/list/tools/call 成功；
- trilium 暴露 23 个 tools，其中包含 read-only 与 destructive/write 能力；
- `/mcp/workbench` 可以 composed group 形式暴露 `trilium-` 前缀工具并调用成功；
- 新增 `/mcp/notes-readonly` curated group，验证只暴露 read-only trilium tools，不暴露 delete/edit/move/set 等写工具。

这使 trilium 接入从“待验证”变为“本地已验证”。剩余核心风险集中在 DSH upstream integration、Cloudflare public hostname、真实浏览器/ChatGPT Web OAuth flow、生产暴露面裁剪和运维接受度。
