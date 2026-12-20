import type {
  ChatMessage,
  ChatResponse,
  ModelPrice,
  ModelRoute,
  ProtocolType,
  ReasoningEffort,
  RelayProvider,
  UsageStats,
} from './types.js';

export const RELAY_USER_AGENT = 'antigravity-api-relay/1.6.1';

export function isOpenCodeGoUrl(url: string): boolean {
  return url.toLowerCase().includes('opencode.ai/inference/go');
}

export function resolveEffectiveModelRoute(
  provider: RelayProvider,
  modelId: string,
): { protocol: ProtocolType; baseUrl: string } {
  const route = provider.modelRoutes?.[modelId];
  return {
    protocol: route?.protocol ?? provider.protocol,
    baseUrl: normalizeBaseUrl(route?.baseUrl ?? provider.baseUrl),
  };
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function buildEndpointUrl(baseUrl: string, suffix: string): string {
  const base = normalizeBaseUrl(baseUrl);
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  for (const versionPrefix of ['/v1beta', '/v1']) {
    if (base.endsWith(versionPrefix) && cleanSuffix.startsWith(`${versionPrefix}/`)) {
      return `${base}${cleanSuffix.slice(versionPrefix.length)}`;
    }
  }
  return `${base}${cleanSuffix}`;
}

function findHeaderKey(headers: Record<string, string>, targetLower: string): string | undefined {
  return Object.keys(headers).find((k) => k.toLowerCase() === targetLower);
}

function buildHeaders(
  provider: RelayProvider,
  baseHeaders: Record<string, string>,
  opts?: { effectiveBaseUrl?: string; sessionId?: string },
): Record<string, string> {
  const merged: Record<string, string> = { ...baseHeaders };
  if (provider.extraHeaders) {
    for (const [k, v] of Object.entries(provider.extraHeaders)) {
      if (k.trim() && v.trim()) {
        merged[k.trim()] = v.trim();
      }
    }
  }
  if (isOpenCodeGoUrl(opts?.effectiveBaseUrl ?? provider.baseUrl)) {
    if (!findHeaderKey(merged, 'user-agent')) {
      merged['User-Agent'] = RELAY_USER_AGENT;
    }
    const existingSessionKey = findHeaderKey(merged, 'x-opencode-session');
    if (!existingSessionKey || merged[existingSessionKey].toLowerCase() === 'auto') {
      const sid = opts?.sessionId?.trim() || 'ses_antigravity_api_relay';
      merged[existingSessionKey ?? 'x-opencode-session'] = sid;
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

function createCombinedSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  apiKey: string,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: createCombinedSignal(timeoutMs, externalSignal),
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

async function consumeSseStream(
  response: Response,
  onEvent: (eventName: string | undefined, data: string) => void,
): Promise<void> {
  if (!response.body) {
    throw new Error('流式响应缺少 body');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      onEvent(eventName, dataLines.join('\n'));
      eventName = undefined;
      dataLines = [];
    } else {
      eventName = undefined;
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flushEvent();
      return;
    }
    if (line.startsWith(':')) return;
    if (line.startsWith('event:')) {
      eventName = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      const val = line.slice('data:'.length);
      dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      processLine(line);
      nlIdx = buffer.indexOf('\n');
    }
  }

  buffer += decoder.decode();
  if (buffer.length > 0) {
    for (const tailLine of buffer.split('\n')) {
      processLine(tailLine);
    }
  }
  flushEvent();
}

const OPENCODE_API_KEY_MAP: ReadonlyArray<readonly [string, ProtocolType]> = [
  ['chat-completions', 'openai-chat'],
  ['responses', 'openai-responses'],
  ['messages', 'anthropic'],
  ['generate-content', 'gemini'],
];

const NON_CHAT_MODEL_TYPES = new Set([
  'embedding',
  'decision',
  'rerank',
  'tts',
  'asr',
  'image',
  'video',
  'audio',
  'moderation',
]);

interface RemoteModelCatalogEntry {
  id?: string;
  type?: string;
  recommended_api?: string;
  api?: Record<string, { base_url?: string }>;
  cost?: {
    text?: {
      input?: { price?: number };
      output?: { price?: number };
    };
  };
}

function parseEntryModelRoute(entry: RemoteModelCatalogEntry): ModelRoute | undefined {
  if (!entry.api || typeof entry.api !== 'object') return undefined;

  const recommended = entry.recommended_api;
  if (recommended) {
    const matched = OPENCODE_API_KEY_MAP.find(([key]) => key === recommended);
    const spec = matched ? entry.api[matched[0]] : undefined;
    if (matched && spec && typeof spec === 'object') {
      const baseUrl =
        typeof spec.base_url === 'string' && spec.base_url.trim()
          ? normalizeBaseUrl(spec.base_url)
          : undefined;
      return { protocol: matched[1], ...(baseUrl ? { baseUrl } : {}) };
    }
  }

  for (const [apiKeyName, proto] of OPENCODE_API_KEY_MAP) {
    const spec = entry.api[apiKeyName];
    if (spec && typeof spec === 'object') {
      const baseUrl =
        typeof spec.base_url === 'string' && spec.base_url.trim()
          ? normalizeBaseUrl(spec.base_url)
          : undefined;
      return { protocol: proto, ...(baseUrl ? { baseUrl } : {}) };
    }
  }
  return undefined;
}

function parseEntryModelPrice(entry: RemoteModelCatalogEntry): ModelPrice | undefined {
  const inputPrice = entry.cost?.text?.input?.price;
  const outputPrice = entry.cost?.text?.output?.price;
  if (
    typeof inputPrice === 'number' &&
    Number.isFinite(inputPrice) &&
    inputPrice >= 0 &&
    typeof outputPrice === 'number' &&
    Number.isFinite(outputPrice) &&
    outputPrice >= 0
  ) {
    return { inputPerMillion: inputPrice, outputPerMillion: outputPrice };
  }
  return undefined;
}

export async function listRemoteModels(
  provider: RelayProvider,
  apiKey: string,
  timeoutMs = 20_000,
): Promise<{
  models: string[];
  latencyMs: number;
  modelRoutes?: Record<string, ModelRoute>;
  discoveredPricing?: Record<string, ModelPrice>;
}> {
  const started = Date.now();
  const base = normalizeBaseUrl(provider.baseUrl);
  const headerOpts = { effectiveBaseUrl: base, sessionId: 'ses_antigravity_models' };

  let urlCandidates: string[] = [];
  let headers: Record<string, string> = {};

  if (provider.protocol === 'gemini') {
    headers = buildHeaders(
      provider,
      {
        'x-goog-api-key': apiKey,
      },
      headerOpts,
    );
    urlCandidates = [buildEndpointUrl(base, '/v1beta/models')];
  } else if (provider.protocol === 'anthropic') {
    headers = buildHeaders(
      provider,
      {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      headerOpts,
    );
    urlCandidates = [buildEndpointUrl(base, '/models')];
    if (!base.endsWith('/v1')) {
      urlCandidates.push(buildEndpointUrl(base, '/v1/models'));
    }
  } else {
    headers = buildHeaders(
      provider,
      {
        Authorization: `Bearer ${apiKey}`,
      },
      headerOpts,
    );
    urlCandidates = [buildEndpointUrl(base, '/models')];
    if (!base.endsWith('/v1')) {
      urlCandidates.push(buildEndpointUrl(base, '/v1/models'));
    }
  }

  let lastError: unknown;
  for (const url of urlCandidates) {
    try {
      const json = (await fetchJson(url, { method: 'GET', headers }, apiKey, timeoutMs)) as {
        data?: RemoteModelCatalogEntry[];
        models?: Array<{ id?: string; name?: string }>;
      };
      const items: string[] = [];
      const modelRoutes: Record<string, ModelRoute> = {};
      const discoveredPricing: Record<string, ModelPrice> = {};
      const isGo = isOpenCodeGoUrl(base);

      if (Array.isArray(json.data)) {
        for (const entry of json.data) {
          if (!entry?.id) continue;
          const entryType = typeof entry.type === 'string' ? entry.type.toLowerCase() : undefined;
          if (entryType && (NON_CHAT_MODEL_TYPES.has(entryType) || (isGo && entryType !== 'chat'))) {
            continue;
          }
          const id = String(entry.id);
          items.push(id);
          const route = parseEntryModelRoute(entry);
          if (route) modelRoutes[id] = route;
          const price = parseEntryModelPrice(entry);
          if (price) discoveredPricing[id] = price;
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
      return {
        models: unique,
        latencyMs: Date.now() - started,
        ...(Object.keys(modelRoutes).length > 0 ? { modelRoutes } : {}),
        ...(Object.keys(discoveredPricing).length > 0 ? { discoveredPricing } : {}),
      };
    } catch (err) {
      lastError = err;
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

export interface StreamDelta {
  text?: string;
  reasoning?: string;
}

export async function sendChatRequest(
  provider: RelayProvider,
  apiKey: string,
  params: {
    modelId: string;
    messages: ChatMessage[];
    temperature?: number;
    maxTokens?: number;
    reasoningEffort?: Exclude<ReasoningEffort, 'auto'>;
    timeoutMs?: number;
    sessionId?: string;
    onDelta?: (delta: StreamDelta) => void;
    signal?: AbortSignal;
  },
): Promise<ChatResponse> {
  const started = Date.now();
  const timeoutMs = params.timeoutMs ?? 120_000;
  const resolvedRoute = resolveEffectiveModelRoute(provider, params.modelId);
  const effectiveProtocol = resolvedRoute.protocol;
  const base = resolvedRoute.baseUrl;
  const headerOpts = { effectiveBaseUrl: base, sessionId: params.sessionId };
  const streaming = typeof params.onDelta === 'function';

  if (effectiveProtocol === 'openai-chat') {
    const url = buildEndpointUrl(base, '/chat/completions');
    const headers = buildHeaders(
      provider,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      headerOpts,
    );

    const baseBody: Record<string, unknown> = {
      model: params.modelId,
      messages: params.messages,
      stream: streaming,
    };
    if (params.temperature !== undefined) baseBody.temperature = params.temperature;
    if (params.maxTokens !== undefined) baseBody.max_tokens = params.maxTokens;
    if (params.reasoningEffort) {
      baseBody.reasoning_effort = params.reasoningEffort === 'off' ? 'none' : params.reasoningEffort;
    }

    if (!streaming) {
      let json: {
        choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      try {
        json = (await fetchJson(
          url,
          { method: 'POST', headers, body: JSON.stringify(baseBody) },
          apiKey,
          timeoutMs,
          params.signal,
        )) as typeof json;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          baseBody.reasoning_effort !== undefined &&
          /^HTTP 400\b/.test(msg) &&
          /reasoning_effort|unknown|unrecognized|extra|additional|unsupported|invalid/i.test(msg)
        ) {
          const fallbackBody = { ...baseBody };
          delete fallbackBody.reasoning_effort;
          json = (await fetchJson(
            url,
            { method: 'POST', headers, body: JSON.stringify(fallbackBody) },
            apiKey,
            timeoutMs,
            params.signal,
          )) as typeof json;
        } else {
          throw err;
        }
      }

      const msg = json.choices?.[0]?.message;
      const text = extractOpenAiContent(msg?.content, msg?.reasoning_content);
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens: json.usage?.prompt_tokens,
          completionTokens: json.usage?.completion_tokens,
          totalTokens: json.usage?.total_tokens,
        },
      };
    }

    // Streaming: try with stream_options first, fallback gracefully on 400 for stream_options / reasoning_effort
    let includeStreamOptions = true;
    let includeReasoningEffort = baseBody.reasoning_effort !== undefined;
    const buildChatStreamBody = (): Record<string, unknown> => {
      const next: Record<string, unknown> = { ...baseBody };
      if (!includeReasoningEffort) delete next.reasoning_effort;
      if (includeStreamOptions) next.stream_options = { include_usage: true };
      return next;
    };

    let response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildChatStreamBody()),
      signal: createCombinedSignal(timeoutMs, params.signal),
    });

    for (let attempt = 0; attempt < 2 && response.status === 400; attempt++) {
      const errBody = await response.text();
      let retried = false;
      if (
        includeStreamOptions &&
        /stream_options|unknown|unrecognized|extra|additional/i.test(errBody)
      ) {
        includeStreamOptions = false;
        retried = true;
      }
      if (
        includeReasoningEffort &&
        /reasoning_effort|unknown|unrecognized|extra|additional|unsupported|invalid/i.test(errBody)
      ) {
        includeReasoningEffort = false;
        retried = true;
      }
      if (!retried) {
        throw new Error(formatHttpError(response.status, errBody, apiKey));
      }
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildChatStreamBody()),
        signal: createCombinedSignal(timeoutMs, params.signal),
      });
    }

    if (!response.ok) {
      throw new Error(formatHttpError(response.status, await response.text(), apiKey));
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const raw = await response.text();
      const json = (raw.trim() ? JSON.parse(raw) : {}) as {
        choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const msg = json.choices?.[0]?.message;
      const text = extractOpenAiContent(msg?.content, msg?.reasoning_content);
      if (text) params.onDelta!({ text });
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens: json.usage?.prompt_tokens,
          completionTokens: json.usage?.completion_tokens,
          totalTokens: json.usage?.total_tokens,
        },
      };
    }

    let fullText = '';
    let fullReasoning = '';
    const usage: UsageStats = {};

    await consumeSseStream(response, (_ev, data) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      try {
        const chunk = JSON.parse(trimmed) as {
          choices?: Array<{
            delta?: { content?: string; reasoning_content?: string };
            message?: { content?: string; reasoning_content?: string };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
        };
        if (chunk.usage) {
          if (chunk.usage.prompt_tokens !== undefined) usage.promptTokens = chunk.usage.prompt_tokens;
          if (chunk.usage.completion_tokens !== undefined) usage.completionTokens = chunk.usage.completion_tokens;
          if (chunk.usage.total_tokens !== undefined) usage.totalTokens = chunk.usage.total_tokens;
        }
        const delta = chunk.choices?.[0]?.delta ?? chunk.choices?.[0]?.message;
        if (delta) {
          const textDelta = typeof delta.content === 'string' ? delta.content : '';
          const reasonDelta = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
          if (textDelta || reasonDelta) {
            fullText += textDelta;
            fullReasoning += reasonDelta;
            params.onDelta!({
              ...(textDelta ? { text: textDelta } : {}),
              ...(reasonDelta ? { reasoning: reasonDelta } : {}),
            });
          }
        }
      } catch {
        // ignore malformed keepalive JSON
      }
    });

    if (!fullText.trim() && fullReasoning.trim()) {
      fullText = fullReasoning;
    }
    return { text: fullText, latencyMs: Date.now() - started, usage };
  }

  if (effectiveProtocol === 'openai-responses') {
    const url = buildEndpointUrl(base, '/responses');
    const headers = buildHeaders(
      provider,
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      headerOpts,
    );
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
      ...(streaming ? { stream: true } : {}),
    };
    if (systemParts.length > 0) body.instructions = systemParts.join('\n\n');
    if (params.temperature !== undefined) body.temperature = params.temperature;
    if (params.maxTokens !== undefined) body.max_output_tokens = params.maxTokens;
    if (params.reasoningEffort) {
      body.reasoning = {
        effort: params.reasoningEffort === 'off' ? 'none' : params.reasoningEffort,
      };
    }

    if (!streaming) {
      let json: {
        output_text?: string;
        output?: Array<{ content?: Array<{ text?: string }> }>;
        usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      };
      try {
        json = (await fetchJson(
          url,
          { method: 'POST', headers, body: JSON.stringify(body) },
          apiKey,
          timeoutMs,
          params.signal,
        )) as typeof json;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          body.reasoning !== undefined &&
          /^HTTP 400\b/.test(msg) &&
          /reasoning|effort|unknown|unrecognized|unsupported/i.test(msg)
        ) {
          const fallbackBody = { ...body };
          delete fallbackBody.reasoning;
          json = (await fetchJson(
            url,
            { method: 'POST', headers, body: JSON.stringify(fallbackBody) },
            apiKey,
            timeoutMs,
            params.signal,
          )) as typeof json;
        } else {
          throw err;
        }
      }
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
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens: json.usage?.input_tokens,
          completionTokens: json.usage?.output_tokens,
          totalTokens: json.usage?.total_tokens,
        },
      };
    }

    let response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: createCombinedSignal(timeoutMs, params.signal),
    });
    if (response.status === 400 && body.reasoning !== undefined) {
      const errBody = await response.text();
      if (/reasoning|effort|unknown|unrecognized|unsupported/i.test(errBody)) {
        const fallbackBody = { ...body };
        delete fallbackBody.reasoning;
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(fallbackBody),
          signal: createCombinedSignal(timeoutMs, params.signal),
        });
      } else {
        throw new Error(formatHttpError(response.status, errBody, apiKey));
      }
    }
    if (!response.ok) {
      throw new Error(formatHttpError(response.status, await response.text(), apiKey));
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const raw = await response.text();
      const json = (raw.trim() ? JSON.parse(raw) : {}) as {
        output_text?: string;
        output?: Array<{ content?: Array<{ text?: string }> }>;
        usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
      };
      let text = typeof json.output_text === 'string' ? json.output_text : '';
      if (!text && Array.isArray(json.output)) {
        text = json.output.flatMap((i) => i.content?.map((c) => c.text ?? '') ?? []).join('\n');
      }
      if (text) params.onDelta!({ text });
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens: json.usage?.input_tokens,
          completionTokens: json.usage?.output_tokens,
          totalTokens: json.usage?.total_tokens,
        },
      };
    }

    let fullText = '';
    const usage: UsageStats = {};

    await consumeSseStream(response, (ev, data) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      try {
        const chunk = JSON.parse(trimmed) as {
          type?: string;
          delta?: string;
          response?: {
            output_text?: string;
            usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
          };
        };
        const type = chunk.type ?? ev ?? '';
        if (type === 'response.output_text.delta' && typeof chunk.delta === 'string') {
          fullText += chunk.delta;
          params.onDelta!({ text: chunk.delta });
        } else if (type === 'response.reasoning_summary_text.delta' && typeof chunk.delta === 'string') {
          params.onDelta!({ reasoning: chunk.delta });
        } else if (type === 'response.completed' && chunk.response) {
          if (chunk.response.usage) {
            usage.promptTokens = chunk.response.usage.input_tokens;
            usage.completionTokens = chunk.response.usage.output_tokens;
            usage.totalTokens = chunk.response.usage.total_tokens;
          }
          if (!fullText && chunk.response.output_text) {
            fullText = chunk.response.output_text;
            params.onDelta!({ text: fullText });
          }
        }
      } catch {
        // ignore keepalive
      }
    });

    return { text: fullText, latencyMs: Date.now() - started, usage };
  }

  if (effectiveProtocol === 'anthropic') {
    const url = buildEndpointUrl(base, '/messages');
    const headers = buildHeaders(
      provider,
      {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      headerOpts,
    );
    const systemParts = params.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .filter(Boolean);
    const messages = params.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({ role: m.role, content: m.content }));

    const baseMaxTokens = params.maxTokens ?? 4096;
    const baseBody: Record<string, unknown> = {
      model: params.modelId,
      max_tokens: baseMaxTokens,
      messages,
      ...(streaming ? { stream: true } : {}),
    };
    if (systemParts.length > 0) baseBody.system = systemParts.join('\n\n');
    if (params.temperature !== undefined) baseBody.temperature = params.temperature;

    const body: Record<string, unknown> = { ...baseBody };
    if (params.reasoningEffort === 'off') {
      body.thinking = { type: 'disabled' };
    } else if (params.reasoningEffort) {
      const budgetMap: Record<'low' | 'medium' | 'high', number> = {
        low: 2048,
        medium: 8192,
        high: 16384,
      };
      const budgetTokens = budgetMap[params.reasoningEffort];
      body.thinking = { type: 'enabled', budget_tokens: budgetTokens };
      body.max_tokens = Math.max(baseMaxTokens, budgetTokens + 2048);
      // Anthropic extended thinking forbids custom temperature
      delete body.temperature;
    }

    if (!streaming) {
      let json: {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      try {
        json = (await fetchJson(
          url,
          { method: 'POST', headers, body: JSON.stringify(body) },
          apiKey,
          timeoutMs,
          params.signal,
        )) as typeof json;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (
          body.thinking !== undefined &&
          /^HTTP 400\b/.test(msg) &&
          /thinking|budget_tokens|unknown|unrecognized|unsupported/i.test(msg)
        ) {
          json = (await fetchJson(
            url,
            { method: 'POST', headers, body: JSON.stringify(baseBody) },
            apiKey,
            timeoutMs,
            params.signal,
          )) as typeof json;
        } else {
          throw err;
        }
      }
      const text = Array.isArray(json.content)
        ? json.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text!)
            .join('\n')
        : '';
      const promptTokens = json.usage?.input_tokens;
      const completionTokens = json.usage?.output_tokens;
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens:
            promptTokens !== undefined && completionTokens !== undefined
              ? promptTokens + completionTokens
              : undefined,
        },
      };
    }

    let response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: createCombinedSignal(timeoutMs, params.signal),
    });
    if (response.status === 400 && body.thinking !== undefined) {
      const errBody = await response.text();
      if (/thinking|budget_tokens|unknown|unrecognized|unsupported/i.test(errBody)) {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(baseBody),
          signal: createCombinedSignal(timeoutMs, params.signal),
        });
      } else {
        throw new Error(formatHttpError(response.status, errBody, apiKey));
      }
    }
    if (!response.ok) {
      throw new Error(formatHttpError(response.status, await response.text(), apiKey));
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const raw = await response.text();
      const json = (raw.trim() ? JSON.parse(raw) : {}) as {
        content?: Array<{ type?: string; text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = Array.isArray(json.content)
        ? json.content
            .filter((b) => b.type === 'text' && b.text)
            .map((b) => b.text!)
            .join('\n')
        : '';
      if (text) params.onDelta!({ text });
      const promptTokens = json.usage?.input_tokens;
      const completionTokens = json.usage?.output_tokens;
      return {
        text,
        latencyMs: Date.now() - started,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens:
            promptTokens !== undefined && completionTokens !== undefined
              ? promptTokens + completionTokens
              : undefined,
        },
      };
    }

    let fullText = '';
    const usage: UsageStats = {};

    await consumeSseStream(response, (ev, data) => {
      const trimmed = data.trim();
      if (!trimmed || trimmed === '[DONE]') return;
      try {
        const chunk = JSON.parse(trimmed) as {
          type?: string;
          message?: { usage?: { input_tokens?: number; output_tokens?: number } };
          delta?: { type?: string; text?: string; thinking?: string };
          usage?: { input_tokens?: number; output_tokens?: number };
        };
        const type = chunk.type ?? ev ?? '';
        if (type === 'message_start' && chunk.message?.usage) {
          if (chunk.message.usage.input_tokens !== undefined) {
            usage.promptTokens = chunk.message.usage.input_tokens;
          }
        } else if (type === 'content_block_delta' && chunk.delta) {
          if (chunk.delta.type === 'text_delta' && chunk.delta.text) {
            fullText += chunk.delta.text;
            params.onDelta!({ text: chunk.delta.text });
          } else if (chunk.delta.type === 'thinking_delta' && chunk.delta.thinking) {
            params.onDelta!({ reasoning: chunk.delta.thinking });
          }
        } else if (type === 'message_delta' && chunk.usage) {
          if (chunk.usage.output_tokens !== undefined) {
            usage.completionTokens = chunk.usage.output_tokens;
          }
        }
      } catch {
        // ignore keepalive
      }
    });

    if (usage.promptTokens !== undefined && usage.completionTokens !== undefined) {
      usage.totalTokens = usage.promptTokens + usage.completionTokens;
    }
    return { text: fullText, latencyMs: Date.now() - started, usage };
  }

  // Gemini native protocol
  const cleanModel = params.modelId.replace(/^models\//, '');
  const headers = buildHeaders(
    provider,
    {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    headerOpts,
  );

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

  const baseGenerationConfig: Record<string, unknown> = {};
  if (params.temperature !== undefined) baseGenerationConfig.temperature = params.temperature;
  if (params.maxTokens !== undefined) baseGenerationConfig.maxOutputTokens = params.maxTokens;

  const buildGeminiBody = (includeThinking: boolean): Record<string, unknown> => {
    const b: Record<string, unknown> = { contents };
    if (systemParts.length > 0) {
      b.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
    }
    const genCfg: Record<string, unknown> = { ...baseGenerationConfig };
    if (includeThinking && params.reasoningEffort) {
      if (params.reasoningEffort === 'off') {
        genCfg.thinkingConfig = { thinkingBudget: 0 };
      } else {
        const budgetMap: Record<'low' | 'medium' | 'high', number> = {
          low: 2048,
          medium: 8192,
          high: 24576,
        };
        genCfg.thinkingConfig = {
          thinkingBudget: budgetMap[params.reasoningEffort],
          includeThoughts: true,
        };
      }
    }
    if (Object.keys(genCfg).length > 0) {
      b.generationConfig = genCfg;
    }
    return b;
  };

  const splitGeminiParts = (
    parts?: Array<{ text?: string; thought?: boolean }>,
  ): { text: string; reasoning: string } => {
    if (!Array.isArray(parts)) return { text: '', reasoning: '' };
    let text = '';
    let reasoning = '';
    for (const p of parts) {
      const piece = p.text ?? '';
      if (!piece) continue;
      if (p.thought === true) reasoning += piece;
      else text += piece;
    }
    return { text, reasoning };
  };

  const body = buildGeminiBody(Boolean(params.reasoningEffort));

  if (!streaming) {
    const url = buildEndpointUrl(base, `/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`);
    let json: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };
    try {
      json = (await fetchJson(
        url,
        { method: 'POST', headers, body: JSON.stringify(body) },
        apiKey,
        timeoutMs,
        params.signal,
      )) as typeof json;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        params.reasoningEffort &&
        /^HTTP 400\b/.test(msg) &&
        /thinking|thinkingConfig|thinkingBudget|unknown|unrecognized|unsupported/i.test(msg)
      ) {
        json = (await fetchJson(
          url,
          { method: 'POST', headers, body: JSON.stringify(buildGeminiBody(false)) },
          apiKey,
          timeoutMs,
          params.signal,
        )) as typeof json;
      } else {
        throw err;
      }
    }

    const split = splitGeminiParts(json.candidates?.[0]?.content?.parts);
    const text = split.text || split.reasoning;
    return {
      text,
      latencyMs: Date.now() - started,
      usage: {
        promptTokens: json.usageMetadata?.promptTokenCount,
        completionTokens: json.usageMetadata?.candidatesTokenCount,
        totalTokens: json.usageMetadata?.totalTokenCount,
      },
    };
  }

  const streamUrl = buildEndpointUrl(
    base,
    `/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`,
  );
  let response = await fetch(streamUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: createCombinedSignal(timeoutMs, params.signal),
  });
  if (response.status === 400 && params.reasoningEffort) {
    const errBody = await response.text();
    if (/thinking|thinkingConfig|thinkingBudget|unknown|unrecognized|unsupported/i.test(errBody)) {
      response = await fetch(streamUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildGeminiBody(false)),
        signal: createCombinedSignal(timeoutMs, params.signal),
      });
    } else {
      throw new Error(formatHttpError(response.status, errBody, apiKey));
    }
  }
  if (!response.ok) {
    throw new Error(formatHttpError(response.status, await response.text(), apiKey));
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    const raw = await response.text();
    const json = (raw.trim() ? JSON.parse(raw) : {}) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };
    const split = splitGeminiParts(json.candidates?.[0]?.content?.parts);
    if (split.reasoning) params.onDelta!({ reasoning: split.reasoning });
    if (split.text) params.onDelta!({ text: split.text });
    const text = split.text || split.reasoning;
    return {
      text,
      latencyMs: Date.now() - started,
      usage: {
        promptTokens: json.usageMetadata?.promptTokenCount,
        completionTokens: json.usageMetadata?.candidatesTokenCount,
        totalTokens: json.usageMetadata?.totalTokenCount,
      },
    };
  }

  let fullText = '';
  let fullReasoning = '';
  const usage: UsageStats = {};

  await consumeSseStream(response, (_ev, data) => {
    const trimmed = data.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    try {
      const chunk = JSON.parse(trimmed) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      const split = splitGeminiParts(chunk.candidates?.[0]?.content?.parts);
      if (split.reasoning) {
        fullReasoning += split.reasoning;
        params.onDelta!({ reasoning: split.reasoning });
      }
      if (split.text) {
        fullText += split.text;
        params.onDelta!({ text: split.text });
      }
      if (chunk.usageMetadata) {
        if (chunk.usageMetadata.promptTokenCount !== undefined) {
          usage.promptTokens = chunk.usageMetadata.promptTokenCount;
        }
        if (chunk.usageMetadata.candidatesTokenCount !== undefined) {
          usage.completionTokens = chunk.usageMetadata.candidatesTokenCount;
        }
        if (chunk.usageMetadata.totalTokenCount !== undefined) {
          usage.totalTokens = chunk.usageMetadata.totalTokenCount;
        }
      }
    } catch {
      // ignore keepalive
    }
  });

  if (!fullText.trim() && fullReasoning.trim()) {
    fullText = fullReasoning;
  }
  return { text: fullText, latencyMs: Date.now() - started, usage };
}
