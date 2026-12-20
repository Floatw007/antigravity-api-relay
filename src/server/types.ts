export type ProtocolType = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';

export type AuthMode = 'inline' | 'env';

export type BillingMode =
  | 'auto'
  | 'openai-billing'
  | 'new-api'
  | 'openrouter'
  | 'deepseek'
  | 'sub2api'
  | 'manual';

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ModelRoute {
  protocol: ProtocolType;
  baseUrl?: string;
}

export interface ResolvedModelPrice extends ModelPrice {
  source: 'custom' | 'builtin';
}

export interface QuotaSnapshot {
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

export interface RelayProvider {
  id: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  authMode: AuthMode;
  apiKey?: string;
  envKey?: string;
  defaultModel?: string;
  groupTag?: string;
  accountGroup?: string;
  extraHeaders?: Record<string, string>;
  enabled: boolean;
  cachedModels: string[];
  manualModels: string[];
  billingMode?: BillingMode;
  billingMultiplier?: number;
  usdToCnyRate?: number;
  quotaPerUsd?: number;
  manualQuotaUsd?: number;
  modelPricing?: Record<string, ModelPrice>;
  modelRoutes?: Record<string, ModelRoute>;
  lastQuota?: QuotaSnapshot;
  lastTestAt?: string;
  lastLatencyMs?: number;
  lastStatus?: 'ok' | 'error';
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UiRelayProvider {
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
  modelRoutes?: Record<string, ModelRoute>;
  lastQuota?: QuotaSnapshot;
  lastTestAt?: string;
  lastLatencyMs?: number;
  lastStatus?: 'ok' | 'error';
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ModelRelayProvider {
  id: string;
  name: string;
  protocol: ProtocolType;
  defaultModel?: string;
  groupTag?: string;
  accountGroup?: string;
  enabled: boolean;
  modelCount: number;
  billingMultiplier: number;
  usdToCnyRate: number;
  lastQuota?: QuotaSnapshot;
  lastStatus?: 'ok' | 'error';
  lastLatencyMs?: number;
}

export interface ModelAlias {
  alias: string;
  providerId: string;
  modelId: string;
  description?: string;
}

export interface CallLogEntry {
  id: string;
  timestamp: string;
  source: 'agent' | 'cli' | 'playground' | 'test';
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
  estimatedSplit?: boolean;
  error?: string;
}

export interface UsageBucket {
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

export interface ModelUsageBucket extends UsageBucket {
  providerId: string;
  providerName: string;
  modelId: string;
  unitPrice?: ResolvedModelPrice;
}

export interface UsageStatsSnapshot {
  total: UsageBucket;
  today: UsageBucket;
  todayDate: string;
  byDay: Record<string, UsageBucket>;
  byProvider: Record<string, UsageBucket>;
  byModel: ModelUsageBucket[];
}

export interface RelayStoreData {
  version: 1;
  defaultProviderId?: string;
  providers: RelayProvider[];
  aliases: ModelAlias[];
}

export interface SaveProviderInput {
  id?: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  authMode: AuthMode;
  apiKey?: string;
  envKey?: string;
  defaultModel?: string;
  groupTag?: string | null;
  accountGroup?: string | null;
  extraHeaders?: Record<string, string>;
  enabled?: boolean;
  manualModels?: string[];
  setAsDefault?: boolean;
  billingMode?: BillingMode;
  billingMultiplier?: number;
  usdToCnyRate?: number;
  quotaPerUsd?: number;
  manualQuotaUsd?: number | null;
  modelPricing?: Record<string, ModelPrice>;
  modelRoutes?: Record<string, ModelRoute>;
}

export interface UiStateSnapshot {
  defaultProviderId?: string;
  providers: UiRelayProvider[];
  aliases: ModelAlias[];
  logs: CallLogEntry[];
  usage: UsageStatsSnapshot;
}

export interface ModelStateSnapshot {
  defaultProviderId?: string;
  providers: ModelRelayProvider[];
  aliases: ModelAlias[];
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface UsageStats {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatResponse {
  text: string;
  latencyMs: number;
  usage: UsageStats;
}

export type ReasoningEffort = 'auto' | 'off' | 'low' | 'medium' | 'high';


