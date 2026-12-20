import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  calculateCost,
  DEFAULT_BILLING_MULTIPLIER,
  DEFAULT_USD_TO_CNY_RATE,
  resolveModelPrice,
} from './pricing.js';
import type {
  CallLogEntry,
  ModelAlias,
  ModelPrice,
  ModelRelayProvider,
  ModelRoute,
  ModelStateSnapshot,
  ModelUsageBucket,
  QuotaSnapshot,
  RelayProvider,
  RelayStoreData,
  SaveProviderInput,
  UiRelayProvider,
  UiStateSnapshot,
  UsageBucket,
  UsageStatsSnapshot,
} from './types.js';

const MAX_LOGS = 200;
const MAX_DAYS = 90;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SENSITIVE_HEADER_RE = /auth|key|token|secret/i;

interface StoredUsageModelEntry extends UsageBucket {
  providerId: string;
  providerName: string;
  modelId: string;
}

interface StoredUsageStats {
  version: 1;
  total: UsageBucket;
  byDay: Record<string, UsageBucket>;
  byProvider: Record<string, UsageBucket>;
  byModel: Record<string, StoredUsageModelEntry>;
}

export function emptyUsageBucket(): UsageBucket {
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

function addToBucket(target: UsageBucket, delta: Partial<UsageBucket>): void {
  target.requests += delta.requests ?? 0;
  target.successRequests += delta.successRequests ?? 0;
  target.errorRequests += delta.errorRequests ?? 0;
  target.promptTokens += delta.promptTokens ?? 0;
  target.completionTokens += delta.completionTokens ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
  target.officialUsd += delta.officialUsd ?? 0;
  target.billedUsd += delta.billedUsd ?? 0;
  target.billedCny += delta.billedCny ?? 0;
}

function localDateKey(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  if (!Number.isFinite(d.getTime())) return new Date().toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function maskSecret(secret?: string): string {
  const s = (secret ?? '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function slugifyName(name: string): string {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32);
  if (raw && ID_PATTERN.test(raw)) return raw;
  return `relay-${crypto.randomBytes(3).toString('hex')}`;
}

function dedupeModels(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function maskExtraHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) return undefined;
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    result[k] = SENSITIVE_HEADER_RE.test(k) ? maskSecret(v) || '••••' : v;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function mergeExtraHeaders(
  incoming?: Record<string, string>,
  existing?: Record<string, string>,
): Record<string, string> | undefined {
  if (!incoming) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming)) {
    const key = k.trim();
    const val = v.trim();
    if (!key) continue;
    if (existing && SENSITIVE_HEADER_RE.test(key) && val.includes('••••') && existing[key]) {
      cleaned[key] = existing[key];
    } else if (val) {
      cleaned[key] = val;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function positiveOrDefault(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
}

function projectQuotaForProvider(p: RelayProvider, localBilledUsd: number): QuotaSnapshot | undefined {
  const rate = positiveOrDefault(p.usdToCnyRate, DEFAULT_USD_TO_CNY_RATE);
  if (p.lastQuota && !p.lastQuota.error) {
    if (p.lastQuota.source === 'manual' && p.manualQuotaUsd !== undefined) {
      const totalUsd = Math.max(0, p.manualQuotaUsd);
      const usedUsd = Math.max(0, localBilledUsd);
      const remainingUsd = Math.max(0, totalUsd - usedUsd);
      return {
        ...p.lastQuota,
        totalUsd,
        usedUsd,
        remainingUsd,
        totalCny: totalUsd * rate,
        usedCny: usedUsd * rate,
        remainingCny: remainingUsd * rate,
      };
    }
    // Keep remote quota fields in sync with current usdToCnyRate
    const next: QuotaSnapshot = { ...p.lastQuota };
    if (next.currency === 'USD') {
      if (next.totalUsd !== undefined) next.totalCny = next.totalUsd * rate;
      if (next.usedUsd !== undefined) next.usedCny = next.usedUsd * rate;
      if (next.remainingUsd !== undefined) next.remainingCny = next.remainingUsd * rate;
    } else {
      if (next.totalCny !== undefined) next.totalUsd = next.totalCny / rate;
      if (next.usedCny !== undefined) next.usedUsd = next.usedCny / rate;
      if (next.remainingCny !== undefined) next.remainingUsd = next.remainingCny / rate;
    }
    return next;
  }

  if (p.manualQuotaUsd !== undefined && Number.isFinite(p.manualQuotaUsd)) {
    const totalUsd = Math.max(0, p.manualQuotaUsd);
    const usedUsd = Math.max(0, localBilledUsd);
    const remainingUsd = Math.max(0, totalUsd - usedUsd);
    return {
      source: 'manual',
      fetchedAt: p.updatedAt,
      unlimited: false,
      currency: 'USD',
      totalUsd,
      usedUsd,
      remainingUsd,
      totalCny: totalUsd * rate,
      usedCny: usedUsd * rate,
      remainingCny: remainingUsd * rate,
      note: '基于手动初始额度减去本插件累计折算费用',
    };
  }

  return p.lastQuota;
}

export function sanitizeProviderForUi(p: RelayProvider, localBilledUsd = 0): UiRelayProvider {
  const allModels = dedupeModels([...p.manualModels, ...p.cachedModels]);
  let hasKey = false;
  let masked = '未配置';
  if (p.authMode === 'env') {
    const envName = (p.envKey ?? '').trim();
    const isSet = Boolean(envName && process.env[envName]?.trim());
    hasKey = isSet;
    masked = envName ? `env:${envName} (${isSet ? '已设置' : '未设置'})` : 'env:(未指定)';
  } else {
    hasKey = Boolean(p.apiKey?.trim());
    masked = hasKey ? maskSecret(p.apiKey) : '未配置';
  }

  return {
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    authMode: p.authMode,
    envKey: p.envKey,
    hasKey,
    maskedKey: masked,
    defaultModel: p.defaultModel,
    groupTag: p.groupTag,
    accountGroup: p.accountGroup,
    extraHeaders: maskExtraHeaders(p.extraHeaders),
    enabled: p.enabled,
    cachedModels: [...p.cachedModels],
    manualModels: [...p.manualModels],
    allModels,
    billingMode: p.billingMode ?? 'auto',
    billingMultiplier: positiveOrDefault(p.billingMultiplier, DEFAULT_BILLING_MULTIPLIER),
    usdToCnyRate: positiveOrDefault(p.usdToCnyRate, DEFAULT_USD_TO_CNY_RATE),
    quotaPerUsd: positiveOrDefault(p.quotaPerUsd, 500_000),
    manualQuotaUsd: p.manualQuotaUsd,
    modelPricing: p.modelPricing ? { ...p.modelPricing } : undefined,
    modelRoutes: p.modelRoutes ? { ...p.modelRoutes } : undefined,
    lastQuota: projectQuotaForProvider(p, localBilledUsd),
    lastTestAt: p.lastTestAt,
    lastLatencyMs: p.lastLatencyMs,
    lastStatus: p.lastStatus,
    lastError: p.lastError,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function sanitizeProviderForModel(p: RelayProvider, localBilledUsd = 0): ModelRelayProvider {
  const allModels = dedupeModels([...p.manualModels, ...p.cachedModels]);
  return {
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    defaultModel: p.defaultModel,
    groupTag: p.groupTag,
    accountGroup: p.accountGroup,
    enabled: p.enabled,
    modelCount: allModels.length,
    billingMultiplier: positiveOrDefault(p.billingMultiplier, DEFAULT_BILLING_MULTIPLIER),
    usdToCnyRate: positiveOrDefault(p.usdToCnyRate, DEFAULT_USD_TO_CNY_RATE),
    lastQuota: projectQuotaForProvider(p, localBilledUsd),
    lastStatus: p.lastStatus,
    lastLatencyMs: p.lastLatencyMs,
  };
}

export class RelayStore {
  private readonly dataDir: string;
  private readonly providersPath: string;
  private readonly publicCatalogPath: string;
  private readonly logsPath: string;
  private readonly usagePath: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.providersPath = path.join(dataDir, 'providers.json');
    this.publicCatalogPath = path.join(dataDir, 'public-catalog.json');
    this.logsPath = path.join(dataDir, 'logs.json');
    this.usagePath = path.join(dataDir, 'usage-stats.json');
    this.ensureDir();
    if (fs.existsSync(this.providersPath) && !fs.existsSync(this.publicCatalogPath)) {
      try {
        this.writePublicCatalog(this.readData());
      } catch {
        // Ignore backfill errors on startup
      }
    }
  }

  private ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
  }

  private atomicWriteJson(targetPath: string, data: unknown): void {
    this.ensureDir();
    const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const content = JSON.stringify(data, null, 2);
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, targetPath);
    fs.chmodSync(targetPath, 0o600);
  }

  private readData(): RelayStoreData {
    if (!fs.existsSync(this.providersPath)) {
      return { version: 1, providers: [], aliases: [] };
    }
    const raw = fs.readFileSync(this.providersPath, 'utf8').trim();
    if (!raw) {
      return { version: 1, providers: [], aliases: [] };
    }
    const parsed = JSON.parse(raw) as Partial<RelayStoreData>;
    return {
      version: 1,
      defaultProviderId: parsed.defaultProviderId,
      providers: Array.isArray(parsed.providers) ? parsed.providers : [],
      aliases: Array.isArray(parsed.aliases) ? parsed.aliases : [],
    };
  }

  private writePublicCatalog(data: RelayStoreData): void {
    const providers = data.providers
      .filter((p) => p.enabled !== false)
      .map((p) => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        defaultModel: p.defaultModel,
        groupTag: p.groupTag,
        models: dedupeModels([...p.manualModels, ...p.cachedModels]),
      }));
    const catalog = {
      version: 1,
      updatedAt: new Date().toISOString(),
      defaultProviderId: data.defaultProviderId,
      providers,
      aliases: data.aliases.map((a) => ({
        alias: a.alias,
        providerId: a.providerId,
        modelId: a.modelId,
        description: a.description,
      })),
    };
    this.atomicWriteJson(this.publicCatalogPath, catalog);
  }

  private writeData(data: RelayStoreData): void {
    this.atomicWriteJson(this.providersPath, data);
    this.writePublicCatalog(data);
  }

  private readLogs(): CallLogEntry[] {
    if (!fs.existsSync(this.logsPath)) return [];
    const raw = fs.readFileSync(this.logsPath, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  }

  private writeLogs(logs: CallLogEntry[]): void {
    this.atomicWriteJson(this.logsPath, logs.slice(0, MAX_LOGS));
  }

  private readUsageRaw(): StoredUsageStats {
    if (fs.existsSync(this.usagePath)) {
      const raw = fs.readFileSync(this.usagePath, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredUsageStats>;
        return {
          version: 1,
          total: parsed.total ? { ...emptyUsageBucket(), ...parsed.total } : emptyUsageBucket(),
          byDay: parsed.byDay && typeof parsed.byDay === 'object' ? parsed.byDay : {},
          byProvider: parsed.byProvider && typeof parsed.byProvider === 'object' ? parsed.byProvider : {},
          byModel: parsed.byModel && typeof parsed.byModel === 'object' ? parsed.byModel : {},
        };
      }
    }

    // Backfill from existing logs.json once when upgrading from v1.0.0
    const stats: StoredUsageStats = {
      version: 1,
      total: emptyUsageBucket(),
      byDay: {},
      byProvider: {},
      byModel: {},
    };
    const logs = this.readLogs();
    if (logs.length > 0) {
      const data = this.readData();
      const provMap = new Map(data.providers.map((p) => [p.id, p]));
      for (const log of logs) {
        if (log.source === 'test') continue;
        const p = provMap.get(log.providerId);
        const cost =
          log.billedUsd !== undefined && log.billedCny !== undefined
            ? {
                officialUsd: log.officialUsd ?? 0,
                billedUsd: log.billedUsd,
                billedCny: log.billedCny,
              }
            : calculateCost({
                modelId: log.modelId,
                promptTokens: log.promptTokens,
                completionTokens: log.completionTokens,
                totalTokens: log.totalTokens,
                billingMultiplier: p?.billingMultiplier,
                usdToCnyRate: p?.usdToCnyRate,
                customPricing: p?.modelPricing,
              });

        const inTok = log.promptTokens ?? 0;
        const outTok = log.completionTokens ?? 0;
        const totTok = log.totalTokens ?? inTok + outTok;

        const delta: UsageBucket = {
          requests: 1,
          successRequests: log.status === 'ok' ? 1 : 0,
          errorRequests: log.status === 'error' ? 1 : 0,
          promptTokens: inTok,
          completionTokens: outTok,
          totalTokens: totTok,
          officialUsd: cost.officialUsd,
          billedUsd: cost.billedUsd,
          billedCny: cost.billedCny,
        };
        this.applyDeltaToStats(stats, log.providerId, log.providerName, log.modelId, localDateKey(log.timestamp), delta);
      }
      this.writeUsageRaw(stats);
    }
    return stats;
  }

  private applyDeltaToStats(
    stats: StoredUsageStats,
    providerId: string,
    providerName: string,
    modelId: string,
    dayKey: string,
    delta: UsageBucket,
  ): void {
    addToBucket(stats.total, delta);

    if (!stats.byDay[dayKey]) stats.byDay[dayKey] = emptyUsageBucket();
    addToBucket(stats.byDay[dayKey], delta);

    // Prune older days beyond MAX_DAYS
    const dayKeys = Object.keys(stats.byDay).sort();
    while (dayKeys.length > MAX_DAYS) {
      const oldest = dayKeys.shift();
      if (oldest) delete stats.byDay[oldest];
    }

    if (!stats.byProvider[providerId]) stats.byProvider[providerId] = emptyUsageBucket();
    addToBucket(stats.byProvider[providerId], delta);

    const modelKey = `${providerId}::${modelId}`;
    if (!stats.byModel[modelKey]) {
      stats.byModel[modelKey] = {
        ...emptyUsageBucket(),
        providerId,
        providerName,
        modelId,
      };
    } else {
      stats.byModel[modelKey].providerName = providerName;
    }
    addToBucket(stats.byModel[modelKey], delta);
  }

  private writeUsageRaw(stats: StoredUsageStats): void {
    this.atomicWriteJson(this.usagePath, stats);
  }

  getUsageSnapshot(): UsageStatsSnapshot {
    const data = this.readData();
    const stats = this.readUsageRaw();
    const provMap = new Map(data.providers.map((p) => [p.id, p]));
    const todayDate = localDateKey();
    const today = stats.byDay[todayDate] ? { ...stats.byDay[todayDate] } : emptyUsageBucket();

    const byModel: ModelUsageBucket[] = Object.values(stats.byModel)
      .map((entry) => {
        const p = provMap.get(entry.providerId);
        const unitPrice = resolveModelPrice(entry.modelId, p?.modelPricing);
        return {
          ...entry,
          providerName: p?.name ?? entry.providerName,
          unitPrice,
        };
      })
      .sort((a, b) => b.billedUsd - a.billedUsd || b.totalTokens - a.totalTokens);

    return {
      total: { ...stats.total },
      today,
      todayDate,
      byDay: { ...stats.byDay },
      byProvider: { ...stats.byProvider },
      byModel,
    };
  }

  getStateForUi(): UiStateSnapshot {
    const data = this.readData();
    const logs = this.readLogs();
    const usage = this.getUsageSnapshot();
    return {
      defaultProviderId: data.defaultProviderId,
      providers: data.providers.map((p) =>
        sanitizeProviderForUi(p, usage.byProvider[p.id]?.billedUsd ?? 0),
      ),
      aliases: [...data.aliases],
      logs,
      usage,
    };
  }

  getStateForModel(): ModelStateSnapshot {
    const data = this.readData();
    const usage = this.getUsageSnapshot();
    return {
      defaultProviderId: data.defaultProviderId,
      providers: data.providers
        .filter((p) => p.enabled)
        .map((p) => sanitizeProviderForModel(p, usage.byProvider[p.id]?.billedUsd ?? 0)),
      aliases: [...data.aliases],
    };
  }

  getProviderRaw(id: string): RelayProvider | undefined {
    const data = this.readData();
    return data.providers.find((p) => p.id === id);
  }

  getProviderBilledUsd(id: string): number {
    const stats = this.readUsageRaw();
    return stats.byProvider[id]?.billedUsd ?? 0;
  }

  getModelsForProvider(id: string): string[] {
    const provider = this.getProviderRaw(id);
    if (!provider) return [];
    return dedupeModels([...provider.manualModels, ...provider.cachedModels]);
  }

  saveProvider(input: SaveProviderInput): UiStateSnapshot {
    const data = this.readData();
    const now = new Date().toISOString();

    const name = input.name.trim();
    if (!name) throw new Error('中转站名称不能为空');

    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error('Base URL 必须以 http:// 或 https:// 开头');
    }

    let id = input.id?.trim().toLowerCase() ?? '';
    if (!id) {
      id = slugifyName(name);
      while (data.providers.some((p) => p.id === id)) {
        id = `${slugifyName(name).slice(0, 32)}-${crypto.randomBytes(2).toString('hex')}`;
      }
    } else if (!ID_PATTERN.test(id)) {
      throw new Error('ID 仅允许小写字母、数字、连字符(-)和下划线(_)，且须以字母或数字开头');
    }

    const existingIdx = data.providers.findIndex((p) => p.id === id);
    const existing = existingIdx >= 0 ? data.providers[existingIdx] : undefined;

    const authMode = input.authMode;
    let apiKey = existing?.apiKey;
    let envKey = existing?.envKey;

    if (authMode === 'inline') {
      const incomingKey = input.apiKey?.trim();
      if (incomingKey) {
        apiKey = incomingKey;
      } else if (!existing?.apiKey) {
        throw new Error('请输入 API Key，或切换为环境变量模式');
      }
      envKey = undefined;
    } else {
      const incomingEnv = input.envKey?.trim();
      if (!incomingEnv) {
        throw new Error('环境变量模式下必须填写环境变量名（例如 MY_RELAY_KEY）');
      }
      envKey = incomingEnv;
      apiKey = undefined;
    }

    const manualModels =
      input.manualModels !== undefined
        ? dedupeModels(input.manualModels)
        : existing?.manualModels ?? [];

    let manualQuotaUsd = existing?.manualQuotaUsd;
    if (input.manualQuotaUsd === null) {
      manualQuotaUsd = undefined;
    } else if (
      typeof input.manualQuotaUsd === 'number' &&
      Number.isFinite(input.manualQuotaUsd) &&
      input.manualQuotaUsd >= 0
    ) {
      manualQuotaUsd = input.manualQuotaUsd;
    }

    const groupTag =
      input.groupTag === undefined ? existing?.groupTag : input.groupTag?.trim() || undefined;
    const accountGroup =
      input.accountGroup === undefined ? existing?.accountGroup : input.accountGroup?.trim() || undefined;

    const nextProvider: RelayProvider = {
      id,
      name,
      protocol: input.protocol,
      baseUrl,
      authMode,
      apiKey,
      envKey,
      defaultModel: input.defaultModel?.trim() || undefined,
      groupTag,
      accountGroup,
      extraHeaders:
        input.extraHeaders !== undefined
          ? mergeExtraHeaders(input.extraHeaders, existing?.extraHeaders)
          : existing?.extraHeaders,
      enabled: input.enabled ?? existing?.enabled ?? true,
      cachedModels: existing?.cachedModels ?? [],
      manualModels,
      billingMode: input.billingMode ?? existing?.billingMode ?? 'auto',
      billingMultiplier: positiveOrDefault(
        input.billingMultiplier ?? existing?.billingMultiplier,
        DEFAULT_BILLING_MULTIPLIER,
      ),
      usdToCnyRate: positiveOrDefault(
        input.usdToCnyRate ?? existing?.usdToCnyRate,
        DEFAULT_USD_TO_CNY_RATE,
      ),
      quotaPerUsd: positiveOrDefault(input.quotaPerUsd ?? existing?.quotaPerUsd, 500_000),
      manualQuotaUsd,
      modelPricing: input.modelPricing ?? existing?.modelPricing,
      modelRoutes: input.modelRoutes ?? existing?.modelRoutes,
      lastQuota: existing?.lastQuota,
      lastTestAt: existing?.lastTestAt,
      lastLatencyMs: existing?.lastLatencyMs,
      lastStatus: existing?.lastStatus,
      lastError: existing?.lastError,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      data.providers[existingIdx] = nextProvider;
    } else {
      data.providers.push(nextProvider);
    }

    if (input.setAsDefault || !data.defaultProviderId) {
      data.defaultProviderId = nextProvider.id;
    }

    this.writeData(data);
    return this.getStateForUi();
  }

  deleteProvider(id: string): UiStateSnapshot {
    const data = this.readData();
    const before = data.providers.length;
    data.providers = data.providers.filter((p) => p.id !== id);
    if (data.providers.length === before) {
      throw new Error(`未找到中转站: ${id}`);
    }
    data.aliases = data.aliases.filter((a) => a.providerId !== id);
    if (data.defaultProviderId === id) {
      data.defaultProviderId = data.providers.find((p) => p.enabled)?.id ?? data.providers[0]?.id;
    }
    this.writeData(data);
    return this.getStateForUi();
  }

  setDefaultProvider(id: string): UiStateSnapshot {
    const data = this.readData();
    const target = data.providers.find((p) => p.id === id);
    if (!target) throw new Error(`未找到中转站: ${id}`);
    if (!target.enabled) throw new Error(`中转站 "${target.name}" 当前已禁用，请先启用后再设为默认`);
    data.defaultProviderId = id;
    this.writeData(data);
    return this.getStateForUi();
  }

  addManualModels(providerId: string, models: string[]): UiStateSnapshot {
    const data = this.readData();
    const provider = data.providers.find((p) => p.id === providerId);
    if (!provider) throw new Error(`未找到中转站: ${providerId}`);
    provider.manualModels = dedupeModels([...provider.manualModels, ...models]);
    provider.updatedAt = new Date().toISOString();
    this.writeData(data);
    return this.getStateForUi();
  }

  updateProviderTestResult(
    id: string,
    result: {
      status: 'ok' | 'error';
      latencyMs: number;
      error?: string;
      cachedModels?: string[];
      modelRoutes?: Record<string, ModelRoute>;
      discoveredPricing?: Record<string, ModelPrice>;
    },
  ): UiStateSnapshot {
    const data = this.readData();
    const provider = data.providers.find((p) => p.id === id);
    if (!provider) throw new Error(`未找到中转站: ${id}`);
    provider.lastTestAt = new Date().toISOString();
    provider.lastLatencyMs = result.latencyMs;
    provider.lastStatus = result.status;
    provider.lastError = result.error;
    if (result.cachedModels) {
      provider.cachedModels = dedupeModels(result.cachedModels);
      if (!provider.defaultModel && provider.cachedModels.length > 0) {
        provider.defaultModel = provider.cachedModels[0];
      }
    }
    if (result.modelRoutes && Object.keys(result.modelRoutes).length > 0) {
      provider.modelRoutes = result.modelRoutes;
    }
    if (result.discoveredPricing && Object.keys(result.discoveredPricing).length > 0) {
      provider.modelPricing = {
        ...result.discoveredPricing,
        ...(provider.modelPricing ?? {}),
      };
    }
    provider.updatedAt = new Date().toISOString();
    this.writeData(data);
    return this.getStateForUi();
  }

  updateProviderQuota(id: string, quota: QuotaSnapshot): UiStateSnapshot {
    const data = this.readData();
    const provider = data.providers.find((p) => p.id === id);
    if (!provider) throw new Error(`未找到中转站: ${id}`);
    provider.lastQuota = quota;
    provider.updatedAt = new Date().toISOString();
    this.writeData(data);
    return this.getStateForUi();
  }

  saveModelPricing(providerId: string, modelId: string, price: ModelPrice): UiStateSnapshot {
    const data = this.readData();
    const provider = data.providers.find((p) => p.id === providerId);
    if (!provider) throw new Error(`未找到中转站: ${providerId}`);
    if (
      !Number.isFinite(price.inputPerMillion) ||
      price.inputPerMillion < 0 ||
      !Number.isFinite(price.outputPerMillion) ||
      price.outputPerMillion < 0
    ) {
      throw new Error('单价必须为大于等于 0 的数字');
    }
    if (!provider.modelPricing) provider.modelPricing = {};
    provider.modelPricing[modelId.trim()] = {
      inputPerMillion: price.inputPerMillion,
      outputPerMillion: price.outputPerMillion,
    };
    provider.updatedAt = new Date().toISOString();
    this.writeData(data);
    return this.getStateForUi();
  }

  deleteModelPricing(providerId: string, modelId: string): UiStateSnapshot {
    const data = this.readData();
    const provider = data.providers.find((p) => p.id === providerId);
    if (!provider) throw new Error(`未找到中转站: ${providerId}`);
    if (provider.modelPricing) {
      delete provider.modelPricing[modelId.trim()];
    }
    provider.updatedAt = new Date().toISOString();
    this.writeData(data);
    return this.getStateForUi();
  }

  saveAlias(aliasInput: ModelAlias): UiStateSnapshot {
    const data = this.readData();
    const alias = aliasInput.alias.trim();
    const providerId = aliasInput.providerId.trim();
    const modelId = aliasInput.modelId.trim();
    if (!alias) throw new Error('别名不能为空');
    if (!modelId) throw new Error('模型 ID 不能为空');
    const provider = data.providers.find((p) => p.id === providerId);
    if (!provider) throw new Error(`中转站不存在: ${providerId}`);

    const idx = data.aliases.findIndex((a) => a.alias.toLowerCase() === alias.toLowerCase());
    const entry: ModelAlias = {
      alias,
      providerId,
      modelId,
      description: aliasInput.description?.trim() || undefined,
    };
    if (idx >= 0) {
      data.aliases[idx] = entry;
    } else {
      data.aliases.push(entry);
    }
    this.writeData(data);
    return this.getStateForUi();
  }

  deleteAlias(alias: string): UiStateSnapshot {
    const data = this.readData();
    const before = data.aliases.length;
    data.aliases = data.aliases.filter((a) => a.alias.toLowerCase() !== alias.trim().toLowerCase());
    if (data.aliases.length === before) {
      throw new Error(`未找到别名: ${alias}`);
    }
    this.writeData(data);
    return this.getStateForUi();
  }

  appendLog(entry: Omit<CallLogEntry, 'id' | 'timestamp'>): CallLogEntry {
    const logs = this.readLogs();
    const full: CallLogEntry = {
      ...entry,
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
    };
    const next = [full, ...logs].slice(0, MAX_LOGS);
    this.writeLogs(next);
    return full;
  }

  recordCallAndLog(entry: Omit<CallLogEntry, 'id' | 'timestamp' | 'officialUsd' | 'billedUsd' | 'billedCny' | 'priced' | 'estimatedSplit'>): CallLogEntry {
    const provider = this.getProviderRaw(entry.providerId);
    const inTok = entry.promptTokens ?? 0;
    const outTok = entry.completionTokens ?? 0;
    const totTok = entry.totalTokens ?? inTok + outTok;

    const cost = calculateCost({
      modelId: entry.modelId,
      promptTokens: inTok,
      completionTokens: outTok,
      totalTokens: totTok,
      billingMultiplier: provider?.billingMultiplier,
      usdToCnyRate: provider?.usdToCnyRate,
      customPricing: provider?.modelPricing,
    });

    const full = this.appendLog({
      ...entry,
      totalTokens: totTok > 0 ? totTok : entry.totalTokens,
      officialUsd: cost.priced ? cost.officialUsd : undefined,
      billedUsd: cost.priced ? cost.billedUsd : undefined,
      billedCny: cost.priced ? cost.billedCny : undefined,
      priced: cost.priced,
      estimatedSplit: cost.estimatedSplit,
    });

    if (entry.source !== 'test') {
      const stats = this.readUsageRaw();
      this.applyDeltaToStats(
        stats,
        entry.providerId,
        entry.providerName,
        entry.modelId,
        localDateKey(full.timestamp),
        {
          requests: 1,
          successRequests: entry.status === 'ok' ? 1 : 0,
          errorRequests: entry.status === 'error' ? 1 : 0,
          promptTokens: inTok,
          completionTokens: outTok,
          totalTokens: totTok,
          officialUsd: cost.officialUsd,
          billedUsd: cost.billedUsd,
          billedCny: cost.billedCny,
        },
      );
      this.writeUsageRaw(stats);
    }

    return full;
  }

  clearLogs(): UiStateSnapshot {
    this.writeLogs([]);
    return this.getStateForUi();
  }

  resetUsageStats(providerId?: string): UiStateSnapshot {
    if (!providerId) {
      this.writeUsageRaw({
        version: 1,
        total: emptyUsageBucket(),
        byDay: {},
        byProvider: {},
        byModel: {},
      });
      return this.getStateForUi();
    }

    const stats = this.readUsageRaw();
    const provBucket = stats.byProvider[providerId];
    if (provBucket) {
      stats.total.requests = Math.max(0, stats.total.requests - provBucket.requests);
      stats.total.successRequests = Math.max(0, stats.total.successRequests - provBucket.successRequests);
      stats.total.errorRequests = Math.max(0, stats.total.errorRequests - provBucket.errorRequests);
      stats.total.promptTokens = Math.max(0, stats.total.promptTokens - provBucket.promptTokens);
      stats.total.completionTokens = Math.max(0, stats.total.completionTokens - provBucket.completionTokens);
      stats.total.totalTokens = Math.max(0, stats.total.totalTokens - provBucket.totalTokens);
      stats.total.officialUsd = Math.max(0, stats.total.officialUsd - provBucket.officialUsd);
      stats.total.billedUsd = Math.max(0, stats.total.billedUsd - provBucket.billedUsd);
      stats.total.billedCny = Math.max(0, stats.total.billedCny - provBucket.billedCny);
      delete stats.byProvider[providerId];
    }
    for (const k of Object.keys(stats.byModel)) {
      if (stats.byModel[k]?.providerId === providerId) {
        delete stats.byModel[k];
      }
    }
    this.writeUsageRaw(stats);
    return this.getStateForUi();
  }

  resolveTarget(opts: { provider?: string; model?: string }): {
    provider: RelayProvider;
    modelId: string;
  } {
    const data = this.readData();
    const enabledProviders = data.providers.filter((p) => p.enabled);
    if (enabledProviders.length === 0) {
      throw new Error('当前没有已启用的 API 中转站，请先打开「API中转站」面板添加并启用中转站');
    }

    const reqProvider = opts.provider?.trim();
    const reqModel = opts.model?.trim();

    if (reqModel && !reqProvider) {
      const aliasHit = data.aliases.find((a) => a.alias.toLowerCase() === reqModel.toLowerCase());
      if (aliasHit) {
        const p = data.providers.find((item) => item.id === aliasHit.providerId);
        if (!p) throw new Error(`别名 "${reqModel}" 指向的中转站 "${aliasHit.providerId}" 不存在`);
        if (!p.enabled) throw new Error(`别名 "${reqModel}" 指向的中转站 "${p.name}" 当前已禁用`);
        return { provider: p, modelId: aliasHit.modelId };
      }

      const slashIdx = reqModel.indexOf('/');
      if (slashIdx > 0) {
        const maybeProviderId = reqModel.slice(0, slashIdx);
        const maybeModelId = reqModel.slice(slashIdx + 1);
        const matched = data.providers.find(
          (item) => item.id.toLowerCase() === maybeProviderId.toLowerCase(),
        );
        if (matched) {
          if (!matched.enabled) throw new Error(`中转站 "${matched.name}" 当前已禁用`);
          if (!maybeModelId) throw new Error(`模型名称不能为空: "${reqModel}"`);
          return { provider: matched, modelId: maybeModelId };
        }
      }
    }

    let provider: RelayProvider | undefined;
    if (reqProvider) {
      provider = data.providers.find(
        (p) =>
          p.id.toLowerCase() === reqProvider.toLowerCase() ||
          p.name.toLowerCase() === reqProvider.toLowerCase(),
      );
      if (!provider) {
        throw new Error(`未找到名为 "${reqProvider}" 的中转站，请先调用 relay_list_providers 查看可用列表`);
      }
      if (!provider.enabled) {
        throw new Error(`中转站 "${provider.name}" 当前已禁用`);
      }
    } else {
      provider =
        enabledProviders.find((p) => p.id === data.defaultProviderId) ?? enabledProviders[0];
    }

    let resolvedModel = reqModel;
    if (resolvedModel) {
      const scopedAlias = data.aliases.find(
        (a) =>
          a.providerId === provider.id &&
          a.alias.toLowerCase() === resolvedModel!.toLowerCase(),
      );
      if (scopedAlias) {
        resolvedModel = scopedAlias.modelId;
      }
    } else {
      resolvedModel = provider.defaultModel;
    }

    if (!resolvedModel) {
      throw new Error(
        `中转站 "${provider.name}" 未配置默认模型，且本次调用未传入 model 参数`,
      );
    }

    return { provider, modelId: resolvedModel };
  }

  resolveApiKey(provider: RelayProvider): string {
    if (provider.authMode === 'env') {
      const envName = (provider.envKey ?? '').trim();
      if (!envName) {
        throw new Error(`中转站 "${provider.name}" 未设置环境变量名称`);
      }
      const val = process.env[envName]?.trim();
      if (!val) {
        throw new Error(
          `中转站 "${provider.name}" 依赖环境变量 ${envName}，但当前进程未读取到该变量`,
        );
      }
      return val;
    }

    const key = (provider.apiKey ?? '').trim();
    if (!key) {
      throw new Error(`中转站 "${provider.name}" 未配置 API Key`);
    }
    return key;
  }
}
