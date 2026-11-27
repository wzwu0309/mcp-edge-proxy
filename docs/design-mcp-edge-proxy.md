# MCP Edge Proxy 构想记录（决策前草案）

> **Provenance**: 本文从 `chatgpt-web-local-runtime/docs/` 迁移到本仓库。它记录的是 replacement pivot 前后的设计决策脉络；当前可执行操作以 `docs/pilot-runbook.md` 为准。

**Status**: draft v0.2 / 待 owner 确认（2026-11-27）  
**Scope**: 仅记录想法、架构取舍、可能的目录重构方向与后续实施规划；本文不代表已经开始实现，也不代表方案已批准。  
**Related research**: [`docs/research-mcp-proxy-projects.md`](research-mcp-proxy-projects.md) — GitHub 上类似 MCP proxy/gateway 项目的调研。  
**v0.2 change**: owner 补充目标：不仅要暴露单个本地 MCP server，还要支持把 **m 个 MCP server 中的 n 个能力项组合成一个新的 MCP server**；新暴露面的路由也必须可配置。owner 后续进一步确认：**对外接口命名受固定规则约束是可以接受的，只要基础组合/暴露能力存在**。因此这里的“路由可配置”应理解为 logical exposure 可配置，不要求完全任意 public path。这个补充把目标从“通用 reverse proxy”扩展为“可组合的 virtual MCP server / edge proxy”，同时降低了采用 MCPHub 一类固定路由形态项目的门槛。

## 1. 背景

当前公网入口链路是：

```text
MCP client（ChatGPT / Gemini / 其他客户端）
  -> Cloudflare Worker façade
  -> cloudflared quick tunnel
  -> dsh-mcp-gateway :8766
  -> DSH host :3081
  -> DSH tools / sandbox / skills / sessions
```

`dsh-mcp-gateway` 当前同时承担两类职责：

1. **OAuth authority / 公网访问层**：DCR、PKCE、owner PIN 批准、token 签发与校验、well-known metadata。
2. **DSH MCP adapter**：把 DSH harness 能力投影成 `/chatgpt/mcp`、`/gemini/mcp`、`/mcp` 三个 MCP 挂载面。

新的需求是：本机还会运行其他 MCP 服务，例如 trilium：

```json
{
  "mcpServers": {
    "trilium": {
      "type": "http",
      "url": "http://127.0.0.1:37840/mcp",
      "headers": {
        "Authorization": "Bearer 你的-etapi-令牌"
      }
    }
  }
}
```

目标是：这些本地 MCP 服务也能通过我们已有的稳定公网 URL 暴露出去，而不是只暴露 DSH 能力。

## 2. Owner 的核心想法

讨论中逐步收敛出的想法是：

> 不只是给 `dsh-mcp-gateway` 增加一个临时转发路由，而是把 `dsh-mcp-gateway` 的“基本能力”升级/转换成一个通用 MCP edge proxy / composition 层。

v0.2 后，目标抽象进一步变成：

```text
OAuth 保护的通用 MCP edge proxy
  ├─ 内置 DSH adapter（现有 ChatGPT / Gemini / generic DSH 能力）
  ├─ 单个 upstream 的直通暴露（passthrough exposure）
  └─ 多个 upstream 能力项的组合暴露（composed virtual MCP server）
```

关键要求：

1. **可组合**：可以把 m 个 MCP server 中的 n 个能力项组合成一个新的 MCP server。
2. **单 upstream 是特例**：只暴露一个 MCP server 时，既可以是组合规则只选一个 upstream，也可以是更简单的直通模式。
3. **路由逻辑可配置**：新暴露面不应写死为某一个 hardcoded exposure；path 或 path 中的 exposure 名应由配置控制。但 owner 已确认可接受固定 route shape，例如 `/mcp/<exposure>` 或 `/<name>/mcp`，不要求任意合法 path。
4. **统一公网入口与认证边界**：仍复用现有 Worker/tunnel/OAuth 体系；upstream token 不下发给客户端。
5. **顺带偿还结构债**：这次演进可以重构 Python 包、部署载荷目录，甚至包名/CLI/部署目录名。

## 3. 建议术语

为了避免后续讨论混乱，先把概念拆开：

- **upstream（上游）**：真实存在的 MCP server。可以是内置 DSH adapter，也可以是 trilium 等外部 HTTP MCP server。upstream 配置描述“怎么连、用什么凭据连”。
- **capability（能力项）**：upstream 暴露出的 tool、resource、prompt。owner 说的“接口”目前建议先按 capability 理解；是否还包括 completion、logging、sampling、elicitation 等 bidirectional 能力，需要另行确认。
- **exposure（暴露面）**：对公网客户端暴露出来的一个 MCP endpoint。exposure 配置描述“在哪个路径暴露、以什么模式暴露、暴露哪些 capability”。
- **route（路由）**：exposure 的 public path，例如 `/mcp/trilium` 或 `/mcp/workbench`。route 的逻辑目标应可配置，不等同于 upstream 名；但具体 shape 可以受系统固定规则约束。
- **composition（组合规则）**：从多个 upstream 选择、改名、命名空间化 capability，并合成一个 virtual MCP server 的规则。

这会把系统分成两个清晰平面：

```text
upstream plane：连接真实 MCP server
exposure plane：定义对外暴露的 virtual/real MCP endpoint
```

这是一个重要的模块 seam：upstream 连接管理不应该知道 public path；public path 也不应该知道 upstream token 如何获取。

## 4. 目标运行时形态

如果后续确认实施，目标运行时形态建议变成：

```text
MCP client
  -> Worker façade
  -> cloudflared
  -> MCP edge proxy（现 dsh-mcp-gateway 的演进形态）
       ├─ /chatgpt/mcp       -> 内置 DSH adapter（ChatGPT exposure）
       ├─ /gemini/mcp        -> 内置 DSH adapter（generic exposure）
       ├─ /mcp               -> 内置 DSH adapter（canonical generic exposure）
       ├─ <configured path>  -> passthrough exposure（单个 upstream）
       └─ <configured path>  -> composed virtual MCP server（一个或多个 upstream 的 capability 子集）
```

示例：

```text
https://<worker>/mcp/trilium
  -> passthrough exposure
  -> http://127.0.0.1:37840/mcp

https://<worker>/mcp/workbench
  -> composed virtual MCP server
  -> trilium 的 search/get_note 等 tools
  -> filesystem 的 read_file tool
  -> DSH 的部分 shell/file capability（如后续允许）
```

首轮仍建议仅支持外部 HTTP upstream；`stdio`、legacy `sse`、热加载、动态管理 API 暂不纳入第一版。

## 5. 两种 exposure 模式

### 5.1 Passthrough exposure（直通暴露）

语义：

```text
client -> OAuth-protected HTTP reverse proxy -> one upstream MCP server
```

特点：

- 不解析 JSON-RPC；
- upstream 自己管理 initialize、capability、`mcp-session-id`、SSE stream；
- 最保留 upstream 原生语义；
- 适合“我只想把这个本地 MCP server 原样暴露出去”。

限制：

- 只能对应一个 upstream；
- 不能选择 capability 子集；
- 不能解决多 upstream 聚合、命名冲突、统一能力面。

### 5.2 Composed exposure（组合暴露 / virtual MCP server）

语义：

```text
client -> OAuth-protected virtual MCP server
           -> edge 作为 MCP client 连接一个或多个 upstream
           -> 按 composition 规则重新暴露 capability
```

特点：

- 可以选择多个 upstream 的部分 tools/resources/prompts；
- 可以控制对外名称、命名空间、冲突处理；
- 可以把 DSH、trilium、filesystem 等能力组合成一个面向特定客户端/场景的 MCP server；
- 更符合 owner v0.2 的核心目标。

代价：

- edge 不再只是 reverse proxy，而是 MCP-aware proxy/composer；
- 必须处理 downstream/upstream session 映射、capability cache、list_changed、协议版本、upstream failure、有状态的 upstream 等问题；
- 实现复杂度明显高于 passthrough。

### 5.3 为什么两者都值得保留

虽然“只暴露一个 upstream”在理论上可以被视为 composed exposure 的特例，但 passthrough 仍有价值：

- 对单 upstream 更忠实、更少协议损耗；
- 不需要复制 upstream 的 session/notification 行为；
- 更容易排查问题；
- 可作为 composed exposure 出错时的 fallback 模式。

因此建议最终配置同时支持两种模式，而不是强行用 composer 覆盖所有场景。

## 6. 配置模型草案

建议把 upstream 与 exposure 分开配置。仍可以保留用户熟悉的 `mcpServers` 形状来描述 upstream：

```json
{
  "mcpServers": {
    "trilium": {
      "type": "http",
      "url": "http://127.0.0.1:37840/mcp",
      "headers": {
        "Authorization": "Bearer 你的-etapi-令牌"
      }
    },
    "filesystem": {
      "type": "http",
      "url": "http://127.0.0.1:39111/mcp",
      "headers": {}
    }
  },
  "exposures": {
    "trilium": {
      "mode": "passthrough",
      "upstream": "trilium"
    },
    "workbench": {
      "mode": "compose",
      "name": "Workbench",
      "include": [
        {
          "upstream": "trilium",
          "tools": ["search_notes", "get_note"],
          "resources": [],
          "prompts": []
        },
        {
          "upstream": "filesystem",
          "tools": ["read_file"],
          "resources": [],
          "prompts": []
        }
      ],
      "namespacing": {
        "mode": "prefix-on-collision",
        "separator": "__"
      }
    }
  }
}
```

这里的 `exposures` key 同时作为对外 route segment 的候选；不再配置完整任意 path。如果最终选择 `/mcp/<exposure>`，上例暴露为 `/mcp/trilium` 与 `/mcp/workbench`；如果选择 `/<exposure>/mcp`，则暴露为 `/trilium/mcp` 与 `/workbench/mcp`。是否还需要独立的 `routeSegment` 字段来解耦内部 key 和外部命名，是开放问题；第一版可以直接使用 key，减少配置面。

这只是草案，不是定稿。需要确认的开放点包括：

- capability 选择是否支持 glob / regex，例如 `search_*`；
- 是否支持显式 rename，例如把 `trilium.search_notes` 暴露成 `notes_search`；
- 是否允许 `includeAll: true` 后再 `exclude`；
- 是否需要按 resource URI/prompt name/tool name 分别配置；
- DSH 内置能力是否也作为名为 `dsh` 的特殊 upstream 参与统一 composition。

另外，upstream secret 的存储方式也必须明确：直接写明文 token 最简单，但至少应支持 `${ENV_VAR}` 或外部 secret reference，并约束配置文件权限；否则多 upstream 后凭据散落风险会迅速上升。

### 6.1 route 校验规则建议

Owner 已确认：对外接口命名受固定规则约束可以接受。因此 route 设计不需要追求任意 path 自由度，重点是 exposure 名可配置、语义稳定、不与系统路由冲突。

建议采用一种固定 shape。候选：

```text
/<exposure>/mcp
```

或：

```text
/mcp/<exposure>
```

当前草案倾向 **`/<exposure>/mcp`**，因为它与现有 `/chatgpt/mcp`、`/gemini/mcp` 命名习惯一致，也避免把 canonical DSH `/mcp` 变成一组 unrelated child endpoints 的伪父级。`/mcp/<exposure>` 的主要价值是接近 MCPHub 的 `/mcp/{server}`、`/mcp/{group}` 形态；如果最终选择直接嵌入/采用 MCPHub，可以重新评估。

具体选哪一种仍待 owner 确认，但一旦选定，应只从 exposure key（或可选 `routeSegment`）派生 `<exposure>` 这个 path segment，而不是允许完整任意 URL path。建议启动时严格校验：

- exposure segment 只能包含安全字符，例如 ASCII 小写字母、数字、`-`、`_`；
- 不允许 `.`、`..`、空 segment、反斜杠、query、fragment、控制字符；
- 不得与 OAuth/system 保留名冲突：`authorize`、`token`、`register`、`revoke`、`health`、`remote-worker`、`chatgpt`、`gemini` 等；
- 不得与内置 DSH route 冲突，除非配置显式声明替换；
- 所有 exposure route 必须唯一；
- upstream 名与 exposure 名解耦：upstream 名表示连接目标，exposure 名表示对外产品面。

这个约束会降低 OAuth protected-resource metadata、日志、文档和客户端配置的复杂度，也让 MCPHub 的 `/mcp/{server}`、`/mcp/{group}` 形态成为可接受的参照。

## 7. 组合语义草案

### 7.1 initialize / capability advertisement

composed exposure 自己是一个 MCP server：

- 与 downstream client 独立完成 initialize handshake；
- advertised capabilities 由 composition 结果决定；
- server name/version/instructions 可由 exposure 配置控制；
- upstream 的 instructions 是否拼接/丢弃/手动覆盖，需要确认。

### 7.2 tools/resources/prompts list 与调用路由

对每个 capability 类型：

- `tools/list`：聚合各 upstream 入选 tools，应用过滤、rename、namespace、schema 修正；
- `tools/call`：按对外 tool name 反查 owning upstream 和原始 tool name，再转发调用；
- `resources/list`、`resources/templates/list`：聚合入选资源及模板；
- `resources/read`：按 URI 或显式映射反查 owning upstream；
- `prompts/list`、`prompts/get`：与 tools 类似处理；
- list cache：需要定义缓存与失效策略，不能每次 list 都无控制地 fan-out 到所有 upstream。

### 7.3 命名冲突

可选策略：

- `prefix-always`：所有能力都加 upstream 前缀；
- `prefix-on-collision`：只有冲突时加前缀；
- `explicit-rename`：冲突时必须显式配置 rename，否则启动失败；
- `first-wins` / `last-wins`：不建议，容易产生隐性行为。

建议默认 `explicit-rename` 或 `prefix-on-collision`，但需 owner 确认。

注意：resource URI 的冲突处理不能像 tool name 一样简单加前缀。URI 本身有 scheme/host/path 语义，是否需要重写成 `mcp-edge://<upstream>/<original>`、保留原 URI 并在冲突时拒绝，或要求显式映射，是必须单独设计的开放问题。

### 7.4 downstream/upstream session 模型

这是 composer 最复杂的部分之一：

- 简单模式：所有 downstream session 共享同一个 upstream client session；
- 隔离模式：每个 downstream MCP session 创建独立 upstream client session；
- 对无状态 upstream，共享模式更省资源；
- 对 Playwright、浏览器、trilium 这类可能有状态的 upstream，共享模式可能串状态；
- stdio upstream 在 per-session 模式下意味着每个 session 一个子进程，成本高。

建议配置上预留：

```json
"sessionMode": "shared" | "per-session"
```

第一版是否只实现 `shared` 需要确认。

### 7.5 notifications / list_changed

如果 upstream 支持 `notifications/tools/list_changed`、`notifications/resources/list_changed`、`notifications/prompts/list_changed`：

- edge 应刷新对应 upstream capability cache；
- composed exposure 是否向 downstream 再发 list_changed，需要考虑 downstream subscription 和 session 生命周期；
- 第一版可以先做“下次 list 时刷新”或启动时 snapshot，但必须明确限制，不能假装支持实时同步。

### 7.6 upstream failure / timeout / cancellation

组合后会引入单 upstream 不存在的新失败面：

- 某 upstream 启动时不可达：exposure 是启动失败、降级暴露其他 upstream，还是延迟发现？
- `list` fan-out 时某 upstream 超时：返回部分结果、整体错误，还是使用上次 cache？
- `call` 时 upstream session 失效：是否自动重连并重试一次？只有明确未执行前失败才可安全重试；
- cancellation/progress 是否能跨 downstream/upstream session 传播；
- upstream 凭据失效时，不能把 upstream 的错误细节和敏感 header 泄露给 public client。

这些行为必须在 composer interface 中明确，否则每个调用方会隐含不同的可靠性假设。

### 7.7 bidirectional / advanced MCP features

以下能力不能默认假设可组合：

- server-initiated sampling；
- elicitation；
- roots；
- logging；
- completion；
- resource subscriptions；
- progress notifications；
- cancellation 的跨层传播。

建议第一版 compose 只承诺 tools/resources/prompts 的基础 list/read/call/get，其他能力显式标记 unsupported，后续逐项补。

## 8. 认证与安全语义（草案）

1. **公网侧认证不变**：仍由现有 OAuth authority 负责；客户端看到的是同一个公网 origin。
2. **upstream 凭据服务端持有**：例如 trilium 的 `Authorization: Bearer <etapi>` 写在本地 JSON 配置里，edge proxy 转发或建立 upstream client 时注入。
3. **客户端 Authorization 不透传**：客户端发来的是 edge proxy 的 OAuth token，不是 upstream token；默认必须剥离。
4. **Host / Origin 重写或剥离**：本地 upstream 常做 DNS rebinding 防护，不能原样转发公网 Host/Origin。
5. **passthrough 的 MCP 协议头保留**：`mcp-session-id`、`mcp-protocol-version`、`last-event-id`、`accept`、`content-type` 等应正确转发。
6. **流式响应**：MCP Streamable HTTP 可能使用 SSE / 长连接，反向代理不能简单读完整响应后再返回。
7. **exposure 是权限裁剪面**：composition 不只为了方便，也可以用于最小权限暴露。例如只把 trilium read/search 暴露给公网，而不暴露 write/delete。
8. **OAuth resource 粒度待定**：所有 exposure 是否共用同一个 OAuth audience/token，还是允许 per-exposure scope/audience，是后续必须确认的问题。
9. **path-aware protected resource metadata**：route 可配置后，`WWW-Authenticate` 和 `/.well-known/oauth-protected-resource/...` 必须能正确表达嵌套 resource path；不能只对固定 `/mcp` 硬编码。

## 9. 评估过的路线

### 路线 A：在现有 gateway 内加嵌入式通用 proxy/composer 子系统

做法：新增 proxy/composition 子包，现有进程直接挂载 configurable exposures。

优点：

- 最小改动；
- 直接复用现有 OAuth；
- 不新增进程；
- 能最快验证 trilium 暴露和组合暴露。

缺点：

- gateway 仍然是事实上的边缘层，职责没有在进程边界上拆开；
- composer 会显著增加该进程复杂度；
- 如果后续确实需要独立 edge proxy/control plane，还要再做一次拆分。

### 路线 B：新增独立 `mcp-proxy` edge 服务，把 `dsh-mcp-gateway` 挂上去

做法：新增一个前置进程，cloudflared 指向它；它再把 DSH/OAuth 路径转发给现有 gateway，把 configurable exposures 转发或组合到 upstream。

优点：

- 进程边界最清晰；
- 长期看最像标准 edge proxy/control plane 架构。

缺点：

- OAuth 归属复杂：`/authorize`、`/token`、`/register` 已在 gateway；
- proxy 若要保护第三方 upstream，需要 token introspection 或共享验证机制；
- 多一个 daemon、健康检查、启动顺序、日志与故障面；
- 现有连接器和公网路径迁移成本高。

### 路线 C：透明 pass-through proxy

做法：proxy 不统一认证，只转发；客户端自己带 upstream token。

优点：实现最简单。

缺点：

- upstream token 要写入每个客户端配置；
- 无认证 upstream 会变成公网裸奔；
- 与当前 OAuth/PIN 安全模型不一致；
- ChatGPT 等 OAuth connector 场景不适合作为主要方案；
- 不支持 composition。

### 路线 D：改造现有 `dsh-mcp-gateway`，让它演进为通用 MCP edge proxy / composition 层（owner 当前倾向）

做法：不新增独立进程；把现有 gateway 的中心抽象调整为“通用 MCP edge proxy”，其中 DSH adapter 只是内置 backend 之一；同时支持 passthrough 与 composed exposures。

优点：

- 保留现有 OAuth authority，认证边界最自然；
- 不破坏 Worker、cloudflared、ChatGPT connector；
- 可以同时进行源码/部署目录重构；
- 比路线 B 少一个进程和一套 introspection 协议。

缺点 / 代价：

- 现有 vendored gateway 的边界会被进一步改写，未来与 upstream diff 更困难；
- composer 的实现复杂度高于最初设想的窄 reverse proxy；
- 如果连命名一起改，安装目录、CLI、环境变量、日志名、文档、运维习惯都要迁移；
- 需要明确这不是“小路由补丁”，而是一次架构演进。

## 10. 开源项目结论对路线的影响

调研详见 [`docs/research-mcp-proxy-projects.md`](research-mcp-proxy-projects.md)。v0.2 后结论需要修正为：

- `sigbit/mcp-auth-proxy` 仍是 passthrough 模式的最佳 reference，但它只做单 upstream，且不解决 composition/configurable multi-route。
- `samanhappy/mcphub` 与 composed exposure 的匹配度比最初判断更高：其 group model 已支持从多个 server 选择部分 tools/prompts/resources，并支持 server alias、preserveToolNames、group endpoint；这与 owner v0.2 的“m 个 server 的 n 个能力组合”几乎是同一产品语义。
- MCPHub 的差距主要在系统集成边界，而不是核心 composition 功能缺失：它是完整 control plane；route 形态是 `/mcp/{server}`、`/mcp/{group}` 及 user-scoped 变体，但 owner 已确认固定命名规则可接受，因此这不再是关键 blocker。真正关键的是它不能直接嵌入我们现有 OAuth/DSH edge。
- `R0Wi/mcp-gateway`、`mspstack/mcp-gateway` 更偏“全量聚合 + 安全治理”；`tbxark/mcp-proxy` 更偏 per-server upstream manager/filtering，不是任意 multi-server composed endpoint。
- 没有现成项目同时满足：组合能力裁剪、现有 OAuth state/issuer、现有 DSH adapter、Worker/tunnel 拓扑、轻量单进程运维。route shape 固定已不再构成核心差距。

因此，自研仍可能合理，但决策门槛提高了：**在自研 composer 前，应先做 MCPHub spike 或至少做一次针对性的适配评估**。如果 MCPHub 能通过 upstream OAuth/loopback trust 方式接入现有 DSH gateway，同时满足 ChatGPT Web OAuth 链路，那么直接采用/嵌入 MCPHub 可能比自研 composer 更合理；只有当这些集成点被证伪时，自研 minimum viable composer 才有充分必要性。无论哪条路，都不能再用“HTTP reverse proxy 很简单”来估算 composed exposure 的工作量。

## 11. 目录结构重构方向（尚未定稿）

Owner 已明确表示：目录结构可以随这次演进一起重构。需要后续确认的主要是重构尺度。

### 尺度 1：仅重构 Python 包内部结构

示例方向：

```text
src/<python-package>/
  edge/             # OAuth、Starlette app composition、安全中间件
  upstream/         # upstream 配置、连接、健康、session/cache
  exposure/         # passthrough exposure 与 composed exposure
  composition/      # capability 选择、rename、namespace、冲突处理
  backends/dsh/     # DSH adapter、harness bridge、exposure
  remote_worker/    # remote worker edge 与 agent
  cli.py
```

价值：模块边界最清晰，部署风险最小。

### 尺度 2：连部署载荷目录一起重构

示例方向：

```text
<payload>/
  src/                  # Python edge proxy 包
  runtime/dsh-runtime/  # DSH npm runtime
  runtime/dsh/          # cordis patch / DSH composition
  plugins/              # 本地 DSH 插件
  facade/               # Cloudflare Worker façade
  home/                 # DSH profile seed / runtime home
  devin/                # optional Devin integration
  start.sh / start.ps1
```

价值：部署载荷职责更清楚；代价是安装器、启动器、cordis patch 路径、文档全部要改。

### 尺度 3：连命名一起迁移

Owner 当前倾向的尺度。可能的新名示例：`mcp-edge-proxy`（尚未最终确认）。

可能涉及：

- Python import package：`dsh_mcp_gateway` -> `mcp_edge_proxy`；
- Python distribution：`dsh-mcp-gateway` -> `mcp-edge-proxy`；
- CLI：`dsh-mcp-gateway` -> `mcp-edge-proxy`；
- 载荷目录：`dsh-mcp-gateway/` -> `mcp-edge-proxy/`；
- 默认部署目录：`~/.dsh-mcp-gateway` -> `~/.mcp-edge-proxy`；
- 环境变量：`DSH_MCP_GATEWAY_ADMIN_PIN` -> `MCP_EDGE_PROXY_ADMIN_PIN` 一类新名；
- 日志文件、健康检查 service 名、进程匹配模式、文档和安装脚本。

注意：这是一组**破坏性迁移**。仓库规则允许不做历史兼容层，但必须在文档中写清一次性迁移步骤，尤其是：

- 原 `env.conf` 中的 PIN / Worker / secret 如何迁移；
- 原 `state/oauth.sqlite3` 是否迁移；
- 原 `home/profiles/web` 的用户改动（尤其 Devin 配置）如何迁移；
- 原 `home/storages` 中的会话/工作区绑定是否迁移；
- 新安装后如何让 cloudflared、Worker、ChatGPT connector URL 保持不变。

## 12. 可能的实施规划（待确认后才启动）

如果 owner 后续批准，可以按阶段实施，避免把“可用能力”与“大规模改名”搅成一步。

### Phase 0 — 决策冻结

确认以下开放问题：

1. 新名字是否确定为 `mcp-edge-proxy`；
2. 是否接受默认部署目录迁移到 `~/.mcp-edge-proxy`；
3. exposure route 的固定 shape 与保留名约束；
4. 配置文件是否采用 `mcpServers + exposures` 的双平面格式；
5. “接口”是否确认为 tools/resources/prompts 三类 capability；
6. composed exposure 第一版支持哪些 capability method；
7. downstream/upstream session 第一版是否只做 `shared`；
8. 第一版是否只支持 `type: "http"` upstream；
9. 是否需要迁移旧 OAuth state，还是要求所有客户端重新授权；
10. 目录重构是否包含部署载荷分组，还是只做 Python 包内部结构与命名迁移。

### Phase 1 — upstream plane + passthrough exposure

- 增加 upstream 配置读取与校验；
- 增加 HTTP reverse proxy；
- 支持 GET/POST/DELETE、SSE streaming、header 注入/过滤；
- 支持 configurable passthrough route；
- 接入现有 OAuth protected resource 体系；
- 补齐单元测试与本地 fake upstream 行为测试。

这一阶段先解决“单个本地 HTTP MCP server 安全暴露”。

### Phase 2 — composed virtual MCP server

- 增加 upstream MCP client/session 管理；
- 增加 capability discovery/cache；
- 实现 tools/resources/prompts 的基础聚合与调用路由；
- 实现 namespace/rename/conflict policy；
- 支持 configurable compose route；
- 明确 unsupported advanced MCP features；
- 补 behavior tests：多 upstream、冲突、upstream failure、session loss、SSE、list_changed。

实现上应优先复用当前 pinned `mcp` Python SDK，而不是手写 JSON-RPC mediation：当前环境里的 `mcp.server.MCPServer` 已提供 `add_tool/list_tools/call_tool/list_resources/read_resource/list_prompts/get_prompt/streamable_http_app` 一类 server 面能力，`mcp.client.session.ClientSession` 已提供 `initialize/list_tools/call_tool/list_resources/read_resource/list_prompts/get_prompt` 一类 client 面能力，`mcp.client.streamable_http.streamable_http_client` 也已存在。Phase 2 的技术风险主要是 session/composition 语义，而不是重新发明 MCP wire protocol。

这一阶段才解决 owner v0.2 的核心“m 个 server 的 n 个能力组合”。

### Phase 3 — 模块边界重构

- 按 edge / upstream / exposure / composition / backends.dsh / remote_worker 重新组织 Python 包；
- 更新所有 imports 和测试；
- 保持现有外部 URL 不变。

### Phase 4 — 命名与部署载荷迁移（如确认做尺度 3）

- 重命名 Python package / distribution / CLI；
- 重命名载荷目录与默认部署目录；
- 更新 install/start 脚本、进程匹配、日志名、环境变量名；
- 更新 macOS / Windows / Cloudflare / architecture 文档；
- 写清一次性迁移步骤。

### Phase 5 — 验证

- Python 语法检查；
- 单元测试；
- fake upstream passthrough 端到端测试；
- fake upstream composition 端到端测试；
- golden path（确认 DSH 主链路未回归）；
- 真机 trilium 或其他本地 MCP upstream 验证；
- OAuth 完整流程验证。

## 13. 当前最重要的开放问题

这些问题在开工前必须由 owner 明确，否则实现会反复返工：

1. **“接口”定义**：这里说的是不是 MCP tools/resources/prompts？是否还包括 completion、resource subscription、sampling、elicitation 等高级能力？
2. **组合粒度**：是按 capability name 精确选择，还是需要 glob/regex/tag 选择？
3. **命名冲突**：默认 `prefix-on-collision`、`prefix-always`，还是 `explicit-rename`？
4. **固定 route shape**：在 `/mcp/<exposure>` 与 `/<exposure>/mcp` 中选哪一种？哪些 exposure/system 保留名禁止占用？
5. **session 模型**：第一版是否只做 shared upstream session？stateful upstream 是否要求 per-session？
6. **DSH 是否参与组合**：内置 DSH adapter 是否也抽象成名为 `dsh` 的 upstream，从而可以把 DSH 的部分能力和 trilium 等外部 upstream 组合？
7. **OAuth resource 粒度**：所有 exposure 共用同一 OAuth client/token 体系即可，还是需要 per-exposure client/audience/scope 隔离？
8. **upstream URL 限制**：只允许 loopback，还是允许 LAN/remote URL？
9. **热加载**：改配置后重启是否足够？首轮建议足够。
10. **类型范围**：首轮只做 `http` 是否确认？
11. **命名**：最终是不是 `mcp-edge-proxy`？是否还有更喜欢的名字？
12. **迁移范围**：只是代码结构重构，还是默认部署目录也迁移？
13. **旧部署迁移**：是否要求保留旧 OAuth token/state，还是可以接受全量重新授权？
14. **secret 管理**：upstream token 是允许明文写入配置，还是必须支持 env/secret reference？
15. **resource URI 冲突策略**：resources 是保原 URI、重写 URI namespace，还是冲突即拒绝？
16. **composer 实现策略**：先 spike/评估 MCPHub 作为 composed control plane 的可行性，还是明确证伪后自研 minimum viable composer？

## 14. 当前结论

当前形成的待确认方向是：

> 不把 trilium 转发做成孤立补丁，也不把目标限定为简单 reverse proxy；把它作为契机，将现有 gateway 演进为 OAuth 保护的通用 MCP edge proxy / composition 层。该系统以 upstream/downstream 分离为基本结构，同时支持单 upstream passthrough 与多 upstream composed virtual MCP server，且 public route 由配置控制。

但在 owner 明确回答第 13 节问题之前，**不应启动实现**。下一步不是写代码，而是先确认 capability 语义、配置模型、session 模型、路由规则和首轮范围。

## Owner 决策补充（2026-11-27）：URL 可变

Owner 已确认：当前项目可以接受更换对外 URL。这里的“单一 Worker URL”指的是当前 Cloudflare Worker 暴露的公网入口（Worker hostname 或绑定域名），它再转发到 cloudflared/local gateway。该决策意味着：不必强制把所有 DSH、trilium、composed exposure 都揉进同一个公网 origin；可以为 MCPHub/composition plane 使用独立 public endpoint/hostname。由此，MCPHub root OAuth namespace 与现有 gateway 冲突这一问题的严重程度显著降低，MCPHub pilot 可行性上调。

## Owner 架构倾向补充（2026-11-27）：MCPHub 接管边缘层

Owner 表示倾向于让 MCPHub 接管现有 gateway 的对外角色，“解放”当前 gateway。这里需要区分两种含义：A) MCPHub 成为公网边缘/聚合入口，现有 gateway 降级为本机 DSH upstream adapter；B) 完全移除现有 gateway 进程。A 与当前架构兼容；B 只有在 DSH harness 能通过其他方式提供等价 MCP/OpenAPI 能力且保留 workspace/session/binding 语义后才成立。当前不能把 B 当作已可行方案。

## Owner 认知确认（2026-11-27）：双层认证模型

Owner 确认/提出的理解：MCPHub 可使用独立公网域名；MCPHub 自带 OAuth 是面向访问该公网 MCP URL 的 downstream client/user；底层 upstream MCP server 若需要认证，应由 MCPHub 服务端预先配置并注入对应凭据，例如 JSON 配置中的 static headers 或 upstream OAuth。该理解与本设计草案的 security boundary 一致：downstream edge token 与 upstream credential 分离，客户端不直接持有 trilium/DSH 等 upstream 凭据。
