---
name: api-relay
description: >-
  Manage and invoke third-party API relay stations configured in the "API中转站"
  sidebar panel. Use whenever the user asks to open/manage API relays, check
  configured relay providers or model aliases, call a specific external/relay
  model (e.g., Claude, GPT, DeepSeek, Gemini via relay), or compare answers
  across multiple relay models.
---

# API中转站调度指南

本技能绑定 `api-relay` 插件（左侧边栏显示为 **「API中转站」**），用于在 Antigravity 对话中随时调用用户在可视化面板中配置好的各类 API 中转站与模型。

## 1. 工具路由规则

| 用户意图 | 调用工具 | 说明 |
| :--- | :--- | :--- |
| 打开中转站管理界面 / 配置新中转站 / 查看日志 | `open_relay_manager` | 可选传 `tab`: `providers` / `models` / `playground` / `logs` |
| 查看已配置哪些中转站或别名 | `relay_list_providers` | 返回脱敏后的可用中转站与别名列表 |
| 查询中转站里有哪些模型 | `relay_list_models` | 支持传 `provider`、`query` 过滤或 `refresh: true` 刷新远端 `/models` |
| 用中转站的某个模型执行问答/分析/审查 | `relay_chat` | `model` 支持传别名（如 `sonnet`）、`<providerId>/<modelId>` 或直接传模型 ID |
| 用多个中转站/模型同时回答同一问题做对比 | `relay_compare` | 传 `prompt` 与 `targets`（最多 6 个目标），并发返回横向对比结果 |

## 2. 安全红线（必须严格遵守）

1. **绝不索要或回显明文 API Key**：
   - 不要让用户在聊天输入框粘贴 API Key。
   - 若尚未配置中转站或缺少密钥，引导用户点击左侧边栏 **「API中转站」**（或调用 `open_relay_manager`）在可视化表单中录入，或使用本地环境变量模式。
2. **绝不读取或输出本地密钥存储文件**：
   - 严禁读取或回显 `${PLUGIN_DATA}/providers.json`。
3. **不确定模型 ID 时先查询**：
   - 当用户只说了模糊模型名（如“用中转站的 Claude”），先调用 `relay_list_providers` 或 `relay_list_models` 匹配精确的模型 ID 或别名，再发起 `relay_chat`。
