# Cloudflare 配置

[English](../en/cloudflare.md) | 中文

Worker 门面把轮换的 quick tunnel 变成一个**固定不变的公网 origin** 给
MCP 客户端连接器用。在 Cloudflare 控制台一次性配置；免费套餐绰绰有余
(每天 10 万请求，含 KV)。

```
start.mjs ──PUT /_upstream──> Worker (mcphub.<you>.workers.dev)
                                       │  tunnel URL 存进 KV(UPSTREAM)
                                       ▼
MCP 客户端 ──其他所有请求──>   原样代理到当前 tunnel → 本机 MCPHub
```

> 截图来自最初部署时的控制台操作，部分图中 Worker 名为 `dsh-gw`；
> 本项目请按下文以 `mcphub` 命名，dashboard 操作流程相同。

## 步骤

### 1. 创建 Worker

 **(1) 在 [Cloudflare 控制台](https://dash.cloudflare.com) → Compute -> Workers & Pages → create application →**
![Workers & Pages → Create application](../images/create-worker-1.png)

**(2)Start with a Hello World! →**
![Start with Hello World!](../images/create-worker-2.png)

**(3)Worker Name 命名 `mcphub` → Deploy（先不管预先提供的 hello-world 代码） →**

![Worker name + Deploy](../images/create-worker-3.png)

**(4)然后打开这个 worker → Edit code →**
![worker → Edit code](../images/create-worker-4.png)

**(5)把内容整个换成本仓库的 [`cloudflare/worker/_worker.js`](../../../cloudflare/worker/_worker.js) → Deploy**。
![粘贴 _worker.js → Deploy](../images/create-worker-5.png)

### 2. 创建 KV 命名空间

 **在 [Cloudflare 控制台](https://dash.cloudflare.com) → Storage & databases -> Workers KV → Create a KV namespace** → 命名如
`mcphub-upstream`。命名空间名字随意，关键是下一步的**绑定名**。
![Storage & databases → Workers KV](../images/create-kv-1.png)
![Create a KV namespace](../images/create-kv-2.png)

### 3. 把 KV 绑定为 `UPSTREAM`

**回到前面的 worker → Settings → Bindings → Add binding → KV namespace →**
变量名 **`UPSTREAM`**（必须一字不差 —— 因为代码读 `env.UPSTREAM`)→
选中刚才创建的 `mcphub-upstream` → 保存。
![worker → Settings → Bindings](../images/bind-upstream-1.png)
![Add binding](../images/bind-upstream-2.png)
![KV namespace 绑定](../images/bind-upstream-3.png)
![变量名 UPSTREAM + 选中命名空间](../images/bind-upstream-4.png)

### 4. 添加 `ADMIN_SECRET`

`ADMIN_SECRET` **不是 Cloudflare 提供的 API Token，而是你自己生成的一串随机口令**——`start.mjs` 每次拿到新的临时 tunnel 地址时，会带着这串口令调用 `PUT /_upstream` 把地址登记给 Worker，防止外人篡改你的公网入口。

```bash
openssl rand -hex 32
```

**回到前面的 worker → Settings → Variables and Secrets → Add →**
类型选 **Secret** → 名字 **`ADMIN_SECRET`** →

保存前先复制留存这串值——Cloudflare 的 Secret 保存后无法再次查看明文，下一步还需要把同一个值手动填进 `cloudflare/worker/.env`（启动脚本不会自动生成它）。
![Variables and Secrets → Add](../images/admin-secret-1.png)
![类型 Secret + 名字 ADMIN_SECRET](../images/admin-secret-2.png)

### 5. 填写本地配置

worker 的 URL 在它的概览页能看到
(`https://mcphub.<subdomain>.workers.dev`)。WORKER_PUBLIC_URL 为下图红色方框标记处：
![worker 概览页的 workers.dev URL](../images/env-conf-1.png)

先准备好两个本地配置文件，避免后面找不到文件：在仓库根目录运行一次 `node start.mjs`——它会自动从模板种子化 `cloudflare/worker/.env` 和 `mcphub/.env`（并自动生成 MCPHub 的 `ADMIN_PASSWORD`），然后列出还需要手动填的值并退出；也可以手动 `cp cloudflare/worker/.env.example cloudflare/worker/.env && cp mcphub/.env.example mcphub/.env`。

填写 `cloudflare/worker/.env`：

```bash
WORKER_PUBLIC_URL=https://mcphub.<subdomain>.workers.dev
ADMIN_SECRET=<与 Worker 后台相同的密钥串>
# PROXY=http://127.0.0.1:7897   # 本机直连 workers.dev 不通时填
```

同时在 `mcphub/.env` 里把 `INSTALL_BASE_URL` 设为**同一个 Worker 地址**
（MCPHub 的 OAuth metadata 必须对外广告 Worker origin，而不是 tunnel 地址）：

```bash
INSTALL_BASE_URL=https://mcphub.<subdomain>.workers.dev
```

## 验证

```bash
# KV 绑定 + 代码接好了吗?(预期: "upstream not registered yet",HTTP 503)
curl -i "$WORKER_PUBLIC_URL/"

# 管理端点有保护吗?(预期: "forbidden",HTTP 403)
curl -i -X PUT "$WORKER_PUBLIC_URL/_upstream" \
  -H "Authorization: Bearer wrong" -d "https://x.trycloudflare.com"
```

然后运行 `node start.mjs` —— 输出 "published to worker
facade" 即注册成功。最后验证全链路(Worker → tunnel → MCPHub):

```bash
curl "$WORKER_PUBLIC_URL/.well-known/oauth-authorization-server"
# 返回 OAuth JSON,issuer 应等于 Worker 地址
curl "$WORKER_PUBLIC_URL/.well-known/oauth-protected-resource/mcp/notes-readonly"
# 返回 resource = "$WORKER_PUBLIC_URL/mcp/notes-readonly" 的 JSON
# （notes-readonly 是配置模板中的示例 group，可换成你实际配置的任何 group 名）
```

## 排错

| 症状 | 原因 |
|---|---|
| `KV binding UPSTREAM is not configured`(500) | 绑定没建或名字写错 —— 必须正好是 `UPSTREAM` |
| `start.mjs` 之后仍 `upstream not registered yet`(503) | `/_upstream` PUT 失败 —— 查 `cloudflare/worker/.env` 里的 `ADMIN_SECRET` 和 `PROXY` |
| PUT 返回 `forbidden`(403) | Worker 密钥与 `cloudflare/worker/.env` 不一致 |
| `ADMIN_SECRET is not configured`(500) | Worker 后台还没添加 `ADMIN_SECRET` secret |
| 本机访问不了 Worker URL | 网络封 `*.workers.dev` —— 在 `cloudflare/worker/.env` 设 `PROXY=`(外部 MCP 客户端不受影响) |
| OAuth metadata 里 issuer 是 localhost 或 tunnel 地址 | `mcphub/.env` 的 `INSTALL_BASE_URL` 没设成 Worker 地址，或 settings 文件里 `systemConfig.install.baseUrl` 覆盖冲突 |

## 安全说明

- Worker 终结 TLS —— 它能看到请求/响应**明文**。按模板配置时 MCP 路由由
  MCPHub OAuth Bearer 保护;tunnel URL 泄露本身不授予任何权限。
- `ADMIN_SECRET` 只守 `PUT /_upstream`;其他路径原样代理。它只是 tunnel
  注册凭据 —— 与 MCPHub 的 `ADMIN_PASSWORD`(dashboard / OAuth 登录密码)
  是不同的凭据,必须分别使用不同的随机值。密钥泄露会让攻击者把你的门面
  指到*他们的*上游 —— 一旦发生就轮换(Worker 后台和 `cloudflare/worker/.env`
  一起换)。
- KV 里只存一个值:当前 tunnel 源。没有凭据,没有流量数据。
