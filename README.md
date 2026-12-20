# Antigravity API 中转站 (`api-relay`)

一个原生的 **Antigravity 插件 + MCP App**，在 Antigravity 左侧边栏与右侧辅助面板提供内置可视化管理界面（**「API中转站」**），支持接入多个第三方 API 中转站，并在任意对话中随时调用任意模型。

---

## 核心特性

- **原生内置可视化面板（MCP App）**：
  - 同时注册 Antigravity 左侧边栏入口（`global`）与辅助面板入口（`aux_pane`），自动适配浅色 / 深色主题，无需切换外部浏览器。
  - 提供 **中转站管理**、**模型与别名**、**在线测试台**、**用量与计费** 四个标签页。
- **剩余额度实时查询与本地折算计费**：
  - 自动探测主流中转站余额接口（`OpenAI Billing`、`New-API /api/usage/token`、`OpenRouter`、`DeepSeek`、`Sub2API`），并支持手动初始额度本地扣减兜底。
  - 内置主流模型参考单价并支持自定义模型单价、按中转站配置分组倍率（如 `0.12x`）与美元/人民币汇率（如 `7.2` 或 `1`），持久统计今日与累计消耗的输入/输出 Token 数及折算金额（`$ / ¥`）。
  - 在对话中可直接通过 `relay_usage_summary` 查询剩余额度与花费。
- **多中转站 & 多协议支持**：
  - `openai-chat`（`POST /chat/completions`）
  - `openai-responses`（`POST /responses`）
  - `anthropic`（`POST /messages`）
  - `gemini`（`POST /v1beta/models/{model}:generateContent`）
- **模型发现与短别名路由**：
  - 一键测速并拉取远端 `/models` 列表；支持为未开放 `/models` 接口的中转站手动补充模型 ID。
  - 支持绑定短别名（如 `sonnet`、`gpt`、`r1`），或通过 `<providerId>/<modelId>` 精确指定目标中转站。
- **对话内自由调用 & 多模型对比**：
  - Agent 可在对话中按需调用 `relay_chat`、`relay_compare`（最多 6 个模型并行对比）、`relay_list_providers`、`relay_list_models` 与 `open_relay_manager`。

---

## 密钥与安全设计

- **管理写操作对模型完全不可见**：所有增删改、测速、在线测试台工具均标记为 `app-only`（`_meta.ui.visibility: ["app"]`），LLM 无法调用或篡改配置。
- **双密钥模式可选**：
  1. **本地受保护存储**：在 UI 录入后，服务端以原子写入方式保存至 `${PLUGIN_DATA}/providers.json`（文件权限强制 `0600`），UI 仅显示脱敏掩码。
  2. **环境变量引用**：仅记录环境变量名，本地磁盘零明文密钥。
- **零密钥回显**：`relay_list_providers`、调用日志与异常报错均不输出原始 API Key，请求报错中的敏感令牌会被自动脱敏为 `[REDACTED]`。

---

## 环境要求

- **Node.js** `>= 22`
- **Google Antigravity**（桌面端 / IDE / CLI）

---

## 快速安装与部署

```bash
git clone https://github.com/Floatw007/antigravity-api-relay.git
cd antigravity-api-relay
npm install
npm run build
npm run deploy
```

`npm run deploy` 会将打包后的单文件 MCP Server（`server/mcp-server.mjs`）、单文件自包含前端（`ui/app.html`）、插件清单与技能自动部署到 `~/.gemini/config/plugins/api-relay/`，Antigravity 会自动发现并加载插件。

---

## 使用方式

1. **打开面板配置中转站**：
   - 点击 Antigravity 左侧边栏中的 **「API中转站」**（或在辅助面板 `+` 菜单中选择 **「API中转站」**）。
   - 点击 **「+ 添加中转站」**，填写名称、协议类型、Base URL 与 API Key（或环境变量名），保存后点击 **「测试 & 拉取模型」**。
2. **绑定快捷别名（可选）**：
   - 在 **「模型与别名」** 页为常用模型设置短别名。
3. **在任意对话中直接调用**：
   - “用中转站的 `<别名或模型ID>` 帮我审查这段代码”
   - “用中转站的 `modelA` 和 `modelB` 并行对比一下这个架构方案”
   - “刷新一下中转站的模型列表”

---

## 开发与测试

```bash
# TypeScript 类型检查
npm run typecheck

# 运行单元测试与基于部署产物的 MCP 集成测试
npm test

# 构建单文件前端与服务端
npm run build
```

---

## License

[MIT](./LICENSE)
