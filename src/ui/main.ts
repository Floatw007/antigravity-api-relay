import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type ProtocolType = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
type AuthMode = 'inline' | 'env';
type TabId = 'providers' | 'models' | 'playground' | 'logs';

interface UiProvider {
  id: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  authMode: AuthMode;
  envKey?: string;
  hasKey: boolean;
  maskedKey: string;
  defaultModel?: string;
  extraHeaders?: Record<string, string>;
  enabled: boolean;
  cachedModels: string[];
  manualModels: string[];
  allModels: string[];
  lastTestAt?: string;
  lastLatencyMs?: number;
  lastStatus?: 'ok' | 'error';
  lastError?: string;
}

interface ModelAlias {
  alias: string;
  providerId: string;
  modelId: string;
  description?: string;
}

interface CallLogEntry {
  id: string;
  timestamp: string;
  source: 'agent' | 'playground' | 'test';
  providerId: string;
  providerName: string;
  modelId: string;
  protocol: ProtocolType;
  latencyMs: number;
  status: 'ok' | 'error';
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  error?: string;
}

interface UiState {
  activeTab?: TabId;
  defaultProviderId?: string;
  providers: UiProvider[];
  aliases: ModelAlias[];
  logs: CallLogEntry[];
}

const PROTOCOL_LABELS: Record<ProtocolType, string> = {
  'openai-chat': 'OpenAI Chat (/chat/completions)',
  'openai-responses': 'OpenAI Responses (/responses)',
  anthropic: 'Anthropic (/messages)',
  gemini: 'Gemini Native (/v1beta)',
};

const BASE_URL_HINTS: Record<ProtocolType, string> = {
  'openai-chat': 'https://your-relay.example.com/v1',
  'openai-responses': 'https://your-relay.example.com/v1',
  anthropic: 'https://your-relay.example.com/v1',
  gemini: 'https://your-relay.example.com',
};

const app = new App({ name: 'API中转站', version: '1.0.0' }, {});

let state: UiState = {
  providers: [],
  aliases: [],
  logs: [],
};

let activeTab: TabId = 'providers';
let busyProviderIds = new Set<string>();
let confirmDeleteProviderId: string | null = null;
let confirmDeleteAlias: string | null = null;

// Modal state for provider editor
let editorOpen = false;
let editingProviderId: string | null = null;
let formProtocol: ProtocolType = 'openai-chat';
let formAuthMode: AuthMode = 'inline';

// Models tab state
let modelFilterProvider = 'all';
let modelSearchQuery = '';
let aliasDraft: { providerId: string; modelId: string; alias: string; description: string } | null = null;
let manualModelInput = '';
let manualModelProviderId = '';

// Playground state
let pgTargetMode: 'provider' | 'alias' = 'provider';
let pgProviderId = '';
let pgModelId = '';
let pgAlias = '';
let pgSystemPrompt = '';
let pgPrompt = '';
let pgTemperature = '';
let pgMaxTokens = '';
let pgLoading = false;
let pgResult: {
  ok: boolean;
  text?: string;
  error?: string;
  latencyMs?: number;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  providerName?: string;
  modelId?: string;
} | null = null;

let hostCanSendMessage = false;
let toasts: Array<{ id: number; kind: 'ok' | 'err'; text: string }> = [];
let toastSeq = 0;

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(text: string, kind: 'ok' | 'err' = 'ok'): void {
  const id = ++toastSeq;
  toasts.push({ id, kind, text });
  renderToasts();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    renderToasts();
  }, 3600);
}

function applyStructuredState(sc: unknown): void {
  if (!sc || typeof sc !== 'object') return;
  const obj = sc as Partial<UiState>;
  if (Array.isArray(obj.providers)) {
    state = {
      defaultProviderId: obj.defaultProviderId,
      providers: obj.providers,
      aliases: Array.isArray(obj.aliases) ? obj.aliases : [],
      logs: Array.isArray(obj.logs) ? obj.logs : [],
    };
    if (obj.activeTab && ['providers', 'models', 'playground', 'logs'].includes(obj.activeTab)) {
      activeTab = obj.activeTab;
    }
    syncDefaults();
  }
}

function syncDefaults(): void {
  if (!pgProviderId || !state.providers.some((p) => p.id === pgProviderId)) {
    const def = state.providers.find((p) => p.id === state.defaultProviderId) ?? state.providers[0];
    pgProviderId = def?.id ?? '';
    pgModelId = def?.defaultModel ?? def?.allModels[0] ?? '';
  }
  if (!manualModelProviderId || !state.providers.some((p) => p.id === manualModelProviderId)) {
    manualModelProviderId = state.defaultProviderId ?? state.providers[0]?.id ?? '';
  }
  if (state.aliases.length > 0 && (!pgAlias || !state.aliases.some((a) => a.alias === pgAlias))) {
    pgAlias = state.aliases[0].alias;
  }
}

async function callAppTool<T = unknown>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const msg =
      res.content
        ?.map((c) => ('text' in c ? c.text : ''))
        .filter(Boolean)
        .join('\n') || '操作失败';
    throw new Error(msg);
  }
  return res.structuredContent as T;
}

async function refreshState(): Promise<void> {
  const next = await callAppTool<UiState>('app_get_state');
  applyStructuredState(next);
  render();
}

function formatTime(iso?: string): string {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function openEditor(providerId: string | null): void {
  editingProviderId = providerId;
  if (providerId) {
    const existing = state.providers.find((p) => p.id === providerId);
    formProtocol = existing?.protocol ?? 'openai-chat';
    formAuthMode = existing?.authMode ?? 'inline';
  } else {
    formProtocol = 'openai-chat';
    formAuthMode = 'inline';
  }
  editorOpen = true;
  render();
}

function closeEditor(): void {
  editorOpen = false;
  editingProviderId = null;
  render();
}

function renderToasts(): void {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  container.innerHTML = toasts
    .map((t) => `<div class="toast ${t.kind}">${esc(t.text)}</div>`)
    .join('');
}

function renderProvidersTab(): string {
  if (state.providers.length === 0) {
    return `
      <div class="empty-box">
        <h3>尚未配置任何 API 中转站</h3>
        <p>添加你的中转站（支持 OpenAI Chat、Responses、Anthropic、Gemini 协议）并拉取模型后，即可在 Antigravity 任意对话中自由点名调用。</p>
        <button class="btn btn-primary" data-action="open-add">+ 添加第一个中转站</button>
      </div>
    `;
  }

  return `
    <div class="card-grid">
      ${state.providers
        .map((p) => {
          const isDef = p.id === state.defaultProviderId;
          const isBusy = busyProviderIds.has(p.id);
          const isConfirmDel = confirmDeleteProviderId === p.id;
          const statusBadge =
            p.lastStatus === 'ok'
              ? `<span class="badge badge-success">● 正常 ${p.lastLatencyMs ?? 0}ms</span>`
              : p.lastStatus === 'error'
                ? `<span class="badge badge-danger">● 异常</span>`
                : `<span class="badge">○ 未测试</span>`;

          return `
            <div class="card ${isDef ? 'is-default' : ''} ${!p.enabled ? 'is-disabled' : ''}">
              <div class="card-head">
                <div>
                  <div class="card-title-row">
                    <h4 class="card-title">${esc(p.name)}</h4>
                    ${isDef ? `<span class="badge badge-info">★ 默认</span>` : ''}
                    ${statusBadge}
                  </div>
                  <div class="hint mono">id: ${esc(p.id)}</div>
                </div>
                <label class="switch" title="启用或禁用此中转站">
                  <input type="checkbox" data-action="toggle-enabled" data-id="${esc(p.id)}" ${p.enabled ? 'checked' : ''} />
                  <span>${p.enabled ? '已启用' : '已禁用'}</span>
                </label>
              </div>

              <div class="meta-rows">
                <div class="meta-row">
                  <span>协议类型</span>
                  <span class="badge">${esc(p.protocol)}</span>
                </div>
                <div class="meta-row">
                  <span>Base URL</span>
                  <span class="meta-val mono" title="${esc(p.baseUrl)}">${esc(p.baseUrl)}</span>
                </div>
                <div class="meta-row">
                  <span>密钥凭证</span>
                  <span class="meta-val mono">${esc(p.maskedKey)}</span>
                </div>
                <div class="meta-row">
                  <span>默认模型</span>
                  <span class="meta-val mono">${esc(p.defaultModel || '未设置')}</span>
                </div>
                <div class="meta-row">
                  <span>已录入/缓存模型</span>
                  <span class="meta-val">${p.allModels.length} 个</span>
                </div>
              </div>

              ${p.lastStatus === 'error' && p.lastError ? `<div class="card-error">${esc(p.lastError)}</div>` : ''}

              <div class="card-actions">
                <button class="btn btn-sm btn-primary" data-action="test-provider" data-id="${esc(p.id)}" ${isBusy ? 'disabled' : ''}>
                  ${isBusy ? '测试中…' : '测试 & 拉取模型'}
                </button>
                ${
                  !isDef && p.enabled
                    ? `<button class="btn btn-sm" data-action="set-default" data-id="${esc(p.id)}">设为默认</button>`
                    : ''
                }
                <button class="btn btn-sm" data-action="edit-provider" data-id="${esc(p.id)}">编辑</button>
                ${
                  isConfirmDel
                    ? `
                      <button class="btn btn-sm btn-danger" data-action="confirm-delete-provider" data-id="${esc(p.id)}">确认删除</button>
                      <button class="btn btn-sm" data-action="cancel-delete-provider">取消</button>
                    `
                    : `<button class="btn btn-sm btn-danger" data-action="ask-delete-provider" data-id="${esc(p.id)}">删除</button>`
                }
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderModelsTab(): string {
  const providerMap = new Map(state.providers.map((p) => [p.id, p]));
  const q = modelSearchQuery.trim().toLowerCase();

  const rows: Array<{ provider: UiProvider; modelId: string; isManual: boolean }> = [];
  for (const p of state.providers) {
    if (modelFilterProvider !== 'all' && p.id !== modelFilterProvider) continue;
    const manualSet = new Set(p.manualModels);
    for (const m of p.allModels) {
      if (q && !m.toLowerCase().includes(q) && !p.name.toLowerCase().includes(q)) continue;
      rows.push({ provider: p, modelId: m, isManual: manualSet.has(m) });
    }
  }

  return `
    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">快捷模型别名 (${state.aliases.length})</h4>
        <span class="hint">在对话中可直接说「用中转站的 &lt;别名&gt; 帮我分析…」</span>
      </div>
      ${
        state.aliases.length === 0
          ? `<div class="hint">尚未绑定别名。可在下方模型目录点击「设为别名」一键绑定。</div>`
          : `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>别名</th>
                    <th>中转站</th>
                    <th>实际模型 ID</th>
                    <th>说明</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.aliases
                    .map((a) => {
                      const pName = providerMap.get(a.providerId)?.name ?? a.providerId;
                      const isConfirm = confirmDeleteAlias === a.alias;
                      return `
                        <tr>
                          <td><span class="badge badge-info mono">${esc(a.alias)}</span></td>
                          <td>${esc(pName)}</td>
                          <td class="mono">${esc(a.modelId)}</td>
                          <td>${esc(a.description || '-')}</td>
                          <td>
                            <button class="btn btn-sm" data-action="pg-from-alias" data-alias="${esc(a.alias)}">去测试</button>
                            ${
                              isConfirm
                                ? `
                                  <button class="btn btn-sm btn-danger" data-action="confirm-delete-alias" data-alias="${esc(a.alias)}">确认</button>
                                  <button class="btn btn-sm" data-action="cancel-delete-alias">取消</button>
                                `
                                : `<button class="btn btn-sm btn-danger" data-action="ask-delete-alias" data-alias="${esc(a.alias)}">删除</button>`
                            }
                          </td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          `
      }
    </div>

    ${
      aliasDraft
        ? `
          <div class="panel" style="border-color: var(--ring-primary)">
            <div class="panel-head">
              <h4 class="panel-title">绑定模型别名：${esc(aliasDraft.providerId)} / ${esc(aliasDraft.modelId)}</h4>
              <button class="btn btn-sm" data-action="cancel-alias-draft">关闭</button>
            </div>
            <div class="form-grid">
              <div class="field">
                <label>短别名（如 sonnet、gpt、r1）</label>
                <input id="alias-name-input" class="input mono" value="${esc(aliasDraft.alias)}" placeholder="例如 sonnet" />
              </div>
              <div class="field">
                <label>用途备注（可选）</label>
                <input id="alias-desc-input" class="input" value="${esc(aliasDraft.description)}" placeholder="例如 代码架构评审主力" />
              </div>
            </div>
            <div style="margin-top: 10px; display: flex; gap: 8px;">
              <button class="btn btn-primary btn-sm" data-action="save-alias-draft">保存别名</button>
            </div>
          </div>
        `
        : ''
    }

    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">模型目录 (${rows.length})</h4>
        <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center;">
          <select id="model-filter-provider" class="select" style="width: auto; min-width: 150px;">
            <option value="all" ${modelFilterProvider === 'all' ? 'selected' : ''}>全部中转站</option>
            ${state.providers
              .map(
                (p) =>
                  `<option value="${esc(p.id)}" ${modelFilterProvider === p.id ? 'selected' : ''}>${esc(p.name)} (${p.allModels.length})</option>`,
              )
              .join('')}
          </select>
          <input id="model-search-input" class="input" style="width: 200px;" placeholder="搜索模型 ID…" value="${esc(modelSearchQuery)}" />
        </div>
      </div>

      ${
        state.providers.length > 0
          ? `
            <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; align-items: center;">
              <select id="manual-model-provider" class="select" style="width: auto; min-width: 140px;">
                ${state.providers
                  .map(
                    (p) =>
                      `<option value="${esc(p.id)}" ${manualModelProviderId === p.id ? 'selected' : ''}>${esc(p.name)}</option>`,
                  )
                  .join('')}
              </select>
              <input id="manual-model-input" class="input" style="flex: 1; min-width: 200px;" placeholder="手动补充模型 ID（多个用逗号分隔，适合未开放 /models 的中转站）" value="${esc(manualModelInput)}" />
              <button class="btn btn-sm" data-action="add-manual-models">添加模型</button>
            </div>
          `
          : ''
      }

      ${
        rows.length === 0
          ? `<div class="hint">暂无匹配模型。请先在中转站卡片点击「测试 & 拉取模型」，或在上方手动补充模型 ID。</div>`
          : `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>中转站</th>
                    <th>模型 ID</th>
                    <th>来源</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${rows
                    .slice(0, 150)
                    .map(
                      (r) => `
                        <tr>
                          <td>${esc(r.provider.name)}</td>
                          <td class="mono">${esc(r.modelId)}</td>
                          <td><span class="badge">${r.isManual ? '手动' : '远端拉取'}</span></td>
                          <td>
                            <button class="btn btn-sm" data-action="start-alias" data-provider="${esc(r.provider.id)}" data-model="${esc(r.modelId)}">设为别名</button>
                            <button class="btn btn-sm" data-action="pg-from-model" data-provider="${esc(r.provider.id)}" data-model="${esc(r.modelId)}">去测试</button>
                          </td>
                        </tr>
                      `,
                    )
                    .join('')}
                </tbody>
              </table>
              ${rows.length > 150 ? `<div class="hint" style="margin-top: 8px;">仅显示前 150 条匹配结果，请使用搜索框缩小范围。</div>` : ''}
            </div>
          `
      }
    </div>
  `;
}

function renderPlaygroundTab(): string {
  if (state.providers.length === 0) {
    return `
      <div class="empty-box">
        <h3>请先添加中转站</h3>
        <p>配置至少一个 API 中转站后，即可在此在线测试任意模型连通性与输出质量。</p>
        <button class="btn btn-primary" data-action="open-add">+ 添加中转站</button>
      </div>
    `;
  }

  const selectedProvider = state.providers.find((p) => p.id === pgProviderId) ?? state.providers[0];
  const modelsForSelected = selectedProvider?.allModels ?? [];

  return `
    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">在线调试与验证台</h4>
        <div class="radio-row">
          <label class="radio-opt">
            <input type="radio" name="pg-mode" value="provider" ${pgTargetMode === 'provider' ? 'checked' : ''} />
            按中转站 + 模型
          </label>
          <label class="radio-opt">
            <input type="radio" name="pg-mode" value="alias" ${pgTargetMode === 'alias' ? 'checked' : ''} ${state.aliases.length === 0 ? 'disabled' : ''} />
            按快捷别名 (${state.aliases.length})
          </label>
        </div>
      </div>

      <div class="form-grid">
        ${
          pgTargetMode === 'alias' && state.aliases.length > 0
            ? `
              <div class="field form-full">
                <label>选择快捷别名</label>
                <select id="pg-alias-select" class="select">
                  ${state.aliases
                    .map(
                      (a) =>
                        `<option value="${esc(a.alias)}" ${pgAlias === a.alias ? 'selected' : ''}>${esc(a.alias)} → ${esc(a.providerId)} / ${esc(a.modelId)}</option>`,
                    )
                    .join('')}
                </select>
              </div>
            `
            : `
              <div class="field">
                <label>中转站</label>
                <select id="pg-provider-select" class="select">
                  ${state.providers
                    .map(
                      (p) =>
                        `<option value="${esc(p.id)}" ${selectedProvider?.id === p.id ? 'selected' : ''}>${esc(p.name)} (${esc(p.protocol)})</option>`,
                    )
                    .join('')}
                </select>
              </div>
              <div class="field">
                <label>模型 ID（可下拉选或直接输入）</label>
                <input id="pg-model-input" class="input mono" list="pg-model-datalist" value="${esc(pgModelId)}" placeholder="输入或选择模型 ID" />
                <datalist id="pg-model-datalist">
                  ${modelsForSelected.map((m) => `<option value="${esc(m)}"></option>`).join('')}
                </datalist>
              </div>
            `
        }

        <div class="field">
          <label>Temperature（可选）</label>
          <input id="pg-temp-input" class="input" type="number" step="0.1" min="0" max="2" value="${esc(pgTemperature)}" placeholder="例如 0.7" />
        </div>
        <div class="field">
          <label>Max Tokens（可选）</label>
          <input id="pg-maxtok-input" class="input" type="number" min="1" value="${esc(pgMaxTokens)}" placeholder="例如 1024" />
        </div>
        <div class="field form-full">
          <label>System Prompt（可选）</label>
          <input id="pg-system-input" class="input" value="${esc(pgSystemPrompt)}" placeholder="可选系统角色设定…" />
        </div>
        <div class="field form-full">
          <label>Prompt</label>
          <textarea id="pg-prompt-input" class="textarea" placeholder="输入测试提示词…">${esc(pgPrompt)}</textarea>
        </div>
      </div>

      <div style="margin-top: 12px; display: flex; gap: 8px; align-items: center;">
        <button class="btn btn-primary" data-action="run-playground" ${pgLoading ? 'disabled' : ''}>
          ${pgLoading ? '请求中…' : '发送测试请求'}
        </button>
      </div>
    </div>

    ${
      pgResult
        ? `
          <div class="panel">
            <div class="panel-head">
              <h4 class="panel-title">
                ${pgResult.ok ? '响应结果' : '请求失败'}
                ${pgResult.providerName ? `<span class="badge">${esc(pgResult.providerName)} · ${esc(pgResult.modelId)}</span>` : ''}
                ${pgResult.latencyMs !== undefined ? `<span class="badge badge-info">${pgResult.latencyMs}ms</span>` : ''}
                ${pgResult.usage?.totalTokens ? `<span class="badge">${pgResult.usage.totalTokens} tokens</span>` : ''}
              </h4>
              ${
                pgResult.ok && hostCanSendMessage
                  ? `<button class="btn btn-sm" data-action="send-pg-to-chat">发送到当前对话</button>`
                  : ''
              }
            </div>
            ${
              pgResult.ok
                ? `<div class="output-box">${esc(pgResult.text ?? '')}</div>`
                : `<div class="card-error">${esc(pgResult.error ?? '未知错误')}</div>`
            }
          </div>
        `
        : ''
    }
  `;
}

function renderLogsTab(): string {
  const total = state.logs.length;
  const okCount = state.logs.filter((l) => l.status === 'ok').length;
  const okRate = total > 0 ? Math.round((okCount / total) * 100) : 0;
  const avgLatency =
    total > 0 ? Math.round(state.logs.reduce((acc, l) => acc + l.latencyMs, 0) / total) : 0;
  const sumTokens = state.logs.reduce((acc, l) => acc + (l.totalTokens ?? 0), 0);

  return `
    <div class="metrics-row">
      <div class="metric-card">
        <div class="metric-label">最近调用次数</div>
        <div class="metric-value">${total}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">成功率</div>
        <div class="metric-value">${total > 0 ? `${okRate}%` : '-'}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">平均延迟</div>
        <div class="metric-value">${total > 0 ? `${avgLatency}ms` : '-'}</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">累计 Tokens</div>
        <div class="metric-value">${sumTokens.toLocaleString()}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">调用流水（保留最近 100 条）</h4>
        ${
          total > 0
            ? `<button class="btn btn-sm btn-danger" data-action="clear-logs">清空日志</button>`
            : ''
        }
      </div>
      ${
        total === 0
          ? `<div class="hint">暂无调用记录。</div>`
          : `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>时间</th>
                    <th>来源</th>
                    <th>中转站 / 模型</th>
                    <th>状态</th>
                    <th>延迟</th>
                    <th>Tokens</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.logs
                    .map(
                      (l) => `
                        <tr>
                          <td class="mono">${esc(formatTime(l.timestamp))}</td>
                          <td><span class="badge">${esc(l.source)}</span></td>
                          <td>
                            <div>${esc(l.providerName)}</div>
                            <div class="hint mono">${esc(l.modelId)}</div>
                          </td>
                          <td>
                            <span class="badge ${l.status === 'ok' ? 'badge-success' : 'badge-danger'}">
                              ${l.status === 'ok' ? '成功' : '失败'}
                            </span>
                          </td>
                          <td class="mono">${l.latencyMs}ms</td>
                          <td class="mono">${l.totalTokens ?? '-'}</td>
                          <td style="max-width: 240px; word-break: break-word;">
                            ${l.error ? `<span style="color: var(--text-danger)">${esc(l.error)}</span>` : '-'}
                          </td>
                        </tr>
                      `,
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          `
      }
    </div>
  `;
}

function renderEditorModal(): string {
  if (!editorOpen) return '';
  const editing = editingProviderId
    ? state.providers.find((p) => p.id === editingProviderId)
    : undefined;
  const headersJson = editing?.extraHeaders ? JSON.stringify(editing.extraHeaders, null, 2) : '';

  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <h3>${editing ? `编辑中转站：${esc(editing.name)}` : '新增 API 中转站'}</h3>
          <button class="btn btn-sm" data-action="close-editor">关闭</button>
        </div>

        <form id="provider-form">
          <div class="form-grid">
            <div class="field">
              <label>中转站名称 *</label>
              <input id="f-name" class="input" required value="${esc(editing?.name ?? '')}" placeholder="例如：主力中转站 / OpenRouter" />
            </div>

            <div class="field">
              <label>唯一 ID（英文/数字，留空自动生成）</label>
              <input id="f-id" class="input mono" value="${esc(editing?.id ?? '')}" ${editing ? 'readonly' : ''} placeholder="例如：relay-a" />
            </div>

            <div class="field">
              <label>协议类型 *</label>
              <select id="f-protocol" class="select">
                ${(Object.keys(PROTOCOL_LABELS) as ProtocolType[])
                  .map(
                    (proto) =>
                      `<option value="${proto}" ${formProtocol === proto ? 'selected' : ''}>${esc(PROTOCOL_LABELS[proto])}</option>`,
                  )
                  .join('')}
              </select>
            </div>

            <div class="field">
              <label>默认模型 ID（可选）</label>
              <input id="f-default-model" class="input mono" value="${esc(editing?.defaultModel ?? '')}" placeholder="例如：gpt-5.4 或 claude-sonnet-4-6" />
            </div>

            <div class="field form-full">
              <label>Base URL *</label>
              <input id="f-baseurl" class="input mono" required value="${esc(editing?.baseUrl ?? '')}" placeholder="${esc(BASE_URL_HINTS[formProtocol])}" />
              <span class="hint">多数 OpenAI / Anthropic 中转站需要以 <span class="mono">/v1</span> 结尾；Gemini 原生填域名根路径即可。</span>
            </div>

            <div class="field form-full">
              <label>密钥存放方式</label>
              <div class="radio-row">
                <label class="radio-opt">
                  <input type="radio" name="f-auth-mode" value="inline" ${formAuthMode === 'inline' ? 'checked' : ''} />
                  直接输入保存（本地 0600 权限存储，模型不可见）
                </label>
                <label class="radio-opt">
                  <input type="radio" name="f-auth-mode" value="env" ${formAuthMode === 'env' ? 'checked' : ''} />
                  环境变量名引用（磁盘零明文）
                </label>
              </div>
            </div>

            ${
              formAuthMode === 'inline'
                ? `
                  <div class="field form-full">
                    <label>API Key ${editing ? '（留空则保留原密钥）' : '*'}</label>
                    <input id="f-apikey" class="input mono" type="password" autocomplete="off" placeholder="${editing ? `当前：${esc(editing.maskedKey)}，留空保持不变` : 'sk-...'}" />
                  </div>
                `
                : `
                  <div class="field form-full">
                    <label>环境变量名 *</label>
                    <input id="f-envkey" class="input mono" value="${esc(editing?.envKey ?? '')}" placeholder="例如：MY_RELAY_API_KEY" />
                  </div>
                `
            }

            <div class="field form-full">
              <label>手动预设模型列表（可选，逗号或换行分隔）</label>
              <textarea id="f-manual-models" class="textarea mono" style="min-height: 58px;" placeholder="如中转站不支持 /models 接口，可手动填写，例如：claude-sonnet-4-6, gpt-5.4">${esc((editing?.manualModels ?? []).join(', '))}</textarea>
            </div>

            <div class="field form-full">
              <label>自定义额外请求头 JSON（可选）</label>
              <textarea id="f-headers" class="textarea mono" style="min-height: 54px;" placeholder='例如：{"X-Custom-Header": "value"}'>${esc(headersJson)}</textarea>
            </div>

            <div class="field form-full" style="flex-direction: row; gap: 18px; align-items: center;">
              <label class="switch">
                <input id="f-enabled" type="checkbox" ${editing ? (editing.enabled ? 'checked' : '') : 'checked'} />
                <span>启用此中转站</span>
              </label>
              <label class="switch">
                <input id="f-default" type="checkbox" ${editing?.id === state.defaultProviderId ? 'checked' : ''} />
                <span>设为默认中转站</span>
              </label>
            </div>
          </div>

          <div class="modal-foot">
            <button type="button" class="btn" data-action="close-editor">取消</button>
            <button type="submit" class="btn btn-primary">保存配置</button>
          </div>
        </form>
      </div>
    </div>
  `;
}

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const enabledCount = state.providers.filter((p) => p.enabled).length;
  const defProvider = state.providers.find((p) => p.id === state.defaultProviderId);

  let bodyHtml = '';
  if (activeTab === 'providers') bodyHtml = renderProvidersTab();
  else if (activeTab === 'models') bodyHtml = renderModelsTab();
  else if (activeTab === 'playground') bodyHtml = renderPlaygroundTab();
  else bodyHtml = renderLogsTab();

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <div class="brand-icon">R</div>
        <div>
          <h1 class="brand-title">API中转站</h1>
          <div class="brand-sub">多中转站管理与全模型自由路由面板</div>
        </div>
      </div>

      <div class="topbar-actions">
        <span class="stat-pill">已启用 <strong>${enabledCount}/${state.providers.length}</strong></span>
        <span class="stat-pill">别名 <strong>${state.aliases.length}</strong></span>
        ${defProvider ? `<span class="stat-pill">默认 <strong>${esc(defProvider.name)}</strong></span>` : ''}
        <button class="btn" data-action="refresh">刷新</button>
        <button class="btn btn-primary" data-action="open-add">+ 添加中转站</button>
      </div>
    </header>

    <nav class="tabs" role="tablist">
      <button class="tab-btn ${activeTab === 'providers' ? 'active' : ''}" data-tab="providers">中转站管理 (${state.providers.length})</button>
      <button class="tab-btn ${activeTab === 'models' ? 'active' : ''}" data-tab="models">模型与别名 (${state.aliases.length})</button>
      <button class="tab-btn ${activeTab === 'playground' ? 'active' : ''}" data-tab="playground">在线测试台</button>
      <button class="tab-btn ${activeTab === 'logs' ? 'active' : ''}" data-tab="logs">调用日志 (${state.logs.length})</button>
    </nav>

    <main>${bodyHtml}</main>
    ${renderEditorModal()}
  `;

  bindEvents();
  renderToasts();
}

function bindEvents(): void {
  const root = document.getElementById('app');
  if (!root) return;

  root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = btn.dataset.tab as TabId;
      render();
    };
  });

  root.querySelectorAll<HTMLElement>('[data-action]').forEach((el) => {
    const action = el.dataset.action;

    if (el.tagName === 'INPUT' && action === 'toggle-enabled') {
      const input = el as HTMLInputElement;
      input.onchange = async () => {
        const id = input.dataset.id!;
        const target = state.providers.find((p) => p.id === id);
        if (!target) return;
        try {
          const next = await callAppTool<UiState>('app_save_provider', {
            id: target.id,
            name: target.name,
            protocol: target.protocol,
            baseUrl: target.baseUrl,
            authMode: target.authMode,
            envKey: target.envKey,
            defaultModel: target.defaultModel,
            extraHeaders: target.extraHeaders,
            manualModels: target.manualModels,
            enabled: input.checked,
          });
          applyStructuredState(next);
          showToast(`${target.name} 已${input.checked ? '启用' : '禁用'}`);
          render();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), 'err');
          render();
        }
      };
      return;
    }

    el.onclick = async () => {
      try {
        if (action === 'refresh') {
          await refreshState();
          showToast('状态已刷新');
        } else if (action === 'open-add') {
          openEditor(null);
        } else if (action === 'edit-provider') {
          openEditor(el.dataset.id!);
        } else if (action === 'close-editor') {
          closeEditor();
        } else if (action === 'set-default') {
          const next = await callAppTool<UiState>('app_set_default', { id: el.dataset.id! });
          applyStructuredState(next);
          showToast('已更新默认中转站');
          render();
        } else if (action === 'ask-delete-provider') {
          confirmDeleteProviderId = el.dataset.id!;
          render();
        } else if (action === 'cancel-delete-provider') {
          confirmDeleteProviderId = null;
          render();
        } else if (action === 'confirm-delete-provider') {
          const next = await callAppTool<UiState>('app_delete_provider', { id: el.dataset.id! });
          confirmDeleteProviderId = null;
          applyStructuredState(next);
          showToast('已删除中转站');
          render();
        } else if (action === 'test-provider') {
          const id = el.dataset.id!;
          busyProviderIds.add(id);
          render();
          try {
            const res = await callAppTool<{
              ok: boolean;
              latencyMs: number;
              modelsCount: number;
              error?: string;
              note?: string;
              state: UiState;
            }>('app_test_provider', { id });
            applyStructuredState(res.state);
            if (res.ok) {
              showToast(res.note || `连接正常 (${res.latencyMs}ms)，共 ${res.modelsCount} 个模型`);
            } else {
              showToast(res.error || '连通性测试失败', 'err');
            }
          } finally {
            busyProviderIds.delete(id);
            render();
          }
        } else if (action === 'start-alias') {
          const providerId = el.dataset.provider!;
          const modelId = el.dataset.model!;
          const suggested = modelId.split('/').pop()?.split(':')[0] ?? modelId;
          aliasDraft = { providerId, modelId, alias: suggested, description: '' };
          render();
        } else if (action === 'cancel-alias-draft') {
          aliasDraft = null;
          render();
        } else if (action === 'save-alias-draft' && aliasDraft) {
          const aliasInput = (document.getElementById('alias-name-input') as HTMLInputElement)?.value ?? '';
          const descInput = (document.getElementById('alias-desc-input') as HTMLInputElement)?.value ?? '';
          const next = await callAppTool<UiState>('app_save_alias', {
            alias: aliasInput,
            providerId: aliasDraft.providerId,
            modelId: aliasDraft.modelId,
            description: descInput,
          });
          aliasDraft = null;
          applyStructuredState(next);
          showToast('别名已保存');
          render();
        } else if (action === 'ask-delete-alias') {
          confirmDeleteAlias = el.dataset.alias!;
          render();
        } else if (action === 'cancel-delete-alias') {
          confirmDeleteAlias = null;
          render();
        } else if (action === 'confirm-delete-alias') {
          const next = await callAppTool<UiState>('app_delete_alias', { alias: el.dataset.alias! });
          confirmDeleteAlias = null;
          applyStructuredState(next);
          showToast('已删除别名');
          render();
        } else if (action === 'add-manual-models') {
          const providerId = (document.getElementById('manual-model-provider') as HTMLSelectElement)?.value;
          const rawText = (document.getElementById('manual-model-input') as HTMLInputElement)?.value ?? '';
          const models = rawText
            .split(/[\n,，]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (!providerId || models.length === 0) {
            showToast('请输入至少一个模型 ID', 'err');
            return;
          }
          const next = await callAppTool<UiState>('app_add_manual_models', { providerId, models });
          manualModelInput = '';
          applyStructuredState(next);
          showToast(`已补充 ${models.length} 个模型`);
          render();
        } else if (action === 'pg-from-model') {
          pgTargetMode = 'provider';
          pgProviderId = el.dataset.provider!;
          pgModelId = el.dataset.model!;
          activeTab = 'playground';
          render();
        } else if (action === 'pg-from-alias') {
          pgTargetMode = 'alias';
          pgAlias = el.dataset.alias!;
          activeTab = 'playground';
          render();
        } else if (action === 'run-playground') {
          await handleRunPlayground();
        } else if (action === 'send-pg-to-chat' && pgResult?.ok && pgResult.text) {
          await app.sendMessage({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `以下是来自中转站 ${pgResult.providerName} (${pgResult.modelId}) 的响应：\n\n${pgResult.text}`,
              },
            ],
          });
          showToast('已发送到当前对话');
        } else if (action === 'clear-logs') {
          const next = await callAppTool<UiState>('app_clear_logs');
          applyStructuredState(next);
          showToast('日志已清空');
          render();
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    };
  });

  // Models tab filters
  const filterSelect = document.getElementById('model-filter-provider') as HTMLSelectElement | null;
  if (filterSelect) {
    filterSelect.onchange = () => {
      modelFilterProvider = filterSelect.value;
      render();
    };
  }
  const searchInput = document.getElementById('model-search-input') as HTMLInputElement | null;
  if (searchInput) {
    searchInput.oninput = () => {
      modelSearchQuery = searchInput.value;
      const pos = searchInput.selectionStart ?? modelSearchQuery.length;
      render();
      const nextInput = document.getElementById('model-search-input') as HTMLInputElement | null;
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(pos, pos);
      }
    };
  }
  const manualProviderSelect = document.getElementById('manual-model-provider') as HTMLSelectElement | null;
  if (manualProviderSelect) {
    manualProviderSelect.onchange = () => {
      manualModelProviderId = manualProviderSelect.value;
    };
  }
  const manualInput = document.getElementById('manual-model-input') as HTMLInputElement | null;
  if (manualInput) {
    manualInput.oninput = () => {
      manualModelInput = manualInput.value;
    };
  }

  // Playground bindings
  root.querySelectorAll<HTMLInputElement>('input[name="pg-mode"]').forEach((radio) => {
    radio.onchange = () => {
      pgTargetMode = radio.value as 'provider' | 'alias';
      render();
    };
  });
  const pgProvSelect = document.getElementById('pg-provider-select') as HTMLSelectElement | null;
  if (pgProvSelect) {
    pgProvSelect.onchange = () => {
      pgProviderId = pgProvSelect.value;
      const p = state.providers.find((item) => item.id === pgProviderId);
      pgModelId = p?.defaultModel ?? p?.allModels[0] ?? '';
      render();
    };
  }
  const pgAliasSelect = document.getElementById('pg-alias-select') as HTMLSelectElement | null;
  if (pgAliasSelect) {
    pgAliasSelect.onchange = () => {
      pgAlias = pgAliasSelect.value;
    };
  }
  const pgModelInput = document.getElementById('pg-model-input') as HTMLInputElement | null;
  if (pgModelInput) {
    pgModelInput.oninput = () => {
      pgModelId = pgModelInput.value;
    };
  }
  const pgTempInput = document.getElementById('pg-temp-input') as HTMLInputElement | null;
  if (pgTempInput) pgTempInput.oninput = () => (pgTemperature = pgTempInput.value);
  const pgMaxTokInput = document.getElementById('pg-maxtok-input') as HTMLInputElement | null;
  if (pgMaxTokInput) pgMaxTokInput.oninput = () => (pgMaxTokens = pgMaxTokInput.value);
  const pgSysInput = document.getElementById('pg-system-input') as HTMLInputElement | null;
  if (pgSysInput) pgSysInput.oninput = () => (pgSystemPrompt = pgSysInput.value);
  const pgPromptInput = document.getElementById('pg-prompt-input') as HTMLTextAreaElement | null;
  if (pgPromptInput) pgPromptInput.oninput = () => (pgPrompt = pgPromptInput.value);

  // Modal bindings
  const form = document.getElementById('provider-form') as HTMLFormElement | null;
  if (form) {
    const protoSelect = document.getElementById('f-protocol') as HTMLSelectElement | null;
    if (protoSelect) {
      protoSelect.onchange = () => {
        formProtocol = protoSelect.value as ProtocolType;
        const baseInput = document.getElementById('f-baseurl') as HTMLInputElement | null;
        if (baseInput) baseInput.placeholder = BASE_URL_HINTS[formProtocol];
      };
    }

    form.querySelectorAll<HTMLInputElement>('input[name="f-auth-mode"]').forEach((r) => {
      r.onchange = () => {
        formAuthMode = r.value as AuthMode;
        const nameVal = (document.getElementById('f-name') as HTMLInputElement)?.value ?? '';
        const baseVal = (document.getElementById('f-baseurl') as HTMLInputElement)?.value ?? '';
        const defModelVal = (document.getElementById('f-default-model') as HTMLInputElement)?.value ?? '';
        render();
        const nextName = document.getElementById('f-name') as HTMLInputElement | null;
        const nextBase = document.getElementById('f-baseurl') as HTMLInputElement | null;
        const nextDef = document.getElementById('f-default-model') as HTMLInputElement | null;
        if (nextName && !nextName.value) nextName.value = nameVal;
        if (nextBase && !nextBase.value) nextBase.value = baseVal;
        if (nextDef && !nextDef.value) nextDef.value = defModelVal;
      };
    });

    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const name = (document.getElementById('f-name') as HTMLInputElement).value.trim();
        const id = (document.getElementById('f-id') as HTMLInputElement).value.trim() || undefined;
        const protocol = (document.getElementById('f-protocol') as HTMLSelectElement).value as ProtocolType;
        const baseUrl = (document.getElementById('f-baseurl') as HTMLInputElement).value.trim();
        const defaultModel =
          (document.getElementById('f-default-model') as HTMLInputElement).value.trim() || undefined;
        const apiKey = (document.getElementById('f-apikey') as HTMLInputElement | null)?.value.trim();
        const envKey = (document.getElementById('f-envkey') as HTMLInputElement | null)?.value.trim();
        const manualText = (document.getElementById('f-manual-models') as HTMLTextAreaElement).value;
        const manualModels = manualText
          .split(/[\n,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const headersText = (document.getElementById('f-headers') as HTMLTextAreaElement).value.trim();
        let extraHeaders: Record<string, string> | undefined;
        if (headersText) {
          const parsed = JSON.parse(headersText);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('自定义请求头必须是 JSON 对象');
          }
          extraHeaders = Object.fromEntries(
            Object.entries(parsed).map(([k, v]) => [k, String(v)]),
          );
        }
        const enabled = (document.getElementById('f-enabled') as HTMLInputElement).checked;
        const setAsDefault = (document.getElementById('f-default') as HTMLInputElement).checked;

        const next = await callAppTool<UiState>('app_save_provider', {
          id,
          name,
          protocol,
          baseUrl,
          authMode: formAuthMode,
          apiKey: apiKey || undefined,
          envKey: envKey || undefined,
          defaultModel,
          manualModels,
          extraHeaders,
          enabled,
          setAsDefault,
        });
        applyStructuredState(next);
        closeEditor();
        showToast('中转站配置已保存');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    };
  }
}

async function handleRunPlayground(): Promise<void> {
  let targetProviderId = pgProviderId;
  let targetModelId = pgModelId.trim();

  if (pgTargetMode === 'alias') {
    const aliasObj = state.aliases.find((a) => a.alias === pgAlias);
    if (!aliasObj) {
      showToast('请先选择有效的模型别名', 'err');
      return;
    }
    targetProviderId = aliasObj.providerId;
    targetModelId = aliasObj.modelId;
  }

  if (!targetProviderId || !targetModelId) {
    showToast('请指定中转站和模型 ID', 'err');
    return;
  }
  if (!pgPrompt.trim()) {
    showToast('请输入测试 Prompt', 'err');
    return;
  }

  pgLoading = true;
  pgResult = null;
  render();

  try {
    const args: Record<string, unknown> = {
      providerId: targetProviderId,
      modelId: targetModelId,
      prompt: pgPrompt.trim(),
    };
    if (pgSystemPrompt.trim()) args.systemPrompt = pgSystemPrompt.trim();
    if (pgTemperature.trim()) args.temperature = Number(pgTemperature);
    if (pgMaxTokens.trim()) args.maxTokens = Number(pgMaxTokens);

    const res = await callAppTool<{
      text: string;
      latencyMs: number;
      usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
      providerName: string;
      modelId: string;
      state: UiState;
    }>('app_playground_chat', args);

    applyStructuredState(res.state);
    pgResult = {
      ok: true,
      text: res.text,
      latencyMs: res.latencyMs,
      usage: res.usage,
      providerName: res.providerName,
      modelId: res.modelId,
    };
  } catch (err) {
    pgResult = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    pgLoading = false;
    render();
  }
}

async function bootstrap(): Promise<void> {
  let hydrated = false;

  app.ontoolinput = () => {
    // Keep current view smooth
  };

  app.ontoolresult = (result) => {
    if (result?.structuredContent) {
      hydrated = true;
      applyStructuredState(result.structuredContent);
      render();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  hostCanSendMessage = Boolean(caps?.message);

  if (!hydrated) {
    try {
      await refreshState();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'err');
      render();
    }
  }
}

bootstrap().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    root.innerHTML = `<div class="empty-box"><h3>界面初始化失败</h3><p>${esc(err instanceof Error ? err.message : String(err))}</p></div>`;
  }
});
