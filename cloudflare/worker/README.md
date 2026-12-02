# MCPHub Cloudflare Worker

为 Worker `mcphub` 部署 [`_worker.js`](_worker.js)。创建独立的 KV namespace（例如 `mcphub-upstream`），绑定名为 `UPSTREAM`，并配置一个新的 `ADMIN_SECRET`。不要复用其他部署的 KV namespace 或密钥。

## `ADMIN_SECRET` 与 `ADMIN_PASSWORD` 的区别

- **`ADMIN_SECRET`**（本目录 Worker）：**你在部署 Worker 时自己创建**——Cloudflare Worker → Settings → Variables and Secrets → Add → 类型 Secret → 名字 `ADMIN_SECRET`，值建议用 `openssl rand -hex 32` 生成。然后把**同一个值**手动抄进本目录的 `.env`（`cloudflare/worker/.env` 的 `ADMIN_SECRET=` 行）；`start.sh` 注册 tunnel 时只从那里读取它。它唯一的作用是鉴权 `PUT /_upstream`（上传当前 tunnel 地址）；**不要写进 `mcphub/.env`**，也不要交给 MCP 客户端或浏览器。
- **`ADMIN_PASSWORD`**（MCPHub）：**无需手工准备**——首次运行 `start.sh`（或 `npm run start:local`）时会自动生成并写入 `mcphub/.env`，已有值不会被覆盖。它是 MCPHub dashboard 的管理员密码，也用于浏览器中的 OAuth 登录/授权。Cloudflare Worker 不需要知道它。

两者保护不同入口，值互不相关，轮换互不影响。

- `PUT /_upstream` 需要 `Authorization: Bearer <ADMIN_SECRET>`，请求体是指向本机 MCPHub `:39100` 的 Tunnel HTTPS origin，不带路径。这个值存进 KV。
- 把 Worker 的公网 origin 填入 `mcphub/.env` 的 `INSTALL_BASE_URL`；如果运行时 settings 已设置 `systemConfig.install.baseUrl`，要同步修改或移除该字段。使用 Worker URL，不是 Tunnel URL。
- 本机 `mcphub/start-mcphub.sh` 只启动 MCPHub，不会创建 Tunnel 或注册上游。

这个 Worker 会转发全部其他路径，不是访问控制层——请保持 MCPHub 认证开启，公网部署先只接无敏感数据的只读端点。Quick Tunnel 不支持 SSE；需要 SSE 或更高稳定性时建议改用 Cloudflare Named Tunnel。本目录不包含部署凭据，也不会自动部署到 Cloudflare。

来源：[原始 _worker.js](https://github.com/wzwu0309/chatgpt-web-local-runtime/blob/a8bb99c0ea6e5c104efec7420946ebd51a48c50e/dsh-mcp-gateway/worker/_worker.js)（[MIT License](LICENSE)）。

## 启动公网部署

从仓库根目录运行：

```bash
bash start.sh
```

首次运行会自动从模板种子化 `cloudflare/worker/.env`（并生成 MCPHub 的 `ADMIN_PASSWORD`），然后告诉你还需要手动填哪些值——在 Cloudflare 部署好 Worker 后，把 `WORKER_PUBLIC_URL` 和 `ADMIN_SECRET` 填进这个文件再跑一次即可。

启动流程依次完成：启动指向 MCPHub 端口的 quick tunnel → 用 `ADMIN_SECRET` 把 tunnel 地址 `PUT /_upstream` 注册到 Worker → 前台启动 `mcphub/start-mcphub.sh`。tunnel 在后台持续运行，重跑脚本会只替换指向同一端口的旧 tunnel，不影响其他 tunnel。启动前会校验 `mcphub/.env` 的 `INSTALL_BASE_URL` 与 Worker URL 一致，避免 OAuth issuer 元数据出错。
