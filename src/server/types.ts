export type ProtocolType = 'openai-chat' | 'openai-responses' | 'anthropic' | 'gemini';

export type AuthMode = 'inline' | 'env';

export interface RelayProvider {
  id: string;
  name: string;
  protocol: ProtocolType;
  baseUrl: string;
  authMode: AuthMode;
  apiKey?: string;
  envKey?: string;
  defaultModel?: string;
  extraHeaders?: Record<string, string>;
  enabled: boolean;
  cachedModels: string[];
  manualModels: string[];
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
  extraHeaders?: Record<string, string>;
  enabled: boolean;
  cachedModels: string[];
  manualModels: string[];
  allModels: string[];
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
  enabled: boolean;
  modelCount: number;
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
  extraHeaders?: Record<string, string>;
  enabled?: boolean;
  manualModels?: string[];
  setAsDefault?: boolean;
}

export interface UiStateSnapshot {
  defaultProviderId?: string;
  providers: UiRelayProvider[];
  aliases: ModelAlias[];
  logs: CallLogEntry[];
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
