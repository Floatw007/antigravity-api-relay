import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  extractOriginSafe,
  summarizeSharedQuotas,
  type SharedWalletPeerInfo,
} from '../shared/quota-summary.js';

type ProtocolType = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';
type AuthMode = 'inline' | 'env';
type BillingMode =
  | 'auto'
  | 'openai-billing'
  | 'new-api'
  | 'openrouter'
  | 'deepseek'
  | 'sub2api'
  | 'manual';
type TabId = 'providers' | 'models' | 'playground' | 'logs';

interface QuotaSnapshot {
  source: Exclude<BillingMode, 'auto'>;
  fetchedAt: string;
  unlimited: boolean;
  currency: 'USD' | 'CNY';
  quotaScope?: 'account' | 'key';
  keyUsedUsd?: number;
  keyTodayUsedUsd?: number;
  keyTotalTokens?: number;
  totalUsd?: number;
  usedUsd?: number;
  remainingUsd?: number;
  totalCny?: number;
  usedCny?: number;
  remainingCny?: number;
  expiresAt?: string;
  tokenName?: string;
  note?: string;
  error?: string;
}

interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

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
  groupTag?: string;
  accountGroup?: string;
  extraHeaders?: Record<string, string>;
  enabled: boolean;
  cachedModels: string[];
  manualModels: string[];
  allModels: string[];
  billingMode: BillingMode;
  billingMultiplier: number;
  usdToCnyRate: number;
  quotaPerUsd: number;
  manualQuotaUsd?: number;
  modelPricing?: Record<string, ModelPrice>;
  modelRoutes?: Record<string, { protocol: ProtocolType; baseUrl?: string }>;
  lastQuota?: QuotaSnapshot;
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

type CallLogSource = 'agent' | 'cli' | 'playground' | 'test';
const LOG_SOURCE_LABELS: Record<CallLogSource, string> = {
  agent: '主对话',
  cli: '终端 CLI',
  playground: '测试台',
  test: '测速',
};

interface CallLogEntry {
  id: string;
  timestamp: string;
  source: CallLogSource;
  providerId: string;
  providerName: string;
  modelId: string;
  protocol: ProtocolType;
  latencyMs: number;
  status: 'ok' | 'error';
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  officialUsd?: number;
  billedUsd?: number;
  billedCny?: number;
  priced?: boolean;
  error?: string;
}

interface UsageBucket {
  requests: number;
  successRequests: number;
  errorRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  officialUsd: number;
  billedUsd: number;
  billedCny: number;
}

interface ModelUsageBucket extends UsageBucket {
  providerId: string;
  providerName: string;
  modelId: string;
  unitPrice?: ModelPrice & { source: 'custom' | 'builtin' };
}

interface UsageStatsSnapshot {
  total: UsageBucket;
  today: UsageBucket;
  todayDate: string;
  byDay: Record<string, UsageBucket>;
  byProvider: Record<string, UsageBucket>;
  byModel: ModelUsageBucket[];
}

interface UpdateStatusSnapshot {
  currentVersion: string;
  repo: string;
  autoCheck: boolean;
  autoUpdate: boolean;
  hasSavedToken: boolean;
  tokenSource: 'env' | 'saved' | 'gh_cli' | 'none';
  maskedToken: string;
  checking: boolean;
  updating: boolean;
  lastCheckAt?: string;
  updateAvailable: boolean;
  latestVersion?: string;
  releaseUrl?: string;
  releaseNotes?: string;
  publishedAt?: string;
  authRequired?: boolean;
  justUpdatedTo?: string;
  error?: string;
}

interface UiState {
  activeTab?: TabId;
  defaultProviderId?: string;
  providers: UiProvider[];
  aliases: ModelAlias[];
  logs: CallLogEntry[];
  usage: UsageStatsSnapshot;
  updateStatus?: UpdateStatusSnapshot;
}

const PROTOCOL_LABELS: Record<ProtocolType, string> = {
  'openai-chat': 'OpenAI Chat (/chat/completions)',
  'openai-responses': 'OpenAI Responses (/responses)',
  anthropic: 'Anthropic (/messages)',
  gemini: 'Gemini Native (/v1beta)',
};

const BILLING_MODE_LABELS: Record<BillingMode, string> = {
  auto: '自动探测（推荐）',
  'openai-billing': 'OpenAI Billing (/dashboard/billing)',
  'new-api': 'New-API (/api/usage/token)',
  openrouter: 'OpenRouter (/credits)',
  deepseek: 'DeepSeek (/user/balance)',
  sub2api: 'Sub2API (/v1/usage)',
  manual: '手动初始额度推算',
};

const BASE_URL_HINTS: Record<ProtocolType, string> = {
  'openai-chat': 'https://your-relay.example.com/v1',
  'openai-responses': 'https://your-relay.example.com/v1',
  anthropic: 'https://your-relay.example.com/v1',
  gemini: 'https://your-relay.example.com',
};

function emptyBucket(): UsageBucket {
  return {
    requests: 0,
    successRequests: 0,
    errorRequests: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    officialUsd: 0,
    billedUsd: 0,
    billedCny: 0,
  };
}

const app = new App({ name: 'API中转站', version: '1.4.1' }, {});

let state: UiState = {
  providers: [],
  aliases: [],
  logs: [],
  usage: {
    total: emptyBucket(),
    today: emptyBucket(),
    todayDate: new Date().toISOString().slice(0, 10),
    byDay: {},
    byProvider: {},
    byModel: [],
  },
};

let activeTab: TabId = 'providers';
let busyProviderIds = new Set<string>();
let quotaBusyIds = new Set<string>();
let refreshingAllQuotas = false;
let importingOpenCodeGo = false;
let confirmDeleteProviderId: string | null = null;
let confirmDeleteAlias: string | null = null;
let confirmResetUsage = false;

// Modal state for provider editor
let editorOpen = false;
let editingProviderId: string | null = null;
let cloneSourceProviderId: string | null = null;
let formProtocol: ProtocolType = 'openai-chat';
let formAuthMode: AuthMode = 'inline';

// Models tab state
let modelFilterProvider = 'all';
let modelSearchQuery = '';
let aliasDraft: { providerId: string; modelId: string; alias: string; description: string } | null = null;
let manualModelInput = '';
let manualModelProviderId = '';

// Usage tab custom price editor
let priceDraft: {
  providerId: string;
  providerName: string;
  modelId: string;
  inputPerMillion: string;
  outputPerMillion: string;
  hasCustom: boolean;
} | null = null;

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
  billedUsd?: number;
  billedCny?: number;
  priced?: boolean;
  providerName?: string;
  modelId?: string;
} | null = null;

let hostCanSendMessage = false;
let toasts: Array<{ id: number; kind: 'ok' | 'err'; text: string }> = [];
let toastSeq = 0;

// Plugin auto-updater state
let updateStatus: UpdateStatusSnapshot | null = null;
let updateModalOpen = false;
let updateBannerDismissed = false;
let updateCheckTriggered = false;
let updateBusy = false;

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtUsd(val?: number, digits = 4): string {
  if (val === undefined || !Number.isFinite(val)) return '-';
  return `$${val.toFixed(digits)}`;
}

function fmtCny(val?: number, digits = 4): string {
  if (val === undefined || !Number.isFinite(val)) return '-';
  return `¥${val.toFixed(digits)}`;
}

function fmtCompactTokens(n: number): string {
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString();
}

function showToast(text: string, kind: 'ok' | 'err' = 'ok'): void {
  const id = ++toastSeq;
  toasts.push({ id, kind, text });
  renderToasts();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    renderToasts();
  }, 3800);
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
      usage: obj.usage ?? state.usage,
    };
    if (obj.activeTab && ['providers', 'models', 'playground', 'logs'].includes(obj.activeTab)) {
      activeTab = obj.activeTab;
    }
    if (obj.updateStatus) {
      updateStatus = obj.updateStatus;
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

function openEditor(providerId: string | null, cloneFromId: string | null = null): void {
  editingProviderId = providerId;
  cloneSourceProviderId = cloneFromId;
  const sourceId = providerId ?? cloneFromId;
  if (sourceId) {
    const existing = state.providers.find((p) => p.id === sourceId);
    formProtocol = existing?.protocol ?? 'openai-chat';
    formAuthMode = cloneFromId ? 'inline' : existing?.authMode ?? 'inline';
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
  cloneSourceProviderId = null;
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

function groupProvidersByOrigin(): Map<string, UiProvider[]> {
  const map = new Map<string, UiProvider[]>();
  for (const p of state.providers) {
    const origin = extractOriginSafe(p.baseUrl) || p.id;
    const arr = map.get(origin) ?? [];
    arr.push(p);
    map.set(origin, arr);
  }
  return map;
}

function deriveGroupTag(p: UiProvider, sameOriginPeers: UiProvider[]): string {
  if (p.groupTag?.trim()) return p.groupTag.trim();
  if (sameOriginPeers.length <= 1) return '';
  const nameMatch = p.name.match(/[_/\-\s]+([^_/\-\s]+)$/);
  if (nameMatch?.[1]) return nameMatch[1];
  return p.id;
}

function getKeyTail(p: UiProvider): string {
  if (p.authMode === 'env') return p.envKey ? `env:${p.envKey}` : '';
  const m = p.maskedKey?.match(/••••([^\s]+)$/);
  return m?.[1] ? `…${m[1]}` : '';
}

function getProviderAccentIdx(p: UiProvider, sameOriginPeers: UiProvider[]): number {
  if (sameOriginPeers.length > 1) {
    const idx = sameOriginPeers.findIndex((x) => x.id === p.id);
    return (idx >= 0 ? idx : 0) % 5;
  }
  let h = 0;
  const s = p.groupTag || p.id;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 5;
}

function renderGroupPill(p: UiProvider, sameOriginPeers: UiProvider[]): string {
  const tag = deriveGroupTag(p, sameOriginPeers);
  if (!tag) return '';
  const idx = getProviderAccentIdx(p, sameOriginPeers);
  return `<span class="group-pill group-pill-${idx}" title="分组标识">${esc(tag)}</span>`;
}

function formatProviderOptionLabel(p: UiProvider, sameOriginPeers: UiProvider[]): string {
  const tag = deriveGroupTag(p, sameOriginPeers);
  const tail = getKeyTail(p);
  return `${p.name}${tag ? ` [${tag}]` : ''}${tail ? ` · ${tail}` : ''} (${p.protocol})`;
}

function getSameOriginUniqueModels(p: UiProvider, sameOriginPeers: UiProvider[]): string[] {
  if (sameOriginPeers.length <= 1) return [];
  const otherModels = new Set<string>();
  for (const peer of sameOriginPeers) {
    if (peer.id === p.id) continue;
    for (const m of peer.allModels) otherModels.add(m);
  }
  return p.allModels.filter((m) => !otherModels.has(m));
}

function renderGlobalKpiStrip(): string {
  const enabledProviders = state.providers.filter((p) => p.enabled);
  const qSum = summarizeSharedQuotas(state.providers);

  let quotaMain = '未查询';
  let quotaSub = '点击右侧按钮刷新中转站余额';
  if (qSum.walletCount > 0) {
    quotaMain = `${fmtUsd(qSum.totalRemainingUsd, 2)} · ${fmtCny(qSum.totalRemainingCny, 2)}`;
    const dedupeNote =
      qSum.dedupedCount > 0 ? `（已去重 ${qSum.providerCount} 个共享余额分组）` : '';
    const unlimNote =
      qSum.unlimitedCount > 0 ? ` · 另有 ${qSum.unlimitedCount} 个订阅/无限站` : '';
    quotaSub = `来自 ${qSum.walletCount} 个独立账号钱包${dedupeNote}${unlimNote}`;
  } else if (qSum.unlimitedCount > 0) {
    quotaMain = '无限额度';
    quotaSub = `${qSum.unlimitedCount} 个中转站为订阅/无限额度`;
  } else if (enabledProviders.some((p) => p.lastQuota?.error)) {
    quotaMain = '需手动设定';
    quotaSub = '中转站未开放标准余额接口，可在编辑中设初始额度';
  }

  const u = state.usage?.total ?? emptyBucket();
  const today = state.usage?.today ?? emptyBucket();
  const okRate = u.requests > 0 ? Math.round((u.successRequests / u.requests) * 100) : 0;

  return `
    <section class="kpi-strip">
      <div class="kpi-card">
        <div class="kpi-head">
          <span>总剩余额度</span>
          <button class="btn btn-sm" data-action="refresh-all-quotas" ${refreshingAllQuotas || enabledProviders.length === 0 ? 'disabled' : ''}>
            ${refreshingAllQuotas ? '刷新中…' : '刷新全部额度'}
          </button>
        </div>
        <div class="kpi-main">${esc(quotaMain)}</div>
        <div class="kpi-sub">${esc(quotaSub)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span>累计消耗 Tokens</span>
          <span class="badge">${u.requests} 次调用</span>
        </div>
        <div class="kpi-main">${fmtCompactTokens(u.totalTokens)}</div>
        <div class="kpi-sub">输入 ${fmtCompactTokens(u.promptTokens)} · 输出 ${fmtCompactTokens(u.completionTokens)} ｜ 今日 ${fmtCompactTokens(today.totalTokens)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span>折算消耗金额（按倍率/汇率）</span>
          <span class="badge badge-info">实扣折算</span>
        </div>
        <div class="kpi-main">${fmtCny(u.billedCny, 4)} <span class="hint" style="font-size:12px;">(${fmtUsd(u.billedUsd, 4)})</span></div>
        <div class="kpi-sub">官方原价 ${fmtUsd(u.officialUsd, 4)} ｜ 今日 ${fmtCny(today.billedCny, 4)}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-head">
          <span>调用成功率</span>
          <span class="badge">${state.usage?.todayDate ?? '-'}</span>
        </div>
        <div class="kpi-main">${u.requests > 0 ? `${okRate}%` : '-'}</div>
        <div class="kpi-sub">成功 ${u.successRequests} / 失败 ${u.errorRequests}</div>
      </div>
    </section>
  `;
}

function renderProviderQuotaBlock(p: UiProvider, sharedPeer?: SharedWalletPeerInfo): string {
  const q = p.lastQuota;
  const pUsage = state.usage?.byProvider?.[p.id];
  const localTokens = pUsage?.totalTokens ?? 0;
  const localCny = pUsage?.billedCny ?? 0;
  const localUsd = pUsage?.billedUsd ?? 0;

  let topHtml = '';
  let barHtml = '';
  let subNote = `本插件已消耗 ${fmtCompactTokens(localTokens)} tokens · 折算 ${fmtCny(localCny, 4)} (${fmtUsd(localUsd, 4)})`;

  if (q?.keyUsedUsd !== undefined) {
    const tokPart =
      q.keyTotalTokens !== undefined ? ` (${fmtCompactTokens(q.keyTotalTokens)} tok)` : '';
    subNote += ` ｜ 该分组远端已用 ${fmtUsd(q.keyUsedUsd, 4)}${tokPart}`;
  }

  const sharedBadgeHtml = sharedPeer
    ? `<span class="badge badge-shared" title="与 ${esc(sharedPeer.peerNames.join('、'))} 共享同一账号钱包，顶部总余额仅计 1 次">共享钱包</span>`
    : '';

  if (!q) {
    topHtml = `<span>剩余额度：<strong class="hint">尚未查询</strong></span><span class="badge">倍率 ${p.billingMultiplier}x</span>`;
  } else if (q.error) {
    topHtml = `<span>剩余额度：<strong class="hint">未拉取到</strong></span><span class="badge badge-warning">${esc(q.source)}</span>`;
    subNote = `${q.error}`;
  } else if (q.unlimited) {
    topHtml = `<span>剩余额度：<strong style="color:var(--text-success)">${q.tokenName ? esc(q.tokenName) : '无限额度'}</strong></span><span style="display:inline-flex;gap:4px;align-items:center;">${sharedBadgeHtml}<span class="badge badge-success">${esc(q.source)}</span></span>`;
    if (q.note) {
      subNote += ` · ${q.note}`;
    }
  } else {
    const remStr =
      q.remainingUsd !== undefined || q.remainingCny !== undefined
        ? `${q.remainingUsd !== undefined ? fmtUsd(q.remainingUsd, 2) : ''}${q.remainingUsd !== undefined && q.remainingCny !== undefined ? ' / ' : ''}${q.remainingCny !== undefined ? fmtCny(q.remainingCny, 2) : ''}`
        : '未知';
    const totStr = q.totalUsd !== undefined ? `总额 ${fmtUsd(q.totalUsd, 2)}` : '';
    topHtml = `<span>剩余 <strong>${esc(remStr)}</strong>${totStr ? ` <span class="hint">/ ${esc(totStr)}</span>` : ''}</span><span style="display:inline-flex;gap:4px;align-items:center;">${sharedBadgeHtml}<span class="badge badge-info">${esc(q.source)}</span></span>`;

    if (q.totalUsd && q.totalUsd > 0 && q.remainingUsd !== undefined) {
      const pct = Math.max(0, Math.min(100, Math.round((q.remainingUsd / q.totalUsd) * 100)));
      const cls = pct < 10 ? 'danger' : pct < 30 ? 'warn' : '';
      barHtml = `
        <div class="quota-bar-track" title="剩余 ${pct}%">
          <div class="quota-bar-fill ${cls}" style="width: ${pct}%"></div>
        </div>
      `;
    }
    if (sharedPeer) {
      subNote += ` · 与 ${sharedPeer.peerNames.join('、')} 共用账号钱包，顶部总余额不重复累加`;
    }
    if (q.note) {
      subNote += ` · ${q.note}`;
    }
  }

  return `
    <div class="quota-box">
      <div class="quota-top">${topHtml}</div>
      ${barHtml}
      <div class="hint" style="word-break: break-word;">${esc(subNote)}</div>
    </div>
  `;
}

function renderProvidersTab(): string {
  if (state.providers.length === 0) {
    return `
      <div class="empty-box">
        <h3>尚未配置任何 API 中转站</h3>
        <p>添加你的中转站（支持 OpenAI Chat、Responses、Anthropic、Gemini 协议）并拉取模型后，即可实时查看剩余额度、Token 消耗及金额折算，并在 Antigravity 任意对话中自由调用。</p>
        <div style="display:flex; gap:8px; justify-content:center; flex-wrap:wrap;">
          <button class="btn" data-action="import-opencode-go" ${importingOpenCodeGo ? 'disabled' : ''}>
            ${importingOpenCodeGo ? '导入中…' : '⚡ 导入本机 OpenCode Go'}
          </button>
          <button class="btn btn-primary" data-action="open-add">+ 添加第一个中转站</button>
        </div>
      </div>
    `;
  }

  const originMap = groupProvidersByOrigin();
  const quotaSummary = summarizeSharedQuotas(state.providers);

  return `
    <div class="card-grid">
      ${state.providers
        .map((p) => {
          const isDef = p.id === state.defaultProviderId;
          const isBusy = busyProviderIds.has(p.id);
          const isQuotaBusy = quotaBusyIds.has(p.id);
          const isConfirmDel = confirmDeleteProviderId === p.id;
          const sameOriginPeers = originMap.get(extractOriginSafe(p.baseUrl) || p.id) ?? [p];
          const accentIdx = getProviderAccentIdx(p, sameOriginPeers);
          const hasGroupAccent = Boolean(p.groupTag?.trim() || sameOriginPeers.length > 1);
          const groupPillHtml = renderGroupPill(p, sameOriginPeers);
          const sharedPeer = quotaSummary.sharedPeersByProviderId[p.id];
          const uniqueModels = getSameOriginUniqueModels(p, sameOriginPeers);
          const statusBadge =
            p.lastStatus === 'ok'
              ? `<span class="badge badge-success">● 正常 ${p.lastLatencyMs ?? 0}ms</span>`
              : p.lastStatus === 'error'
                ? `<span class="badge badge-danger">● 异常</span>`
                : `<span class="badge">○ 未测试</span>`;

          const routeProtocols = new Set(
            Object.values(p.modelRoutes ?? {}).map((r) => r.protocol),
          );
          const protocolBadgeHtml =
            routeProtocols.size > 1
              ? `<span class="badge badge-info">多协议自动路由 (${routeProtocols.size})</span>`
              : `<span class="badge">${esc(p.protocol)}</span>`;

          const uniqueModelsHint =
            sameOriginPeers.length > 1
              ? uniqueModels.length > 0
                ? `${uniqueModels.slice(0, 3).join(', ')}${uniqueModels.length > 3 ? ` 等 ${uniqueModels.length} 个` : ''}`
                : '与同站其他分组模型重叠'
              : '';

          return `
            <div class="card ${isDef ? 'is-default' : ''} ${hasGroupAccent ? `has-group-accent group-accent-${accentIdx}` : ''} ${!p.enabled ? 'is-disabled' : ''}">
              <div class="card-head">
                <div>
                  <div class="card-title-row">
                    <h4 class="card-title">${esc(p.name)}</h4>
                    ${groupPillHtml}
                    ${isDef ? `<span class="badge badge-info">★ 默认</span>` : ''}
                    ${statusBadge}
                  </div>
                  <div class="hint mono">id: ${esc(p.id)} · 倍率 ${p.billingMultiplier}x · ¥${p.usdToCnyRate}/$</div>
                </div>
                <label class="switch" title="启用或禁用此中转站">
                  <input type="checkbox" data-action="toggle-enabled" data-id="${esc(p.id)}" ${p.enabled ? 'checked' : ''} />
                  <span>${p.enabled ? '已启用' : '已禁用'}</span>
                </label>
              </div>

              ${renderProviderQuotaBlock(p, sharedPeer)}

              <div class="meta-rows">
                <div class="meta-row">
                  <span>协议类型</span>
                  ${protocolBadgeHtml}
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
                ${
                  uniqueModelsHint
                    ? `
                      <div class="meta-row">
                        <span>同站独有模型</span>
                        <span class="meta-val mono" title="${esc(uniqueModels.join(', '))}">${esc(uniqueModelsHint)}</span>
                      </div>
                    `
                    : ''
                }
              </div>

              ${p.lastStatus === 'error' && p.lastError ? `<div class="card-error">${esc(p.lastError)}</div>` : ''}

              <div class="card-actions">
                <button class="btn btn-sm btn-primary" data-action="test-provider" data-id="${esc(p.id)}" ${isBusy ? 'disabled' : ''}>
                  ${isBusy ? '测试中…' : '测试 & 拉取模型'}
                </button>
                <button class="btn btn-sm" data-action="refresh-quota" data-id="${esc(p.id)}" ${isQuotaBusy ? 'disabled' : ''}>
                  ${isQuotaBusy ? '查询中…' : '刷新额度'}
                </button>
                ${
                  !isDef && p.enabled
                    ? `<button class="btn btn-sm" data-action="set-default" data-id="${esc(p.id)}">设为默认</button>`
                    : ''
                }
                <button class="btn btn-sm" data-action="clone-provider-group" data-id="${esc(p.id)}" title="复用当前站 URL 与计费参数，快速添加同站另一个分组 Key">复制分组</button>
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
          <select id="model-filter-provider" class="select" style="width: auto; min-width: 170px;">
            <option value="all" ${modelFilterProvider === 'all' ? 'selected' : ''}>全部中转站</option>
            ${(() => {
              const originMap = groupProvidersByOrigin();
              return state.providers
                .map((p) => {
                  const peers = originMap.get(extractOriginSafe(p.baseUrl) || p.id) ?? [p];
                  const tag = deriveGroupTag(p, peers);
                  return `<option value="${esc(p.id)}" ${modelFilterProvider === p.id ? 'selected' : ''}>${esc(p.name)}${tag ? ` [${esc(tag)}]` : ''} (${p.allModels.length})</option>`;
                })
                .join('');
            })()}
          </select>
          <input id="model-search-input" class="input" style="width: 200px;" placeholder="搜索模型 ID…" value="${esc(modelSearchQuery)}" />
        </div>
      </div>

      ${
        state.providers.length > 0
          ? `
            <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; align-items: center;">
              <select id="manual-model-provider" class="select" style="width: auto; min-width: 160px;">
                ${(() => {
                  const originMap = groupProvidersByOrigin();
                  return state.providers
                    .map((p) => {
                      const peers = originMap.get(extractOriginSafe(p.baseUrl) || p.id) ?? [p];
                      const tag = deriveGroupTag(p, peers);
                      return `<option value="${esc(p.id)}" ${manualModelProviderId === p.id ? 'selected' : ''}>${esc(p.name)}${tag ? ` [${esc(tag)}]` : ''}</option>`;
                    })
                    .join('');
                })()}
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
                    <th>中转站 / 分组</th>
                    <th>模型 ID</th>
                    <th>来源</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${(() => {
                    const originMap = groupProvidersByOrigin();
                    return rows
                      .slice(0, 150)
                      .map((r) => {
                        const peers =
                          originMap.get(extractOriginSafe(r.provider.baseUrl) || r.provider.id) ?? [
                            r.provider,
                          ];
                        const pill = renderGroupPill(r.provider, peers);
                        const tail = getKeyTail(r.provider);
                        return `
                          <tr>
                            <td>
                              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                <strong>${esc(r.provider.name)}</strong>
                                ${pill}
                              </div>
                              <div class="hint mono">${esc(r.provider.id)}${tail ? ` · ${esc(tail)}` : ''}</div>
                            </td>
                            <td class="mono">${esc(r.modelId)}</td>
                            <td><span class="badge">${r.isManual ? '手动' : '远端拉取'}</span></td>
                            <td>
                              <button class="btn btn-sm" data-action="start-alias" data-provider="${esc(r.provider.id)}" data-model="${esc(r.modelId)}">设为别名</button>
                              <button class="btn btn-sm" data-action="pg-from-model" data-provider="${esc(r.provider.id)}" data-model="${esc(r.modelId)}">去测试</button>
                            </td>
                          </tr>
                        `;
                      })
                      .join('');
                  })()}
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
                  ${(() => {
                    const originMap = groupProvidersByOrigin();
                    return state.providers
                      .map((p) => {
                        const peers = originMap.get(extractOriginSafe(p.baseUrl) || p.id) ?? [p];
                        return `<option value="${esc(p.id)}" ${selectedProvider?.id === p.id ? 'selected' : ''}>${esc(formatProviderOptionLabel(p, peers))}</option>`;
                      })
                      .join('');
                  })()}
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
                ${pgResult.usage?.totalTokens ? `<span class="badge">${pgResult.usage.totalTokens} tokens (入 ${pgResult.usage.promptTokens ?? '-'} / 出 ${pgResult.usage.completionTokens ?? '-'})</span>` : ''}
                ${
                  pgResult.priced && pgResult.billedCny !== undefined
                    ? `<span class="badge badge-success">折算 ${fmtCny(pgResult.billedCny, 4)} (${fmtUsd(pgResult.billedUsd, 4)})</span>`
                    : pgResult.ok
                      ? `<span class="badge">未定价</span>`
                      : ''
                }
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
  const u = state.usage?.total ?? emptyBucket();
  const byModel = state.usage?.byModel ?? [];
  const totalLogs = state.logs.length;
  const avgLatency =
    totalLogs > 0 ? Math.round(state.logs.reduce((acc, l) => acc + l.latencyMs, 0) / totalLogs) : 0;

  return `
    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">分中转站额度与消耗汇总</h4>
        <div style="display:flex; gap:8px; align-items:center;">
          <span class="hint">近期平均延迟 ${totalLogs > 0 ? `${avgLatency}ms` : '-'}</span>
          <button class="btn btn-sm" data-action="refresh-all-quotas" ${refreshingAllQuotas ? 'disabled' : ''}>
            ${refreshingAllQuotas ? '刷新中…' : '刷新全部额度'}
          </button>
        </div>
      </div>
      ${
        state.providers.length === 0
          ? `<div class="hint">暂无中转站。</div>`
          : `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>中转站</th>
                    <th>剩余额度 ($ / ¥)</th>
                    <th>倍率 / 汇率</th>
                    <th>累计 Tokens (入 / 出)</th>
                    <th>官方原价 ($)</th>
                    <th>实扣折算 ($ / ¥)</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${(() => {
                    const originMap = groupProvidersByOrigin();
                    const qSum = summarizeSharedQuotas(state.providers);
                    return state.providers
                      .map((p) => {
                        const b = state.usage?.byProvider?.[p.id] ?? emptyBucket();
                        const q = p.lastQuota;
                        const isBusy = quotaBusyIds.has(p.id);
                        const peers = originMap.get(extractOriginSafe(p.baseUrl) || p.id) ?? [p];
                        const pill = renderGroupPill(p, peers);
                        const tail = getKeyTail(p);
                        const sharedPeer = qSum.sharedPeersByProviderId[p.id];
                        let qText = '未查询';
                        if (q?.error) qText = '未支持 / 失败';
                        else if (q?.unlimited) qText = q.tokenName || '无限额度';
                        else if (q?.remainingUsd !== undefined) {
                          qText = `${fmtUsd(q.remainingUsd, 2)} / ${fmtCny(q.remainingCny, 2)}`;
                        } else if (q?.remainingCny !== undefined) {
                          qText = fmtCny(q.remainingCny, 2);
                        }
                        return `
                          <tr>
                            <td>
                              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                                <strong>${esc(p.name)}</strong>
                                ${pill}
                              </div>
                              <div class="hint mono">${esc(p.id)}${tail ? ` · ${esc(tail)}` : ''}</div>
                            </td>
                            <td>
                              ${esc(qText)}
                              ${sharedPeer ? `<div><span class="badge badge-shared">共享钱包</span></div>` : ''}
                            </td>
                            <td class="mono">${p.billingMultiplier}x / ¥${p.usdToCnyRate}</td>
                            <td class="mono">${fmtCompactTokens(b.totalTokens)} <span class="hint">(${fmtCompactTokens(b.promptTokens)} / ${fmtCompactTokens(b.completionTokens)})</span></td>
                            <td class="mono">${fmtUsd(b.officialUsd, 4)}</td>
                            <td class="mono"><strong>${fmtCny(b.billedCny, 4)}</strong> <span class="hint">(${fmtUsd(b.billedUsd, 4)})</span></td>
                            <td>
                              <button class="btn btn-sm" data-action="refresh-quota" data-id="${esc(p.id)}" ${isBusy ? 'disabled' : ''}>
                                ${isBusy ? '刷新中…' : '刷新额度'}
                              </button>
                            </td>
                          </tr>
                        `;
                      })
                      .join('');
                  })()}
                </tbody>
              </table>
            </div>
          `
      }
    </div>

    ${
      priceDraft
        ? `
          <div class="panel" style="border-color: var(--ring-primary)">
            <div class="panel-head">
              <h4 class="panel-title">设置模型单价：${esc(priceDraft.providerName)} / ${esc(priceDraft.modelId)}</h4>
              <button class="btn btn-sm" data-action="cancel-price-draft">关闭</button>
            </div>
            <div class="form-grid">
              <div class="field">
                <label>输入单价 ($ / 1M tokens)</label>
                <input id="price-in-input" class="input mono" type="number" step="0.01" min="0" value="${esc(priceDraft.inputPerMillion)}" />
              </div>
              <div class="field">
                <label>输出单价 ($ / 1M tokens)</label>
                <input id="price-out-input" class="input mono" type="number" step="0.01" min="0" value="${esc(priceDraft.outputPerMillion)}" />
              </div>
            </div>
            <div style="margin-top: 10px; display: flex; gap: 8px;">
              <button class="btn btn-primary btn-sm" data-action="save-price-draft">保存单价</button>
              ${
                priceDraft.hasCustom
                  ? `<button class="btn btn-danger btn-sm" data-action="delete-price-draft">恢复内置默认</button>`
                  : ''
              }
            </div>
          </div>
        `
        : ''
    }

    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">分模型消耗与单价配置 (${byModel.length})</h4>
        <div style="display:flex; gap:8px; align-items:center;">
          <span class="hint">总计 ${fmtCompactTokens(u.totalTokens)} tokens · ${fmtCny(u.billedCny, 4)}</span>
          ${
            u.requests > 0
              ? confirmResetUsage
                ? `
                  <button class="btn btn-sm btn-danger" data-action="confirm-reset-usage">确认重置累计</button>
                  <button class="btn btn-sm" data-action="cancel-reset-usage">取消</button>
                `
                : `<button class="btn btn-sm btn-danger" data-action="ask-reset-usage">重置累计统计</button>`
              : ''
          }
        </div>
      </div>
      ${
        byModel.length === 0
          ? `<div class="hint">尚无模型调用记录。</div>`
          : `
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>中转站 / 模型</th>
                    <th>次数</th>
                    <th>Tokens (入 / 出 / 总)</th>
                    <th>单价 ($/1M)</th>
                    <th>官方 ($)</th>
                    <th>实扣 ($ / ¥)</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  ${byModel
                    .map((m) => {
                      const priceStr = m.unitPrice
                        ? `$${m.unitPrice.inputPerMillion} / $${m.unitPrice.outputPerMillion} (${m.unitPrice.source === 'custom' ? '自定义' : '内置'})`
                        : '未定价';
                      return `
                        <tr>
                          <td>
                            <div>${esc(m.providerName)}</div>
                            <div class="hint mono">${esc(m.modelId)}</div>
                          </td>
                          <td class="mono">${m.requests}</td>
                          <td class="mono">${fmtCompactTokens(m.promptTokens)} / ${fmtCompactTokens(m.completionTokens)} / <strong>${fmtCompactTokens(m.totalTokens)}</strong></td>
                          <td class="mono">${esc(priceStr)}</td>
                          <td class="mono">${fmtUsd(m.officialUsd, 4)}</td>
                          <td class="mono"><strong>${fmtCny(m.billedCny, 4)}</strong> <span class="hint">(${fmtUsd(m.billedUsd, 4)})</span></td>
                          <td>
                            <button
                              class="btn btn-sm"
                              data-action="edit-model-price"
                              data-provider="${esc(m.providerId)}"
                              data-provider-name="${esc(m.providerName)}"
                              data-model="${esc(m.modelId)}"
                              data-in="${m.unitPrice?.inputPerMillion ?? ''}"
                              data-out="${m.unitPrice?.outputPerMillion ?? ''}"
                              data-custom="${m.unitPrice?.source === 'custom' ? '1' : '0'}"
                            >改单价</button>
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

    <div class="panel">
      <div class="panel-head">
        <h4 class="panel-title">最近调用流水（保留最近 200 条）</h4>
        ${
          totalLogs > 0
            ? `<button class="btn btn-sm btn-danger" data-action="clear-logs">清空流水</button>`
            : ''
        }
      </div>
      ${
        totalLogs === 0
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
                    <th>Tokens (入/出/总)</th>
                    <th>折算金额 ($ / ¥)</th>
                    <th>详情</th>
                  </tr>
                </thead>
                <tbody>
                  ${state.logs
                    .map(
                      (l) => `
                        <tr>
                          <td class="mono">${esc(formatTime(l.timestamp))}</td>
                          <td><span class="badge">${esc(LOG_SOURCE_LABELS[l.source] ?? l.source)}</span></td>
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
                          <td class="mono">${l.totalTokens ? `${l.promptTokens ?? '-'} / ${l.completionTokens ?? '-'} / ${l.totalTokens}` : '-'}</td>
                          <td class="mono">${l.priced && l.billedCny !== undefined ? `${fmtCny(l.billedCny, 4)} (${fmtUsd(l.billedUsd, 4)})` : '-'}</td>
                          <td style="max-width: 220px; word-break: break-word;">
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
  const cloneSrc =
    !editing && cloneSourceProviderId
      ? state.providers.find((p) => p.id === cloneSourceProviderId)
      : undefined;
  const prefill = editing ?? cloneSrc;
  const headersJson = editing?.extraHeaders ? JSON.stringify(editing.extraHeaders, null, 2) : '';
  const currentBillingMode: BillingMode = prefill?.billingMode ?? 'auto';
  const defaultAccountGroup = editing?.accountGroup
    ? editing.accountGroup
    : cloneSrc
      ? cloneSrc.accountGroup || extractOriginSafe(cloneSrc.baseUrl)
      : '';

  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal">
        <div class="modal-head">
          <h3>${editing ? `编辑中转站：${esc(editing.name)}` : cloneSrc ? `复制分组（基于 ${esc(cloneSrc.name)}）` : '新增 API 中转站'}</h3>
          <button class="btn btn-sm" data-action="close-editor">关闭</button>
        </div>

        <form id="provider-form">
          <div class="form-grid">
            <div class="field">
              <label>中转站名称 *</label>
              <input id="f-name" class="input" required value="${esc(editing ? editing.name : cloneSrc ? `${cloneSrc.name}_分组2` : '')}" placeholder="例如：主力中转站 / OpenRouter" />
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
              <input id="f-default-model" class="input mono" value="${esc(prefill?.defaultModel ?? '')}" placeholder="例如：gpt-5.4 或 claude-sonnet-4-6" />
            </div>

            <div class="field">
              <label>分组 / 池子标签（可选，同站多 Key 区分）</label>
              <input id="f-group-tag" class="input" value="${esc(editing?.groupTag ?? '')}" placeholder="例如：pro / 福利 / 高并发" />
            </div>

            <div class="field">
              <label>共享钱包账号标识（可选，同标识合并计额）</label>
              <input id="f-account-group" class="input mono" value="${esc(defaultAccountGroup)}" placeholder="同账号不同分组共享余额时可填同一标识（留空自动探测）" />
            </div>

            <div class="field form-full">
              <label>Base URL *</label>
              <input id="f-baseurl" class="input mono" required value="${esc(prefill?.baseUrl ?? '')}" placeholder="${esc(BASE_URL_HINTS[formProtocol])}" />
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

            <div class="section-divider">额度查询与计费换算（可选）</div>

            <div class="field">
              <label>额度查询方式</label>
              <select id="f-billing-mode" class="select">
                ${(Object.keys(BILLING_MODE_LABELS) as BillingMode[])
                  .map(
                    (m) =>
                      `<option value="${m}" ${currentBillingMode === m ? 'selected' : ''}>${esc(BILLING_MODE_LABELS[m])}</option>`,
                  )
                  .join('')}
              </select>
            </div>

            <div class="field">
              <label>手动初始额度 ($，可选兜底)</label>
              <input id="f-manual-quota" class="input mono" type="number" step="0.01" min="0" value="${prefill?.manualQuotaUsd !== undefined ? esc(prefill.manualQuotaUsd) : ''}" placeholder="如中转站无余额接口可填预算" />
            </div>

            <div class="field">
              <label>分组计费倍率（默认 1）</label>
              <input id="f-multiplier" class="input mono" type="number" step="0.001" min="0.001" value="${esc(prefill?.billingMultiplier ?? 1)}" />
              <span class="hint">如 0.12 表示按官方价 0.12 倍折算</span>
            </div>

            <div class="field">
              <label>美元→人民币汇率（默认 7.2）</label>
              <input id="f-rate" class="input mono" type="number" step="0.01" min="0.01" value="${esc(prefill?.usdToCnyRate ?? 7.2)}" />
              <span class="hint">按 1$=¥1 充值的站可填 1</span>
            </div>

            <div class="field form-full">
              <label>New-API 每美元对应 Quota 单位（默认 500000）</label>
              <input id="f-quota-per-usd" class="input mono" type="number" step="1" min="1" value="${esc(prefill?.quotaPerUsd ?? 500000)}" />
            </div>

            <div class="field form-full">
              <label>手动预设模型列表（可选，逗号或换行分隔）</label>
              <textarea id="f-manual-models" class="textarea mono" style="min-height: 54px;" placeholder="如中转站不支持 /models 接口，可手动填写，例如：gpt-6.3-astra, claude-sonnet-4-6">${esc((prefill?.manualModels ?? []).join(', '))}</textarea>
            </div>

            <div class="field form-full">
              <label>自定义额外请求头 JSON（可选）</label>
              <textarea id="f-headers" class="textarea mono" style="min-height: 50px;" placeholder='例如：{"X-Custom-Header": "value"}'>${esc(headersJson)}</textarea>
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

function renderUpdateBanner(): string {
  if (!updateStatus) return '';
  if (updateStatus.justUpdatedTo) {
    return `
      <div class="update-banner ok">
        <span>✅ 插件已更新至 <strong>v${esc(updateStatus.justUpdatedTo)}</strong>，请在插件管理器重启一次「API中转站」以加载新版（配置与密钥已完整保留）。</span>
        <div class="update-banner-actions">
          <button class="btn" data-action="open-update-modal">查看详情</button>
        </div>
      </div>
    `;
  }
  if (updateStatus.updateAvailable && !updateBannerDismissed) {
    return `
      <div class="update-banner warn">
        <span>✨ 发现新版本 <strong>v${esc(updateStatus.latestVersion)}</strong>（当前 v${esc(updateStatus.currentVersion)}）</span>
        <div class="update-banner-actions">
          <button class="btn btn-primary" data-action="apply-update" ${updateBusy ? 'disabled' : ''}>
            ${updateBusy ? '更新中…' : '⚡ 一键更新'}
          </button>
          <button class="btn" data-action="open-update-modal">更新设置</button>
          <button class="btn" data-action="dismiss-update-banner" title="暂不提醒">✕</button>
        </div>
      </div>
    `;
  }
  return '';
}

function renderUpdateModal(): string {
  if (!updateModalOpen) return '';
  const st = updateStatus;
  const sourceLabel: Record<string, string> = {
    env: '环境变量 (GH_TOKEN / GITHUB_TOKEN)',
    saved: '已加密保存（0600）',
    gh_cli: '本机 gh CLI 授权',
    none: '未配置（仅公开仓库可用）',
  };
  const notesHtml = st?.releaseNotes
    ? `<pre class="update-notes">${esc(st.releaseNotes)}</pre>`
    : '<div class="muted" style="font-size:12px;">暂无更新日志</div>';

  return `
    <div class="modal-backdrop" data-action="close-update-modal-backdrop">
      <div class="modal" style="max-width:520px;">
        <div class="modal-head">
          <h2>插件自动更新 · API中转站</h2>
          <button type="button" class="btn" data-action="close-update-modal">关闭</button>
        </div>
        <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
          <div class="update-meta-grid">
            <div><span class="muted">当前版本：</span><strong>v${esc(st?.currentVersion ?? '1.6.1')}</strong></div>
            <div><span class="muted">最新版本：</span><strong>${st?.latestVersion ? `v${esc(st.latestVersion)}` : '尚未检查'}</strong></div>
            <div style="grid-column:1 / -1;"><span class="muted">仓库：</span><code>${esc(st?.repo ?? 'Floatw007/antigravity-api-relay')}</code></div>
            <div style="grid-column:1 / -1;"><span class="muted">鉴权状态：</span>${esc(sourceLabel[st?.tokenSource ?? 'none'])}${st?.maskedToken ? ` <code>${esc(st.maskedToken)}</code>` : ''}</div>
            ${st?.lastCheckAt ? `<div style="grid-column:1 / -1;"><span class="muted">上次检查：</span>${esc(new Date(st.lastCheckAt).toLocaleString())}</div>` : ''}
          </div>

          ${st?.justUpdatedTo ? `<div class="update-inline-msg ok">已成功更新至 v${esc(st.justUpdatedTo)}，请重启一次插件生效（数据与密钥完整保留）。</div>` : ''}
          ${st?.error ? `<div class="update-inline-msg err">${esc(st.error)}</div>` : ''}

          <div>
            <div class="muted" style="font-size:12px;margin-bottom:4px;">更新日志</div>
            ${notesHtml}
          </div>

          <form id="update-settings-form" style="display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--border-secondary);padding-top:10px;">
            <label class="switch">
              <input id="upd-auto-check" type="checkbox" ${st?.autoCheck !== false ? 'checked' : ''} />
              <span>打开面板时自动检查更新（24 小时节流）</span>
            </label>
            <label class="switch">
              <input id="upd-auto-update" type="checkbox" ${st?.autoUpdate ? 'checked' : ''} />
              <span>检测到新版本时自动静默更新（校验 SHA256，重启生效）</span>
            </label>
            <div class="field">
              <label for="upd-token">私有仓库只读 GitHub Token（可选，仅需 Contents: Read-only）</label>
              <input id="upd-token" type="password" placeholder="${st?.hasSavedToken ? '留空保持已保存 Token 不变' : 'ghp_... 或 github_pat_...'}" autocomplete="off" />
              <div class="muted" style="font-size:11px;">也支持自动读取环境变量 <code>GH_TOKEN</code> 或本机 <code>gh auth login</code> 登录态。</div>
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
              ${st?.hasSavedToken ? '<button type="button" class="btn" data-action="clear-update-token">清除已保存 Token</button>' : ''}
              <button type="submit" class="btn">保存更新设置</button>
            </div>
          </form>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-action="check-update-now" ${updateBusy ? 'disabled' : ''}>
            ${updateBusy ? '处理中…' : '↻ 立即检查更新'}
          </button>
          <button type="button" class="btn btn-primary" data-action="apply-update" ${updateBusy || !st?.updateAvailable ? 'disabled' : ''}>
            ${updateBusy ? '更新中…' : '⚡ 一键更新'}
          </button>
        </div>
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
          <div class="brand-sub">多中转站管理、额度监控与折算计费面板</div>
        </div>
      </div>

      <div class="topbar-actions">
        <span class="stat-pill">已启用 <strong>${enabledCount}/${state.providers.length}</strong></span>
        <span class="stat-pill">别名 <strong>${state.aliases.length}</strong></span>
        ${defProvider ? `<span class="stat-pill">默认 <strong>${esc(defProvider.name)}</strong></span>` : ''}
        <button class="btn ${updateStatus?.updateAvailable ? 'btn-update-dot' : ''}" data-action="open-update-modal" title="检查插件更新与自动更新设置">
          v${esc(updateStatus?.currentVersion ?? '1.6.1')}${updateStatus?.updateAvailable ? ' · 新版' : ''}
        </button>
        <button class="btn" data-action="refresh">刷新</button>
        <button class="btn" data-action="import-opencode-go" ${importingOpenCodeGo ? 'disabled' : ''}>
          ${importingOpenCodeGo ? '导入中…' : '⚡ 导入 OpenCode Go'}
        </button>
        <button class="btn btn-primary" data-action="open-add">+ 添加中转站</button>
      </div>
    </header>

    ${renderUpdateBanner()}
    ${renderGlobalKpiStrip()}

    <nav class="tabs" role="tablist">
      <button class="tab-btn ${activeTab === 'providers' ? 'active' : ''}" data-tab="providers">中转站管理 (${state.providers.length})</button>
      <button class="tab-btn ${activeTab === 'models' ? 'active' : ''}" data-tab="models">模型与别名 (${state.aliases.length})</button>
      <button class="tab-btn ${activeTab === 'playground' ? 'active' : ''}" data-tab="playground">在线测试台</button>
      <button class="tab-btn ${activeTab === 'logs' ? 'active' : ''}" data-tab="logs">用量与计费 (${state.usage?.total?.requests ?? 0})</button>
    </nav>

    <main>${bodyHtml}</main>
    ${renderEditorModal()}
    ${renderUpdateModal()}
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
            groupTag: target.groupTag,
            accountGroup: target.accountGroup,
            extraHeaders: target.extraHeaders,
            manualModels: target.manualModels,
            billingMode: target.billingMode,
            billingMultiplier: target.billingMultiplier,
            usdToCnyRate: target.usdToCnyRate,
            quotaPerUsd: target.quotaPerUsd,
            manualQuotaUsd: target.manualQuotaUsd,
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
        } else if (action === 'open-update-modal') {
          updateModalOpen = true;
          render();
        } else if (action === 'close-update-modal') {
          updateModalOpen = false;
          render();
        } else if (action === 'close-update-modal-backdrop') {
          // handled by backdrop click listener below
        } else if (action === 'dismiss-update-banner') {
          updateBannerDismissed = true;
          render();
        } else if (action === 'check-update-now') {
          updateBusy = true;
          render();
          try {
            const st = await callAppTool<UpdateStatusSnapshot>('app_check_update', { force: true });
            updateStatus = st;
            updateBannerDismissed = false;
            if (st.justUpdatedTo) showToast(`已自动更新至 v${st.justUpdatedTo}，请重启插件生效`);
            else if (st.updateAvailable) showToast(`发现新版本 v${st.latestVersion}`);
            else if (st.error) showToast(st.error, 'err');
            else showToast(`当前已是最新版本 v${st.currentVersion}`);
          } finally {
            updateBusy = false;
            render();
          }
        } else if (action === 'apply-update') {
          updateBusy = true;
          render();
          try {
            const st = await callAppTool<UpdateStatusSnapshot>('app_apply_update', {});
            updateStatus = st;
            updateBannerDismissed = false;
            showToast(`已更新至 v${st.justUpdatedTo ?? st.currentVersion}，请在插件管理器重启一次生效`);
          } finally {
            updateBusy = false;
            render();
          }
        } else if (action === 'clear-update-token') {
          const st = await callAppTool<UpdateStatusSnapshot>('app_save_update_settings', {
            clearToken: true,
          });
          updateStatus = st;
          showToast('已清除保存的 GitHub Token');
          render();
        } else if (action === 'import-opencode-go') {
          importingOpenCodeGo = true;
          render();
          try {
            const res = await callAppTool<{
              ok: boolean;
              modelsCount: number;
              routesCount: number;
              latencyMs: number;
              state: UiState;
            }>('app_import_opencode_go', {});
            applyStructuredState(res.state);
            showToast(`已导入 OpenCode Go，共 ${res.modelsCount} 个模型（支持多协议自动路由）`);
          } finally {
            importingOpenCodeGo = false;
            render();
          }
        } else if (action === 'open-add') {
          openEditor(null);
        } else if (action === 'clone-provider-group') {
          openEditor(null, el.dataset.id!);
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
        } else if (action === 'refresh-quota') {
          const id = el.dataset.id!;
          quotaBusyIds.add(id);
          render();
          try {
            const res = await callAppTool<{ results: Array<{ id: string; quota: QuotaSnapshot }>; state: UiState }>(
              'app_refresh_quota',
              { id },
            );
            applyStructuredState(res.state);
            const q = res.results?.[0]?.quota;
            if (q?.error) {
              showToast(q.error, 'err');
            } else {
              showToast('额度已刷新');
            }
          } finally {
            quotaBusyIds.delete(id);
            render();
          }
        } else if (action === 'refresh-all-quotas') {
          refreshingAllQuotas = true;
          render();
          try {
            const res = await callAppTool<{ results: Array<{ id: string; quota: QuotaSnapshot }>; state: UiState }>(
              'app_refresh_quota',
              {},
            );
            applyStructuredState(res.state);
            const okCount = res.results.filter((r) => !r.quota.error).length;
            if (okCount > 0) {
              showToast(`已成功刷新 ${okCount}/${res.results.length} 个中转站额度`);
            } else {
              showToast('未检测到开放标准余额接口的中转站，可在编辑中设置手动额度', 'err');
            }
          } finally {
            refreshingAllQuotas = false;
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
          showToast('流水日志已清空（累计统计保留）');
          render();
        } else if (action === 'ask-reset-usage') {
          confirmResetUsage = true;
          render();
        } else if (action === 'cancel-reset-usage') {
          confirmResetUsage = false;
          render();
        } else if (action === 'confirm-reset-usage') {
          const next = await callAppTool<UiState>('app_reset_usage_stats', {});
          confirmResetUsage = false;
          applyStructuredState(next);
          showToast('累计用量统计已重置');
          render();
        } else if (action === 'edit-model-price') {
          priceDraft = {
            providerId: el.dataset.provider!,
            providerName: el.dataset.providerName!,
            modelId: el.dataset.model!,
            inputPerMillion: el.dataset.in || '2',
            outputPerMillion: el.dataset.out || '10',
            hasCustom: el.dataset.custom === '1',
          };
          render();
        } else if (action === 'cancel-price-draft') {
          priceDraft = null;
          render();
        } else if (action === 'save-price-draft' && priceDraft) {
          const inVal = Number((document.getElementById('price-in-input') as HTMLInputElement)?.value);
          const outVal = Number((document.getElementById('price-out-input') as HTMLInputElement)?.value);
          if (!Number.isFinite(inVal) || inVal < 0 || !Number.isFinite(outVal) || outVal < 0) {
            showToast('请输入合法的非负单价', 'err');
            return;
          }
          const next = await callAppTool<UiState>('app_save_model_pricing', {
            providerId: priceDraft.providerId,
            modelId: priceDraft.modelId,
            inputPerMillion: inVal,
            outputPerMillion: outVal,
          });
          priceDraft = null;
          applyStructuredState(next);
          showToast('自定义单价已保存');
          render();
        } else if (action === 'delete-price-draft' && priceDraft) {
          const next = await callAppTool<UiState>('app_delete_model_pricing', {
            providerId: priceDraft.providerId,
            modelId: priceDraft.modelId,
          });
          priceDraft = null;
          applyStructuredState(next);
          showToast('已恢复默认单价');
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

  // Update settings modal bindings
  const updBackdrop = root.querySelector<HTMLElement>('[data-action="close-update-modal-backdrop"]');
  if (updBackdrop) {
    updBackdrop.onclick = (e) => {
      if (e.target === updBackdrop) {
        updateModalOpen = false;
        render();
      }
    };
  }
  const updForm = document.getElementById('update-settings-form') as HTMLFormElement | null;
  if (updForm) {
    updForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        const autoCheck = (document.getElementById('upd-auto-check') as HTMLInputElement).checked;
        const autoUpdate = (document.getElementById('upd-auto-update') as HTMLInputElement).checked;
        const tok = (document.getElementById('upd-token') as HTMLInputElement).value.trim();
        const st = await callAppTool<UpdateStatusSnapshot>('app_save_update_settings', {
          autoCheck,
          autoUpdate,
          githubToken: tok || undefined,
        });
        updateStatus = st;
        showToast('自动更新设置已保存');
        render();
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    };
  }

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
        const groupTagRaw = (document.getElementById('f-group-tag') as HTMLInputElement).value.trim();
        const accountGroupRaw = (document.getElementById('f-account-group') as HTMLInputElement).value.trim();
        const apiKey = (document.getElementById('f-apikey') as HTMLInputElement | null)?.value.trim();
        const envKey = (document.getElementById('f-envkey') as HTMLInputElement | null)?.value.trim();

        const billingMode = (document.getElementById('f-billing-mode') as HTMLSelectElement)
          .value as BillingMode;
        const manualQuotaRaw = (document.getElementById('f-manual-quota') as HTMLInputElement).value.trim();
        const manualQuotaUsd = manualQuotaRaw ? Number(manualQuotaRaw) : null;
        const billingMultiplier = Number(
          (document.getElementById('f-multiplier') as HTMLInputElement).value || '1',
        );
        const usdToCnyRate = Number(
          (document.getElementById('f-rate') as HTMLInputElement).value || '7.2',
        );
        const quotaPerUsd = Number(
          (document.getElementById('f-quota-per-usd') as HTMLInputElement).value || '500000',
        );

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
          groupTag: groupTagRaw || null,
          accountGroup: accountGroupRaw || null,
          billingMode,
          manualQuotaUsd,
          billingMultiplier,
          usdToCnyRate,
          quotaPerUsd,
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
      billedUsd?: number;
      billedCny?: number;
      priced?: boolean;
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
      billedUsd: res.billedUsd,
      billedCny: res.billedCny,
      priced: res.priced,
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

  app.ontoolinput = () => {};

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

  if (!updateCheckTriggered && updateStatus?.autoCheck !== false) {
    updateCheckTriggered = true;
    void callAppTool<UpdateStatusSnapshot>('app_check_update', { force: false })
      .then((st) => {
        if (st) {
          updateStatus = st;
          render();
        }
      })
      .catch(() => {
        // Silent background check failure
      });
  }
}

bootstrap().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    root.innerHTML = `<div class="empty-box"><h3>界面初始化失败</h3><p>${esc(err instanceof Error ? err.message : String(err))}</p></div>`;
  }
});
