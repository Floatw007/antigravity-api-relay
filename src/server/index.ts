import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { listRemoteModels, sendChatRequest } from './relay-client.js';
import { RelayStore } from './store.js';
import type { ChatMessage, ProtocolType } from './types.js';

const APP_URI = 'ui://api-relay/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseDataDir(): string {
  const flag = process.argv.find((arg) => arg.startsWith('--data-dir='));
  if (flag) {
    const val = flag.slice('--data-dir='.length).trim();
    if (val) return path.resolve(val);
  }
  if (process.env.API_RELAY_DATA_DIR?.trim()) {
    return path.resolve(process.env.API_RELAY_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'api-relay');
}

function readAppHtml(): string {
  const candidates = [
    process.env.API_RELAY_APP_HTML?.trim(),
    path.resolve(__dirname, '../ui/app.html'),
    path.resolve(__dirname, '../../dist/ui/app.html'),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  return '<!doctype html><html><body><h3>API中转站 UI 资源未找到，请重新构建部署插件。</h3></body></html>';
}

function buildMessages(input: {
  prompt?: string;
  messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
  system_prompt?: string;
}): ChatMessage[] {
  const list: ChatMessage[] = [];
  if (input.system_prompt?.trim()) {
    list.push({ role: 'system', content: input.system_prompt.trim() });
  }
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    for (const m of input.messages) {
      if (m.role === 'system' && input.system_prompt?.trim()) continue;
      list.push({ role: m.role, content: m.content });
    }
  }
  if (input.prompt?.trim()) {
    list.push({ role: 'user', content: input.prompt.trim() });
  }
  if (list.length === 0) {
    throw new Error('请至少提供 prompt 或 messages 参数');
  }
  return list;
}

function summarizeStateText(store: RelayStore): string {
  const state = store.getStateForModel();
  if (state.providers.length === 0) {
    return '当前尚未配置已启用的 API 中转站。请在左侧「API中转站」管理面板中添加中转站并测试连通性。';
  }
  const lines = [
    `已启用中转站 (${state.providers.length}):`,
    ...state.providers.map((p) => {
      const def = p.id === state.defaultProviderId ? ' [默认]' : '';
      const status = p.lastStatus === 'ok' ? `正常 ${p.lastLatencyMs ?? '-'}ms` : p.lastStatus === 'error' ? '异常' : '未测速';
      return `- ${p.name} (id: ${p.id}, 协议: ${p.protocol}, 默认模型: ${p.defaultModel || '未设'}, 缓存模型数: ${p.modelCount}, 状态: ${status})${def}`;
    }),
  ];
  if (state.aliases.length > 0) {
    lines.push(
      `模型别名 (${state.aliases.length}):`,
      ...state.aliases.map((a) => `- ${a.alias} -> ${a.providerId}/${a.modelId}${a.description ? ` (${a.description})` : ''}`),
    );
  }
  return lines.join('\n');
}

const DATA_DIR = parseDataDir();
const store = new RelayStore(DATA_DIR);

const server = new McpServer(
  { name: 'api-relay_manager', version: '1.0.0' },
  { capabilities: { tools: {}, resources: {} } },
);

server.registerResource(
  'API中转站',
  APP_URI,
  {
    description: 'Antigravity API 中转站可视化管理面板',
    mimeType: APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

// ============================================================
// Model-visible tools (usable freely by Antigravity Agent)
// ============================================================

server.registerTool(
  'open_relay_manager',
  {
    title: 'API中转站',
    description: '打开「API中转站」可视化管理面板（查看/管理多个 API 中转站、测试连通性、绑定模型别名、在线测试及查看调用日志）。所有参数均可选。',
    inputSchema: {
      tab: z.enum(['providers', 'models', 'playground', 'logs']).optional().describe('默认打开的标签页'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: 'API中转站' },
          { type: 'aux_pane', title: 'API中转站' },
        ],
      },
    },
  },
  async (args) => {
    const uiState = store.getStateForUi();
    return {
      content: [{ type: 'text', text: summarizeStateText(store) }],
      structuredContent: {
        activeTab: args?.tab ?? 'providers',
        ...uiState,
      },
    };
  },
);

server.registerTool(
  'relay_list_providers',
  {
    title: '列出已配置的 API 中转站',
    description: '列出所有已启用的 API 中转站、默认中转站及快捷模型别名（不包含任何密钥信息）。',
    inputSchema: {},
  },
  async () => {
    const state = store.getStateForModel();
    return {
      content: [{ type: 'text', text: summarizeStateText(store) }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'relay_list_models',
  {
    title: '查询中转站可用模型',
    description: '查询指定（或全部已启用）中转站支持的模型列表，支持关键字过滤与强制远端刷新。',
    inputSchema: {
      provider: z.string().optional().describe('中转站 ID 或名称，省略则查询所有已启用中转站'),
      query: z.string().optional().describe('按关键字过滤模型 ID'),
      refresh: z.boolean().optional().describe('为 true 时向远端重新拉取 /models 列表'),
    },
  },
  async (args) => {
    const state = store.getStateForModel();
    const targetIds = args?.provider?.trim()
      ? state.providers
          .filter(
            (p) =>
              p.id.toLowerCase() === args.provider!.trim().toLowerCase() ||
              p.name.toLowerCase() === args.provider!.trim().toLowerCase(),
          )
          .map((p) => p.id)
      : state.providers.map((p) => p.id);

    if (targetIds.length === 0) {
      return {
        isError: true,
        content: [{ type: 'text', text: args.provider ? `未找到已启用的中转站 "${args.provider}"` : '当前没有已启用的中转站' }],
      };
    }

    const q = args.query?.trim().toLowerCase();
    const results: Array<{ providerId: string; providerName: string; models: string[]; error?: string }> = [];

    for (const id of targetIds) {
      const raw = store.getProviderRaw(id);
      if (!raw) continue;
      let models = store.getModelsForProvider(id);
      let error: string | undefined;

      if (args.refresh || models.length === 0) {
        try {
          const apiKey = store.resolveApiKey(raw);
          const remote = await listRemoteModels(raw, apiKey);
          store.updateProviderTestResult(id, {
            status: 'ok',
            latencyMs: remote.latencyMs,
            cachedModels: remote.models,
          });
          models = store.getModelsForProvider(id);
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
      }

      const filtered = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
      results.push({ providerId: raw.id, providerName: raw.name, models: filtered, error });
    }

    const textLines = results.map((r) => {
      const head = `### ${r.providerName} (${r.providerId}) — 共 ${r.models.length} 个模型`;
      if (r.error && r.models.length === 0) return `${head}\n拉取失败: ${r.error}`;
      const preview = r.models.slice(0, 60).join(', ');
      const more = r.models.length > 60 ? `\n...（其余 ${r.models.length - 60} 个，可传入 query 缩小范围）` : '';
      return `${head}\n${preview || '(无匹配模型)'}${more}`;
    });

    return {
      content: [{ type: 'text', text: textLines.join('\n\n') }],
      structuredContent: { results },
    };
  },
);

server.registerTool(
  'relay_chat',
  {
    title: '调用中转站模型',
    description:
      '通过已配置的 API 中转站调用任意模型。model 支持传模型别名（如 sonnet）、"<providerId>/<modelId>" 或模型 ID；省略 provider 则走默认中转站。',
    inputSchema: {
      prompt: z.string().optional().describe('单轮用户提示词'),
      messages: z
        .array(
          z.object({
            role: z.enum(['system', 'user', 'assistant']),
            content: z.string(),
          }),
        )
        .optional()
        .describe('多轮对话消息数组'),
      model: z.string().optional().describe('模型 ID、别名或 <providerId>/<modelId>'),
      provider: z.string().optional().describe('指定中转站 ID 或名称'),
      system_prompt: z.string().optional().describe('可选系统提示词'),
      temperature: z.number().min(0).max(2).optional().describe('采样温度'),
      max_tokens: z.number().int().positive().optional().describe('最大输出 Token 数'),
      timeout_ms: z.number().int().min(1000).max(300000).optional().describe('超时毫秒数（默认 120000）'),
    },
  },
  async (args) => {
    let providerId = '';
    let providerName = '';
    let modelId = '';
    let protocol: ProtocolType = 'openai-chat';
    const started = Date.now();

    try {
      const target = store.resolveTarget({ provider: args.provider, model: args.model });
      providerId = target.provider.id;
      providerName = target.provider.name;
      modelId = target.modelId;
      protocol = target.provider.protocol;

      const apiKey = store.resolveApiKey(target.provider);
      const messages = buildMessages(args);
      const res = await sendChatRequest(target.provider, apiKey, {
        modelId,
        messages,
        temperature: args.temperature,
        maxTokens: args.max_tokens,
        timeoutMs: args.timeout_ms,
      });

      store.appendLog({
        source: 'agent',
        providerId,
        providerName,
        modelId,
        protocol,
        latencyMs: res.latencyMs,
        status: 'ok',
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        totalTokens: res.usage.totalTokens,
      });

      const metaLine = `[${providerName} · ${modelId} · ${res.latencyMs}ms${res.usage.totalTokens ? ` · ${res.usage.totalTokens} tokens` : ''}]`;
      return {
        content: [{ type: 'text', text: `${res.text}\n\n---\n${metaLine}` }],
        structuredContent: {
          providerId,
          providerName,
          modelId,
          protocol,
          latencyMs: res.latencyMs,
          usage: res.usage,
          text: res.text,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (providerId) {
        store.appendLog({
          source: 'agent',
          providerId,
          providerName,
          modelId: modelId || '(unknown)',
          protocol,
          latencyMs: Date.now() - started,
          status: 'error',
          error: message,
        });
      }
      return {
        isError: true,
        content: [{ type: 'text', text: `调用中转站失败: ${message}` }],
      };
    }
  },
);

server.registerTool(
  'relay_compare',
  {
    title: '多模型并行对比调用',
    description: '并发调用多个中转站或模型回答同一问题，返回横向对比结果与耗时统计。targets 可填别名或 "<providerId>/<modelId>"。',
    inputSchema: {
      prompt: z.string().describe('要发送给所有目标模型的提示词'),
      targets: z.array(z.string()).min(1).max(6).describe('目标列表，如 ["sonnet", "relay_a/gpt-5.4"]'),
      system_prompt: z.string().optional().describe('可选系统提示词'),
      temperature: z.number().min(0).max(2).optional(),
      max_tokens: z.number().int().positive().optional(),
      timeout_ms: z.number().int().min(1000).max(300000).optional(),
    },
  },
  async (args) => {
    const messages = buildMessages({ prompt: args.prompt, system_prompt: args.system_prompt });

    const settled = await Promise.all(
      args.targets.map(async (targetSpec) => {
        const started = Date.now();
        let providerId = '';
        let providerName = '';
        let modelId = targetSpec;
        let protocol: ProtocolType = 'openai-chat';
        try {
          const resolved = store.resolveTarget({ model: targetSpec });
          providerId = resolved.provider.id;
          providerName = resolved.provider.name;
          modelId = resolved.modelId;
          protocol = resolved.provider.protocol;
          const apiKey = store.resolveApiKey(resolved.provider);

          const res = await sendChatRequest(resolved.provider, apiKey, {
            modelId,
            messages,
            temperature: args.temperature,
            maxTokens: args.max_tokens,
            timeoutMs: args.timeout_ms,
          });

          store.appendLog({
            source: 'agent',
            providerId,
            providerName,
            modelId,
            protocol,
            latencyMs: res.latencyMs,
            status: 'ok',
            promptTokens: res.usage.promptTokens,
            completionTokens: res.usage.completionTokens,
            totalTokens: res.usage.totalTokens,
          });

          return {
            target: targetSpec,
            ok: true as const,
            providerId,
            providerName,
            modelId,
            latencyMs: res.latencyMs,
            usage: res.usage,
            text: res.text,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (providerId) {
            store.appendLog({
              source: 'agent',
              providerId,
              providerName,
              modelId,
              protocol,
              latencyMs: Date.now() - started,
              status: 'error',
              error: message,
            });
          }
          return {
            target: targetSpec,
            ok: false as const,
            latencyMs: Date.now() - started,
            error: message,
          };
        }
      }),
    );

    const blocks = settled.map((item, i) => {
      if (item.ok) {
        const tok = item.usage.totalTokens ? `, ${item.usage.totalTokens} tokens` : '';
        return `### ${i + 1}. ${item.target} (${item.providerName} / ${item.modelId} · ${item.latencyMs}ms${tok})\n${item.text}`;
      }
      return `### ${i + 1}. ${item.target} (失败 · ${item.latencyMs}ms)\n错误: ${item.error}`;
    });

    return {
      content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }],
      structuredContent: { results: settled },
    };
  },
);

// ============================================================
// App-only tools (visible ONLY to the UI iframe, hidden from model)
// ============================================================

const APP_ONLY_META = { ui: { visibility: ['app'] as Array<'app' | 'model'> } };

server.registerTool(
  'app_get_state',
  {
    title: '获取中转站完整管理状态',
    description: 'UI 专用：返回脱敏后的中转站、别名与日志状态。',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const state = store.getStateForUi();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'app_save_provider',
  {
    title: '保存中转站配置',
    description: 'UI 专用：新增或更新中转站配置。',
    inputSchema: {
      id: z.string().optional(),
      name: z.string().min(1),
      protocol: z.enum(['openai-chat', 'openai-responses', 'anthropic', 'gemini']),
      baseUrl: z.string().min(1),
      authMode: z.enum(['inline', 'env']),
      apiKey: z.string().optional(),
      envKey: z.string().optional(),
      defaultModel: z.string().optional(),
      extraHeaders: z.record(z.string(), z.string()).optional(),
      enabled: z.boolean().optional(),
      manualModels: z.array(z.string()).optional(),
      setAsDefault: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.saveProvider(args);
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_delete_provider',
  {
    title: '删除中转站',
    description: 'UI 专用：删除指定中转站及其关联别名。',
    inputSchema: {
      id: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.deleteProvider(args.id);
      return {
        content: [{ type: 'text', text: 'deleted' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_set_default',
  {
    title: '设置默认中转站',
    description: 'UI 专用：设置默认路由中转站。',
    inputSchema: {
      id: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.setDefaultProvider(args.id);
      return {
        content: [{ type: 'text', text: 'updated' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_test_provider',
  {
    title: '测试中转站连通性并拉取模型',
    description: 'UI 专用：测速并更新缓存模型列表。',
    inputSchema: {
      id: z.string().min(1),
      testModel: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const raw = store.getProviderRaw(args.id);
    if (!raw) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到中转站: ${args.id}` }],
      };
    }

    const started = Date.now();
    try {
      const apiKey = store.resolveApiKey(raw);
      const res = await listRemoteModels(raw, apiKey);
      const state = store.updateProviderTestResult(raw.id, {
        status: 'ok',
        latencyMs: res.latencyMs,
        cachedModels: res.models,
      });
      store.appendLog({
        source: 'test',
        providerId: raw.id,
        providerName: raw.name,
        modelId: '(models)',
        protocol: raw.protocol,
        latencyMs: res.latencyMs,
        status: 'ok',
      });
      return {
        content: [{ type: 'text', text: `连接成功 (${res.latencyMs}ms)，拉取到 ${res.models.length} 个模型` }],
        structuredContent: {
          ok: true,
          latencyMs: res.latencyMs,
          modelsCount: res.models.length,
          state,
        },
      };
    } catch (listErr) {
      const listMsg = listErr instanceof Error ? listErr.message : String(listErr);
      const fallbackModel = args.testModel?.trim() || raw.defaultModel;
      // If relay doesn't implement /models (e.g. 404) but has a default model, try a minimal chat ping
      if (fallbackModel && listMsg.startsWith('HTTP 404')) {
        try {
          const apiKey = store.resolveApiKey(raw);
          const ping = await sendChatRequest(raw, apiKey, {
            modelId: fallbackModel,
            messages: [{ role: 'user', content: 'ping' }],
            maxTokens: 8,
            timeoutMs: 25_000,
          });
          const state = store.updateProviderTestResult(raw.id, {
            status: 'ok',
            latencyMs: ping.latencyMs,
          });
          store.appendLog({
            source: 'test',
            providerId: raw.id,
            providerName: raw.name,
            modelId: fallbackModel,
            protocol: raw.protocol,
            latencyMs: ping.latencyMs,
            status: 'ok',
          });
          return {
            content: [{ type: 'text', text: `该中转站未开放 /models，但默认模型 ${fallbackModel} 实测连通 (${ping.latencyMs}ms)` }],
            structuredContent: {
              ok: true,
              latencyMs: ping.latencyMs,
              modelsCount: raw.manualModels.length + raw.cachedModels.length,
              note: '未开放 /models 接口，已通过默认模型实测连通',
              state,
            },
          };
        } catch (pingErr) {
          const pingMsg = pingErr instanceof Error ? pingErr.message : String(pingErr);
          const latencyMs = Date.now() - started;
          const state = store.updateProviderTestResult(raw.id, {
            status: 'error',
            latencyMs,
            error: pingMsg,
          });
          store.appendLog({
            source: 'test',
            providerId: raw.id,
            providerName: raw.name,
            modelId: fallbackModel,
            protocol: raw.protocol,
            latencyMs,
            status: 'error',
            error: pingMsg,
          });
          return {
            content: [{ type: 'text', text: pingMsg }],
            structuredContent: { ok: false, latencyMs, modelsCount: 0, error: pingMsg, state },
          };
        }
      }

      const latencyMs = Date.now() - started;
      const state = store.updateProviderTestResult(raw.id, {
        status: 'error',
        latencyMs,
        error: listMsg,
      });
      store.appendLog({
        source: 'test',
        providerId: raw.id,
        providerName: raw.name,
        modelId: '(models)',
        protocol: raw.protocol,
        latencyMs,
        status: 'error',
        error: listMsg,
      });
      return {
        content: [{ type: 'text', text: listMsg }],
        structuredContent: { ok: false, latencyMs, modelsCount: 0, error: listMsg, state },
      };
    }
  },
);

server.registerTool(
  'app_add_manual_models',
  {
    title: '手动补充模型 ID',
    description: 'UI 专用：为不支持 /models 接口的中转站手动添加模型列表。',
    inputSchema: {
      providerId: z.string().min(1),
      models: z.array(z.string()).min(1),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.addManualModels(args.providerId, args.models);
      return {
        content: [{ type: 'text', text: 'added' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_save_alias',
  {
    title: '保存模型别名',
    description: 'UI 专用：绑定或更新快捷模型别名。',
    inputSchema: {
      alias: z.string().min(1),
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      description: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.saveAlias(args);
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_delete_alias',
  {
    title: '删除模型别名',
    description: 'UI 专用：移除指定模型别名。',
    inputSchema: {
      alias: z.string().min(1),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    try {
      const state = store.deleteAlias(args.alias);
      return {
        content: [{ type: 'text', text: 'deleted' }],
        structuredContent: state as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  },
);

server.registerTool(
  'app_playground_chat',
  {
    title: '测试台单次对话',
    description: 'UI 专用：在可视化面板测试台发起单次测试调用。',
    inputSchema: {
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      prompt: z.string().min(1),
      systemPrompt: z.string().optional(),
      temperature: z.number().min(0).max(2).optional(),
      maxTokens: z.number().int().positive().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (args) => {
    const raw = store.getProviderRaw(args.providerId);
    if (!raw) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到中转站: ${args.providerId}` }],
      };
    }
    const started = Date.now();
    try {
      const apiKey = store.resolveApiKey(raw);
      const messages = buildMessages({
        prompt: args.prompt,
        system_prompt: args.systemPrompt,
      });
      const res = await sendChatRequest(raw, apiKey, {
        modelId: args.modelId,
        messages,
        temperature: args.temperature,
        maxTokens: args.maxTokens,
      });
      store.appendLog({
        source: 'playground',
        providerId: raw.id,
        providerName: raw.name,
        modelId: args.modelId,
        protocol: raw.protocol,
        latencyMs: res.latencyMs,
        status: 'ok',
        promptTokens: res.usage.promptTokens,
        completionTokens: res.usage.completionTokens,
        totalTokens: res.usage.totalTokens,
      });
      const state = store.getStateForUi();
      return {
        content: [{ type: 'text', text: res.text }],
        structuredContent: {
          text: res.text,
          latencyMs: res.latencyMs,
          usage: res.usage,
          providerName: raw.name,
          modelId: args.modelId,
          state,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      store.appendLog({
        source: 'playground',
        providerId: raw.id,
        providerName: raw.name,
        modelId: args.modelId,
        protocol: raw.protocol,
        latencyMs: Date.now() - started,
        status: 'error',
        error: message,
      });
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: {
          error: message,
          state: store.getStateForUi(),
        },
      };
    }
  },
);

server.registerTool(
  'app_clear_logs',
  {
    title: '清空调用日志',
    description: 'UI 专用：清空最近调用日志。',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const state = store.clearLogs();
    return {
      content: [{ type: 'text', text: 'cleared' }],
      structuredContent: state as unknown as Record<string, unknown>,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
