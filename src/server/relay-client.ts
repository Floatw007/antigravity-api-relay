import type { ChatMessage, ChatResponse, RelayProvider, UsageStats } from './types.js';

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function buildEndpointUrl(baseUrl: string, suffix: string): string {
  const base = normalizeBaseUrl(baseUrl);
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  // Avoid duplicate /v1/v1 or /v1beta/v1beta
  for (const versionPrefix of ['/v1beta', '/v1']) {
    if (base.endsWith(versionPrefix) && cleanSuffix.startsWith(`${versionPrefix}/`)) {
      return `${base}${cleanSuffix.slice(versionPrefix.length)}`;
    }
  }
  return `${base}${cleanSuffix}`;
}

function buildHeaders(
  provider: RelayProvider,
  baseHeaders: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...baseHeaders };
  if (provider.extraHeaders) {
    for (const [k, v] of Object.entries(provider.extraHeaders)) {
      if (k.trim() && v.trim()) {
        merged[k.trim()] = v.trim();
      }
    }
  }
  return merged;
}

function formatHttpError(status: number, bodyText: string, apiKey: string): string {
  let clean = bodyText.trim();
  try {
    const parsed = JSON.parse(clean);
    const msg =
      parsed?.error?.message ??
      parsed?.message ??
      parsed?.detail ??
      (typeof parsed?.error === 'string' ? parsed.error : undefined);
    if (msg) clean = String(msg);
  } catch {
    // keep raw text
  }
  if (apiKey) {
    clean = clean.split(apiKey).join('[REDACTED]');
  }
  if (clean.length > 500) {
    clean = `${clean.slice(0, 500)}...`;
  }
  const hint =
    status === 401 || status === 403
      ? '（鉴权失败，请检查 API Key 或权限）'
      : status === 404
        ? '（接口路径或模型不存在，请检查 Base URL 是否需要 /v1 后缀及协议类型）'
        : status === 429
          ? '（触发限流或额度不足）'
          : '';
  return `HTTP ${status}${hint}${clean ? `: ${clean}` : ''}`;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  apiKey: string,
  timeoutMs: number,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(formatHttpError(response.status, text, apiKey));
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`服务端返回了非 JSON 响应: ${text.slice(0, 200)}`);
  }
}

export async function listRemoteModels(
  provider: RelayProvider,
  apiKey: string,
  timeoutMs = 20_000,
): Promise<{ models: string[]; latencyMs: number }> {
  const started = Date.now();
  const base = normalizeBaseUrl(provider.baseUrl);

  let urlCandidates: string[] = [];
  let headers: Record<string, string> = {};

  if (provider.protocol === 'gemini') {
    headers = buildHeaders(provider, {
      'x-goog-api-key': apiKey,
    });
    urlCandidates = [buildEndpointUrl(base, '/v1beta/models')];
  } else if (provider.protocol === 'anthropic') {
    headers = buildHeaders(provider, {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    });
    urlCandidates = [buildEndpointUrl(base, '/models')];
    if (!base.endsWith('/v1')) {
      urlCandidates.push(buildEndpointUrl(base, '/v1/models'));
    }
  } else {
    headers = buildHeaders(provider, {
      Authorization: `Bearer ${apiKey}`,
    });
    urlCandidates = [buildEndpointUrl(base, '/models')];
    if (!base.endsWith('/v1')) {
      urlCandidates.push(buildEndpointUrl(base, '/v1/models'));
    }
  }

  let lastError: unknown;
  for (const url of urlCandidates) {
    try {
      const json = (await fetchJson(url, { method: 'GET', headers }, apiKey, timeoutMs)) as {
        data?: Array<{ id?: string }>;
        models?: Array<{ id?: string; name?: string }>;
      };
      const items: string[] = [];
      if (Array.isArray(json.data)) {
        for (const entry of json.data) {
          if (entry?.id) items.push(String(entry.id));
        }
      }
      if (Array.isArray(json.models)) {
        for (const entry of json.models) {
          const raw = entry?.id ?? entry?.name;
          if (raw) {
            items.push(String(raw).replace(/^models\//, ''));
          }
        }
      }
      const unique = Array.from(new Set(items)).sort((a, b) => a.localeCompare(b));
      return { models: unique, latencyMs: Date.now() - started };
    } catch (err) {
      lastError = err;
      // Only retry fallback path on 404
      if (!(err instanceof Error) || !err.message.startsWith('HTTP 404')) {
        throw err;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('拉取模型列表失败');
}

function extractOpenAiContent(content: unknown, reasoning?: unknown): string {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .join('');
  }
  const reasoningText = typeof reasoning === 'string' ? reasoning.trim() : '';
  if (!text.trim() && reasoningText) {
    return reasoningText;
  }
  return text;
}

export async function sendChatRequest(
  provider: RelayProvider,
  apiKey: string,
  params: {
    modelId: string;
    messages: ChatMessage[];
    temperature?: number;
    maxTokens?: number;
    timeoutMs?: number;
  },
): Promise<ChatResponse> {
  const started = Date.now();
  const timeoutMs = params.timeoutMs ?? 120_000;
  const base = normalizeBaseUrl(provider.baseUrl);

  if (provider.protocol === 'openai-chat') {
    const url = buildEndpointUrl(base, '/chat/completions');
    const headers = buildHeaders(provider, {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    });
    const body: Record<string, unknown> = {
      model: params.modelId,
      messages: params.messages,
      stream: false,
    };
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;

    const json = (await fetchJson(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      apiKey,
      timeoutMs,
    )) as {
      choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };

    const msg = json.choices?.[0]?.message;
    const text = extractOpenAiContent(msg?.content, msg?.reasoning_content);
    const usage: UsageStats = {
      promptTokens: json.usage?.prompt_tokens,
      completionTokens: json.usage?.completion_tokens,
      totalTokens: json.usage?.total_tokens,
    };
    return { text, latencyMs: Date.now() - started, usage };
  }

  if (provider.protocol === 'openai-responses') {
    const url = buildEndpointUrl(base, '/responses');
    const headers = buildHeaders(provider, {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    });
    const systemParts = params.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter(Boolean);
    const inputMessages = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));

    const body: Record<string, unknown> = {
      model: params.modelId,
      input: inputMessages,
    };
    if (systemParts.length > 0) body.instructions = systemParts.join('\n\n');
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.maxTokens !== undefined) body.max_output_tokens = params.maxTokens;

    const json = (await fetchJson(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      apiKey,
      timeoutMs,
    )) as {
      output_text?: string;
      output?: Array<{
        type?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    };

    let text = typeof json.output_text === 'string' ? json.output_text : '';
    if (!text && Array.isArray(json.output)) {
      const chunks: string[] = [];
      for (const item of json.output) {
        if (Array.isArray(item.content)) {
          for (const block of item.content) {
            if (block.text) chunks.push(block.text);
          }
        }
      }
      text = chunks.join('\n');
    }

    const usage: UsageStats = {
      promptTokens: json.usage?.input_tokens,
      completionTokens: json.usage?.output_tokens,
      totalTokens: json.usage?.total_tokens,
    };
    return { text, latencyMs: Date.now() - started, usage };
  }

  if (provider.protocol === 'anthropic') {
    const url = buildEndpointUrl(base, '/messages');
    const headers = buildHeaders(provider, {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    });
    const systemParts = params.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter(Boolean);
    const messages = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));

    const body: Record<string, unknown> = {
      model: params.modelId,
      max_tokens: params.maxTokens ?? 4096,
      messages,
    };
    if (systemParts.length > 0) body.system = systemParts.join('\n\n');
    if (params.temperature !== undefined) body.temperature = params.temperature;

    const json = (await fetchJson(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      apiKey,
      timeoutMs,
    )) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const text = Array.isArray(json.content)
      ? json.content
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text!)
          .join('\n')
      : '';
    const promptTokens = json.usage?.input_tokens;
    const completionTokens = json.usage?.output_tokens;
    const usage: UsageStats = {
      promptTokens,
      completionTokens,
      totalTokens:
        promptTokens !== undefined && completionTokens !== undefined
          ? promptTokens + completionTokens
          : undefined,
    };
    return { text, latencyMs: Date.now() - started, usage };
  }

  // Gemini native protocol
  const cleanModel = params.modelId.replace(/^models\//, '');
  const url = buildEndpointUrl(base, `/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`);
  const headers = buildHeaders(provider, {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
  });

  const systemParts = params.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .filter(Boolean);
  const contents = params.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  const body: Record<string, unknown> = { contents };
  if (systemParts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  if (params.temperature !== undefined || params.maxTokens !== undefined) {
    const generationConfig: Record<string, unknown> = {};
    if (params.temperature !== undefined) generationConfig.temperature = params.temperature;
    if (params.maxTokens !== undefined) generationConfig.maxOutputTokens = params.maxTokens;
    body.generationConfig = generationConfig;
  }

  const json = (await fetchJson(
    url,
    { method: 'POST', headers, body: JSON.stringify(body) },
    apiKey,
    timeoutMs,
  )) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
    };
  };

  const parts = json.candidates?.[0]?.content?.parts;
  const text = Array.isArray(parts) ? parts.map((p) => p.text ?? '').join('') : '';
  const usage: UsageStats = {
    promptTokens: json.usageMetadata?.promptTokenCount,
    completionTokens: json.usageMetadata?.candidatesTokenCount,
    totalTokens: json.usageMetadata?.totalTokenCount,
  };
  return { text, latencyMs: Date.now() - started, usage };
}
