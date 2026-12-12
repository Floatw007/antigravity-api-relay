import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  CallLogEntry,
  ModelAlias,
  ModelRelayProvider,
  ModelStateSnapshot,
  RelayProvider,
  RelayStoreData,
  SaveProviderInput,
  UiRelayProvider,
  UiStateSnapshot,
} from './types.js';

const MAX_LOGS = 100;
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SENSITIVE_HEADER_RE = /auth|key|token|secret/i;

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
    // Preserve original secret header value if UI submitted the masked placeholder unchanged
    if (existing && SENSITIVE_HEADER_RE.test(key) && val.includes('••••') && existing[key]) {
      cleaned[key] = existing[key];
    } else if (val) {
      cleaned[key] = val;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function sanitizeProviderForUi(p: RelayProvider): UiRelayProvider {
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
    extraHeaders: maskExtraHeaders(p.extraHeaders),
    enabled: p.enabled,
    cachedModels: [...p.cachedModels],
    manualModels: [...p.manualModels],
    allModels,
    lastTestAt: p.lastTestAt,
    lastLatencyMs: p.lastLatencyMs,
    lastStatus: p.lastStatus,
    lastError: p.lastError,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

export function sanitizeProviderForModel(p: RelayProvider): ModelRelayProvider {
  const allModels = dedupeModels([...p.manualModels, ...p.cachedModels]);
  return {
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    defaultModel: p.defaultModel,
    enabled: p.enabled,
    modelCount: allModels.length,
    lastStatus: p.lastStatus,
    lastLatencyMs: p.lastLatencyMs,
  };
}

export class RelayStore {
  private readonly dataDir: string;
  private readonly providersPath: string;
  private readonly logsPath: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.providersPath = path.join(dataDir, 'providers.json');
    this.logsPath = path.join(dataDir, 'logs.json');
    this.ensureDir();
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

  private writeData(data: RelayStoreData): void {
    this.atomicWriteJson(this.providersPath, data);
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

  getStateForUi(): UiStateSnapshot {
    const data = this.readData();
    const logs = this.readLogs();
    return {
      defaultProviderId: data.defaultProviderId,
      providers: data.providers.map(sanitizeProviderForUi),
      aliases: [...data.aliases],
      logs,
    };
  }

  getStateForModel(): ModelStateSnapshot {
    const data = this.readData();
    return {
      defaultProviderId: data.defaultProviderId,
      providers: data.providers.filter((p) => p.enabled).map(sanitizeProviderForModel),
      aliases: [...data.aliases],
    };
  }

  getProviderRaw(id: string): RelayProvider | undefined {
    const data = this.readData();
    return data.providers.find((p) => p.id === id);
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

    const nextProvider: RelayProvider = {
      id,
      name,
      protocol: input.protocol,
      baseUrl,
      authMode,
      apiKey,
      envKey,
      defaultModel: input.defaultModel?.trim() || undefined,
      extraHeaders:
        input.extraHeaders !== undefined
          ? mergeExtraHeaders(input.extraHeaders, existing?.extraHeaders)
          : existing?.extraHeaders,
      enabled: input.enabled ?? existing?.enabled ?? true,
      cachedModels: existing?.cachedModels ?? [],
      manualModels,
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
    result: { status: 'ok' | 'error'; latencyMs: number; error?: string; cachedModels?: string[] },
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

  clearLogs(): UiStateSnapshot {
    this.writeLogs([]);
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

    // 1. Check alias match when provider is not explicitly pinning another station
    if (reqModel && !reqProvider) {
      const aliasHit = data.aliases.find((a) => a.alias.toLowerCase() === reqModel.toLowerCase());
      if (aliasHit) {
        const p = data.providers.find((item) => item.id === aliasHit.providerId);
        if (!p) throw new Error(`别名 "${reqModel}" 指向的中转站 "${aliasHit.providerId}" 不存在`);
        if (!p.enabled) throw new Error(`别名 "${reqModel}" 指向的中转站 "${p.name}" 当前已禁用`);
        return { provider: p, modelId: aliasHit.modelId };
      }

      // 2. Check "<providerId>/<modelId>" prefix only when prefix matches a configured provider ID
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

    // 3. Explicit provider (match by id or name) or default provider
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

    // Check alias if provider was explicitly passed alongside alias name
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
