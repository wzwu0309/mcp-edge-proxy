# MCP Edge Proxy

在 [MCPHub](https://github.com/samanhappy/MCPHub) 外面套一层部署工具，用**一条命令**把本机的 MCP 能力以 OAuth 保护、工具级筛选的稳定公网端点暴露给 ChatGPT Web 等 MCP 客户端。

```text
MCP client（如 ChatGPT Web）
  -> https://<your-worker>.workers.dev/mcp/<group>   ← 稳定公网入口（Cloudflare Worker 反代）
  -> Quick Tunnel（临时地址轮换，对客户端不可见）
  -> 本机 MCPHub :39100                               ← OAuth、路由、能力组合
       └─ 本机 MCP servers（例如 Trilium 笔记、其他本地工具）
             -> http://127.0.0.1:<port>/mcp
```

## 这个项目是什么

MCPHub 本身是一个完整的 MCP 聚合 control plane。本仓库把锁定版本的 `@samanhappy/mcphub` npm 发行包当作依赖部署（不 vendor 上游源码），并补上裸 MCPHub 没有解决的"如何稳定地暴露到公网"这一层：

- **`start.mjs` 一键部署**：自动初始化配置 → 建立 Quick Tunnel → 把 tunnel 地址注册到 Cloudflare Worker → 启动 MCPHub。客户端始终只访问稳定的 Worker 域名，感知不到底层 tunnel 地址轮换。
- **零手工密钥**：首次运行自动生成 MCPHub 管理员密码（`ADMIN_PASSWORD`），种子化所有配置文件，并明确告诉你还有哪些值需要手工填。
- **凭据边界清晰**：Cloudflare 注册密钥（`ADMIN_SECRET`）只被注册脚本读取，不进入 MCPHub 进程环境；upstream 真实凭据只存在本机 `.env`，客户端永远看不到。

## 能做什么

- **多上游聚合**：多个本机 MCP server 挂进 MCPHub，按 group 组合暴露为 `/mcp/<group>` 端点，每个端点是一个独立的 MCP 服务。
- **工具级筛选（curation）**：group 可以只暴露 upstream 的部分工具。以 Trilium 笔记为例，`notes-readonly` 端点只暴露读/查类工具，写/删工具对客户端完全不可见。
- **标准 OAuth**：客户端走标准 OAuth（DCR + PKCE + refresh token），ChatGPT Web 等 MCP 客户端可直接接入；upstream 凭据由服务端持有，不下发。
- **稳定公网入口**：Worker 门面 + Quick Tunnel，客户端只认 Worker 域名。

## 快速开始

要求：Node.js >= 22，Cloudflare 账号，cloudflared。启动器是跨平台 Node 脚本，macOS / Linux / Windows 命令一致。

**1. 安装**

```bash
npm ci --prefix mcphub
# 如需国内镜像：npm ci --prefix mcphub --registry=https://registry.npmmirror.com
```

**2. Cloudflare 一次性配置**（约 10 分钟，全在控制台点选）

按 [docs/cloudflare/zh-CN/cloudflare.md](docs/cloudflare/zh-CN/cloudflare.md) 创建 Worker `mcphub`、独立 KV namespace 和 `ADMIN_SECRET`（你自己用 `openssl rand -hex 32` 生成的随机口令，不是 Cloudflare API Token；生成后先复制留存，下一步要用）。

**3. 启动**

```bash
node start.mjs
```

首次运行会自动种子化配置、生成管理员密码，然后告诉你还需要填什么——把 `WORKER_PUBLIC_URL` 和 `ADMIN_SECRET` 填进 `cloudflare/worker/.env`、把 `INSTALL_BASE_URL` 填进 `mcphub/.env`，再跑一次即可。启动成功后会打印 connector 速查表：

```text
=== ChatGPT connector cheat sheet ===
connector URL: https://mcphub.<subdomain>.workers.dev/mcp/notes-readonly
OAuth login:   username 'admin', password = ADMIN_PASSWORD in mcphub/.env
```

**4. 在 MCP 客户端中配置 connector**：填入上面的 URL，浏览器跳转后用 `admin` + `.env` 里的密码授权一次，之后靠 refresh token 自动续期。

## `node start.mjs` 启动的服务与端口

每次运行依次完成以下步骤（幂等，可安全重跑）：

| 组件 | 监听 | 说明 |
|---|---|---|
| cloudflared quick tunnel | 无本地监听（纯出站连接） | 把 `*.trycloudflare.com` 公网地址转发到 `127.0.0.1:39100`；每次启动轮换新地址，带 3 次退避重试应对出口限流；重跑只替换指向同一端口的旧 tunnel，不影响其他 cloudflared 进程 |
| MCPHub | `127.0.0.1:39100` | 核心服务：Dashboard、OAuth authorization server、`/mcp/<group>` 端点都在这里；前台运行（Ctrl-C 停止 MCPHub，tunnel 留在后台） |

中间一步不监听端口：`PUT /_upstream` 把新 tunnel 地址注册到 Cloudflare Worker（需 `cloudflare/worker/.env` 配好 `WORKER_PUBLIC_URL` + `ADMIN_SECRET`），客户端始终访问固定的 Worker 公网 origin。

- 端口可用环境变量 `PORT` 覆盖（默认 `39100`）。
- 日志：`logs/cloudflared-public.log`（每次启动截断）。
- **启动是同步的**：`node start.mjs` 会等待 MCPHub 健康检查通过、并探测公网链路（Worker → tunnel）确认可用后才退出——退出码 0 即代表"已在服务"，脚本本身不常驻，MCPHub 与 tunnel 在后台继续运行，无需 `nohup`/`&`。
- **重跑 `node start.mjs` 是幂等的**：自动替换上一实例的 launcher（pidfile 追踪，校验后才会杀）、占用本端口的旧 MCPHub（校验命令行确为 MCPHub，拒绝误杀其他进程）以及指向同一端口的旧 tunnel，无需手动 kill。只想停止后台 tunnel 时：macOS/Linux 用 `pkill -f 'cloudflared.*--url http://127.0.0.1:39100'`（端口改动时同步替换），Windows 用任务管理器结束 `cloudflared` 进程。
- `npm run start:local` 只启动 MCPHub 本身，不建 tunnel、不注册 Worker。

## 如何配置路由与工具筛选

MCPHub 的路由由两层配置决定：先把本机 MCP 服务注册进 `mcpServers`，再在 `groups` 中按场景组合和筛选，对外自动映射到 `/mcp/<group>`（也支持 `/mcp/<server>` 单上游直连）。

可以直接登录 Dashboard（`http://127.0.0.1:39100/` 或你的 Worker 域名）可视化配置，也可以编辑运行时配置文件 `mcphub/data/mcp_settings.json`（首次启动自动从 [mcphub/config/mcp_settings.example.json](mcphub/config/mcp_settings.example.json) 复制）。以 Trilium 笔记为例：

```json
{
  "mcpServers": {
    "trilium": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:37840/mcp",
      "enabled": true,
      "headers": {
        "Authorization": "Bearer ${TRILIUM_ETAPI_TOKEN}"
      }
    }
  },
  "groups": [
    {
      "name": "notes-readonly",
      "servers": [
        {
          "name": "trilium",
          "alias": "notes",
          "tools": ["search_notes", "get_note", "get_note_content"]
        }
      ]
    }
  ]
}
```

- **凭据注入**：upstream 的 token 写在 `mcphub/.env`，配置里用 `${ENV_VAR}` 引用，不会下发给客户端。
- **命名空间前缀**：group 成员设置 `alias` 后，对外工具名变为 `<alias>-<tool>`（如 `notes-search_notes`），未设 `alias` 时使用 `<server>-<tool>`。
- **工具白名单**：`tools` 填数组只暴露指定工具，填 `"all"` 暴露全部工具；公网端点建议只读优先，写工具单独建组显式挑选。
- **生效方式**：调整 group 成员后，新建立的 MCP session 会按新配置过滤；新增或启停 upstream 等连接级改动需重启 MCPHub。

## 本地开发

```bash
npm run start:local   # 只起本机 MCPHub，无公网暴露（自带初始化）
```

Dashboard 在 `http://127.0.0.1:39100/`（用户名 `admin`，密码见 `mcphub/.env` 的 `ADMIN_PASSWORD`）。

## 目录结构

```text
start.mjs                 ← 项目入口：一键公网部署（--local 则只起本机 MCPHub）
mcphub/                   ← MCPHub 本机部署：锁定的 npm 依赖与配置模板
cloudflare/worker/        ← Worker 代码与部署说明（独立部署，不随本机进程）
docs/                     ← 部署指南、设计与调研文档
```

## 凭据模型速览

| 凭据 | 用途 | 来源 |
|---|---|---|
| `ADMIN_PASSWORD` | MCPHub dashboard / OAuth 浏览器登录 | **首次运行自动生成**进 `mcphub/.env` |
| `ADMIN_SECRET` | 鉴权 Worker 的 `PUT /_upstream` 注册接口 | 你自己用 `openssl rand -hex 32` 生成，同时填入 Cloudflare Worker Secret 与 `cloudflare/worker/.env` |
| `TRILIUM_ETAPI_TOKEN` 等 | upstream 凭据，服务端持有 | 手工填入 `mcphub/.env`，配置中以 `${VAR}` 引用 |

细节见 [cloudflare/worker/README.md](cloudflare/worker/README.md)。

## 安全边界与实践经验

- `mcphub/data/mcp_settings.json` 是运行时文件（MCPHub 会把 OAuth client/token 回写进去），已 gitignore，**不要提交**。
- 两个 `.env` 刻意分离，不要合并：`mcphub/.env` 由 MCPHub 进程读取；`cloudflare/worker/.env` 只被 `start.mjs` 读取，从不进入任何子进程环境。
- **SSRF / loopback**：MCPHub 默认阻断回环地址 upstream，模板已通过 `systemConfig.network.allowedCidrs` 显式放行 `127.0.0.0/8` 与 `::1/128`；不要扩大成任意内网或全网放行。
- **最小权限暴露**：公网端点默认建议通过 `tools` 白名单只暴露只读工具（模板中 `notes-readonly` 以 Trilium 为例仅开放读/查工具、剔除写/删工具）；写操作建议单独建组按需开放，避免直接 `tools: "all"`。
- **OAuth 行为**：标准 DCR + PKCE + refresh token 可直接用于 ChatGPT Web 等 MCP 客户端；MCPHub 重启后 refresh token 仍可正常换取新 token；客户端的 bearer token 不会默认透传给 upstream。
- **热更新边界**：调整 `groups` 成员后，新建立的 MCP session 会按新配置生效；但新增、修改或启停 upstream 等连接级改动需重启 MCPHub。
- **`INSTALL_BASE_URL` 覆盖陷阱**：运行时 `mcp_settings.json` 中的 `systemConfig.install.baseUrl` 优先级高于环境变量 `INSTALL_BASE_URL`；如 OAuth metadata 里的 `issuer` 地址异常，先检查 settings 中是否写入了旧值（模板中已默认省略该字段）。
- **`ADMIN_PASSWORD` 仅首次建库生效**：只在首次初始化空用户库时生效一次，后续修改 `.env` 不会覆盖已有密码，需在 Dashboard 内修改。
- **Quick Tunnel 限制与演进建议**：Quick Tunnel 官方不支持 SSE，且可能受出口限流或本机代理干扰；如客户端需要 SSE 或更高稳定性，建议长期换用 Cloudflare Named Tunnel（独立固定域名，可省去 Worker 反代与 `/_upstream` 注册）。

## 文档索引

- [docs/README.md](docs/README.md) — 文档索引
- [docs/cloudflare/zh-CN/cloudflare.md](docs/cloudflare/zh-CN/cloudflare.md) — Cloudflare 配置指南（[English](docs/cloudflare/en/cloudflare.md)）
- [docs/routing-and-operations.md](docs/routing-and-operations.md) — 路由、工具筛选与运维指南
- [docs/architecture-and-notes.md](docs/architecture-and-notes.md) — 架构选型与调研摘要
- [cloudflare/worker/README.md](cloudflare/worker/README.md) — Worker 部署说明与凭据模型细节
