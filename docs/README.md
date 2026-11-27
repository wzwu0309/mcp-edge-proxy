# MCP Edge Proxy 文档索引

本目录集中保存 MCP edge proxy / MCPHub pilot 的设计、调研、评估和操作文档。前三份文档最初在 `chatgpt-web-local-runtime` 中起草，已随 pilot 迁移到本仓库。

## 推荐阅读顺序

1. [`design-mcp-edge-proxy.md`](design-mcp-edge-proxy.md) — 问题背景、目标架构、passthrough/composed exposure 语义、替代/迁移决策脉络。
2. [`research-mcp-proxy-projects.md`](research-mcp-proxy-projects.md) — GitHub 上 MCP proxy/gateway/composer 开源项目调研，说明为什么选择 MCPHub 做 pilot。
3. [`evaluation-mcphub-adaptation.md`](evaluation-mcphub-adaptation.md) — MCPHub 能力、限制、部署边界和本地验证结论。
4. [`pilot-runbook.md`](pilot-runbook.md) — 当前仓库的实际操作手册、smoke test 和后续 adoption gate。

## 当前有效性

- 设计/调研/评估文档保留决策脉络，部分早期表述反映当时尚未验证的边界。
- 最新可重复验证结果以 [`pilot-runbook.md`](pilot-runbook.md) 和 `scripts/smoke-*.sh` 为准。
- 已本地验证：MCPHub composition、OAuth、refresh/restart、真实 trilium upstream、`notes-readonly` capability curation。
- 未验证：DSH upstream integration、Cloudflare public hostname、真实 ChatGPT Web OAuth connector。
