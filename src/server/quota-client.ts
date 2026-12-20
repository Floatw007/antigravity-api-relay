import { DEFAULT_USD_TO_CNY_RATE } from './pricing.js';
import { buildEndpointUrl, isOpenCodeGoUrl, normalizeBaseUrl } from './relay-client.js';
import type { BillingMode, QuotaSnapshot, RelayProvider } from './types.js';

function extractOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return normalizeBaseUrl(baseUrl);
  }
}

function redactError(text: string, apiKey: string): string {
  let clean = text.trim();
  if (apiKey) clean = clean.split(apiKey).join('[REDACTED]');
  if (clean.length > 240) clean = `${clean.slice(0, 240)}...`;
  return clean;
}

function buildAuthHeaders(provider: RelayProvider, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (provider.extraHeaders) {
    for (const [k, v] of Object.entries(provider.extraHeaders)) {
      if (k.trim() && v.trim()) {
        headers[k.trim()] = v.trim();
      }
    }
  }
  return headers;
}

function decorateCurrencies(
  snap: Omit<QuotaSnapshot, 'totalCny' | 'usedCny' | 'remainingCny'>,
  rate: number,
): QuotaSnapshot {
  const out: QuotaSnapshot = { ...snap };
  if (snap.currency === 'CNY') {
    if (out.totalCny === undefined && out.totalUsd !== undefined) out.totalCny = out.totalUsd * rate;
    if (out.usedCny === undefined && out.usedUsd !== undefined) out.usedCny = out.usedUsd * rate;
    if (out.remainingCny === undefined && out.remainingUsd !== undefined) out.remainingCny = out.remainingUsd * rate;
  } else {
    if (out.totalUsd !== undefined) out.totalCny = out.totalUsd * rate;
    if (out.usedUsd !== undefined) out.usedCny = out.usedUsd * rate;
    if (out.remainingUsd !== undefined) out.remainingCny = out.remainingUsd * rate;
  }
  return out;
}

async function tryFetchJson(
  url: string,
  headers: Record<string, string>,
  apiKey: string,
  timeoutMs: number,
): Promise<{ ok: true; status: number; json: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}: ${redactError(text, apiKey)}` };
    }
    if (!text.trim()) {
      return { ok: false, status: res.status, error: 'Empty response' };
    }
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: res.status, error: 'Non-object JSON' };
    }
    return { ok: true, status: res.status, json: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: redactError(err instanceof Error ? err.message : String(err), apiKey),
    };
  }
}

function formatDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function probeOpenAiBilling(
  provider: RelayProvider,
  headers: Record<string, string>,
  apiKey: string,
  rate: number,
  timeoutMs: number,
): Promise<{ ok: true; quota: QuotaSnapshot } | { ok: false; error: string }> {
  const base = normalizeBaseUrl(provider.baseUrl);
  const origin = extractOrigin(base);
  const subCandidates = Array.from(
    new Set([
      buildEndpointUrl(base, '/dashboard/billing/subscription'),
      `${origin}/v1/dashboard/billing/subscription`,
      `${origin}/dashboard/billing/subscription`,
    ]),
  );

  let lastErr = '未命中 OpenAI Billing 接口';
  for (const subUrl of subCandidates) {
    const sub = await tryFetchJson(subUrl, headers, apiKey, timeoutMs);
    if (!sub.ok) {
      lastErr = sub.error;
      continue;
    }
    const j = sub.json;
    const limitRaw =
      typeof j.hard_limit_usd === 'number'
        ? j.hard_limit_usd
        : typeof j.soft_limit_usd === 'number'
          ? j.soft_limit_usd
          : typeof j.system_hard_limit_usd === 'number'
            ? j.system_hard_limit_usd
            : undefined;
    if (limitRaw === undefined || !Number.isFinite(limitRaw)) {
      lastErr = '响应缺少 hard_limit_usd 字段';
      continue;
    }

    const unlimited = limitRaw >= 1e8;
    let usedUsd: number | undefined;

    if (!unlimited) {
      const tomorrow = new Date(Date.now() + 86_400_000);
      const usagePrefix = subUrl.replace(/\/subscription$/, '/usage');
      const u1 = await tryFetchJson(
        `${usagePrefix}?start_date=2020-01-01&end_date=${formatDate(tomorrow)}`,
        headers,
        apiKey,
        timeoutMs,
      );
      if (u1.ok && typeof u1.json.total_usage === 'number') {
        usedUsd = u1.json.total_usage / 100;
      } else {
        const past90 = new Date(Date.now() - 90 * 86_400_000);
        const u2 = await tryFetchJson(
          `${usagePrefix}?start_date=${formatDate(past90)}&end_date=${formatDate(tomorrow)}`,
          headers,
          apiKey,
          timeoutMs,
        );
        if (u2.ok && typeof u2.json.total_usage === 'number') {
          usedUsd = u2.json.total_usage / 100;
        }
      }
    }

    const accessUntil = typeof j.access_until === 'number' && j.access_until > 0 ? j.access_until : undefined;
    const totalUsd = unlimited ? undefined : limitRaw;
    const remainingUsd =
      unlimited || totalUsd === undefined
        ? undefined
        : usedUsd !== undefined
          ? Math.max(0, totalUsd - usedUsd)
          : totalUsd;

    return {
      ok: true,
      quota: decorateCurrencies(
        {
          source: 'openai-billing',
          fetchedAt: new Date().toISOString(),
          unlimited,
          currency: 'USD',
          totalUsd,
          usedUsd,
          remainingUsd,
          expiresAt: accessUntil ? new Date(accessUntil * 1000).toISOString() : undefined,
          note: usedUsd === undefined && !unlimited ? '未获取到累计 usage，剩余按总额显示' : undefined,
        },
        rate,
      ),
    };
  }
  return { ok: false, error: lastErr };
}

async function probeNewApi(
  provider: RelayProvider,
  headers: Record<string, string>,
  apiKey: string,
  rate: number,
  timeoutMs: number,
): Promise<{ ok: true; quota: QuotaSnapshot } | { ok: false; error: string }> {
  const origin = extractOrigin(provider.baseUrl);
  const quotaPerUsd =
    provider.quotaPerUsd && provider.quotaPerUsd > 0 ? provider.quotaPerUsd : 500_000;
  const res = await tryFetchJson(`${origin}/api/usage/token`, headers, apiKey, timeoutMs);
  if (!res.ok) return { ok: false, error: res.error };

  const data = (res.json.data && typeof res.json.data === 'object' ? res.json.data : res.json) as Record<
    string,
    unknown
  >;
  const hasField =
    typeof data.total_available === 'number' ||
    typeof data.total_granted === 'number' ||
    typeof data.unlimited_quota === 'boolean';
  if (!hasField) {
    return { ok: false, error: '响应不符合 New-API /api/usage/token 格式' };
  }

  const unlimited = Boolean(data.unlimited_quota);
  const totalUsd = typeof data.total_granted === 'number' ? data.total_granted / quotaPerUsd : undefined;
  const usedUsd = typeof data.total_used === 'number' ? data.total_used / quotaPerUsd : undefined;
  const remainingUsd = unlimited
    ? undefined
    : typeof data.total_available === 'number'
      ? data.total_available / quotaPerUsd
      : totalUsd !== undefined && usedUsd !== undefined
        ? Math.max(0, totalUsd - usedUsd)
        : undefined;
  const expiresAt =
    typeof data.expires_at === 'number' && data.expires_at > 0
      ? new Date(data.expires_at * 1000).toISOString()
      : undefined;

  return {
    ok: true,
    quota: decorateCurrencies(
      {
        source: 'new-api',
        fetchedAt: new Date().toISOString(),
        unlimited,
        currency: 'USD',
        totalUsd,
        usedUsd,
        remainingUsd,
        expiresAt,
        tokenName: typeof data.name === 'string' ? data.name : undefined,
      },
      rate,
    ),
  };
}

async function probeOpenRouter(
  provider: RelayProvider,
  headers: Record<string, string>,
  apiKey: string,
  rate: number,
  timeoutMs: number,
): Promise<{ ok: true; quota: QuotaSnapshot } | { ok: false; error: string }> {
  const base = normalizeBaseUrl(provider.baseUrl);
  const creditsRes = await tryFetchJson(buildEndpointUrl(base, '/credits'), headers, apiKey, timeoutMs);
  if (creditsRes.ok && creditsRes.json.data && typeof creditsRes.json.data === 'object') {
    const d = creditsRes.json.data as Record<string, unknown>;
    if (typeof d.total_credits === 'number') {
      const totalUsd = d.total_credits;
      const usedUsd = typeof d.total_usage === 'number' ? d.total_usage : 0;
      return {
        ok: true,
        quota: decorateCurrencies(
          {
            source: 'openrouter',
            fetchedAt: new Date().toISOString(),
            unlimited: false,
            currency: 'USD',
            quotaScope: 'account',
            totalUsd,
            usedUsd,
            remainingUsd: Math.max(0, totalUsd - usedUsd),
          },
          rate,
        ),
      };
    }
  }

  const keyRes = await tryFetchJson(buildEndpointUrl(base, '/auth/key'), headers, apiKey, timeoutMs);
  if (keyRes.ok && keyRes.json.data && typeof keyRes.json.data === 'object') {
    const d = keyRes.json.data as Record<string, unknown>;
    const limit = typeof d.limit === 'number' ? d.limit : undefined;
    const usage = typeof d.usage === 'number' ? d.usage : undefined;
    const remaining =
      typeof d.limit_remaining === 'number'
        ? d.limit_remaining
        : limit !== undefined && usage !== undefined
          ? Math.max(0, limit - usage)
          : undefined;
    if (limit !== undefined || remaining !== undefined || usage !== undefined) {
      return {
        ok: true,
        quota: decorateCurrencies(
          {
            source: 'openrouter',
            fetchedAt: new Date().toISOString(),
            unlimited: limit === undefined && remaining === undefined,
            currency: 'USD',
            quotaScope: 'account',
            totalUsd: limit,
            usedUsd: usage,
            remainingUsd: remaining,
          },
          rate,
        ),
      };
    }
  }

  return { ok: false, error: creditsRes.ok ? '响应格式不匹配 OpenRouter' : creditsRes.error };
}

async function probeDeepSeek(
  provider: RelayProvider,
  headers: Record<string, string>,
  apiKey: string,
  rate: number,
  timeoutMs: number,
): Promise<{ ok: true; quota: QuotaSnapshot } | { ok: false; error: string }> {
  const origin = extractOrigin(provider.baseUrl);
  const res = await tryFetchJson(`${origin}/user/balance`, headers, apiKey, timeoutMs);
  if (!res.ok) return { ok: false, error: res.error };

  const infos = Array.isArray(res.json.balance_infos)
    ? (res.json.balance_infos as Array<Record<string, unknown>>)
    : [];
  if (infos.length === 0) {
    return { ok: false, error: '响应缺少 balance_infos 字段' };
  }

  const cnyInfo = infos.find((i) => String(i.currency ?? '').toUpperCase() === 'CNY');
  const usdInfo = infos.find((i) => String(i.currency ?? '').toUpperCase() === 'USD');
  const picked = cnyInfo ?? usdInfo ?? infos[0];
  const rawBalance = Number(picked.total_balance);
  if (!Number.isFinite(rawBalance)) {
    return { ok: false, error: 'balance_infos 数值无效' };
  }
  const currency = String(picked.currency ?? 'CNY').toUpperCase() === 'USD' ? 'USD' : 'CNY';

  const snap: QuotaSnapshot =
    currency === 'CNY'
      ? {
          source: 'deepseek',
          fetchedAt: new Date().toISOString(),
          unlimited: false,
          currency: 'CNY',
          quotaScope: 'account',
          remainingCny: rawBalance,
          remainingUsd: rawBalance / rate,
        }
      : {
          source: 'deepseek',
          fetchedAt: new Date().toISOString(),
          unlimited: false,
          currency: 'USD',
          quotaScope: 'account',
          remainingUsd: rawBalance,
          remainingCny: rawBalance * rate,
        };

  return { ok: true, quota: snap };
}

async function probeSub2Api(
  provider: RelayProvider,
  headers: Record<string, string>,
  apiKey: string,
  rate: number,
  timeoutMs: number,
): Promise<{ ok: true; quota: QuotaSnapshot } | { ok: false; error: string }> {
  const base = normalizeBaseUrl(provider.baseUrl);
  const origin = extractOrigin(base);
  const candidates = Array.from(new Set([`${origin}/v1/usage`, buildEndpointUrl(base, '/usage')]));

  let lastErr = '未命中 Sub2API /v1/usage 接口';
  for (const url of candidates) {
    const res = await tryFetchJson(url, headers, apiKey, timeoutMs);
    if (!res.ok) {
      lastErr = res.error;
      continue;
    }
    const j = res.json;
    const qObj = j.quota && typeof j.quota === 'object' ? (j.quota as Record<string, unknown>) : undefined;
    const remaining =
      typeof j.remaining === 'number'
        ? j.remaining
        : typeof qObj?.remaining === 'number'
          ? qObj.remaining
          : typeof j.balance === 'number'
            ? j.balance
            : typeof qObj?.balance === 'number'
              ? qObj.balance
              : undefined;
    const total =
      typeof j.limit === 'number'
        ? j.limit
        : typeof j.total === 'number'
          ? j.total
          : typeof qObj?.limit === 'number'
            ? qObj.limit
            : undefined;
    const used =
      typeof j.used === 'number'
        ? j.used
        : typeof qObj?.used === 'number'
          ? qObj.used
          : undefined;

    if (remaining === undefined && total === undefined && used === undefined) {
      lastErr = '响应缺少 remaining / balance / quota 字段';
      continue;
    }

    const unitStr = String(j.unit ?? qObj?.unit ?? 'USD').toUpperCase();
    const currency: 'USD' | 'CNY' = unitStr === 'CNY' ? 'CNY' : 'USD';
    const planName =
      typeof j.planName === 'string' && j.planName.trim() ? j.planName.trim() : undefined;
    const usageObj =
      j.usage && typeof j.usage === 'object' ? (j.usage as Record<string, unknown>) : undefined;
    const totalUsage =
      usageObj?.total && typeof usageObj.total === 'object'
        ? (usageObj.total as Record<string, unknown>)
        : undefined;
    const todayUsage =
      usageObj?.today && typeof usageObj.today === 'object'
        ? (usageObj.today as Record<string, unknown>)
        : undefined;
    const keyUsedUsd =
      typeof totalUsage?.actual_cost === 'number' && Number.isFinite(totalUsage.actual_cost)
        ? totalUsage.actual_cost
        : typeof totalUsage?.cost === 'number' && Number.isFinite(totalUsage.cost)
          ? totalUsage.cost
          : undefined;
    const keyTodayUsedUsd =
      typeof todayUsage?.actual_cost === 'number' && Number.isFinite(todayUsage.actual_cost)
        ? todayUsage.actual_cost
        : typeof todayUsage?.cost === 'number' && Number.isFinite(todayUsage.cost)
          ? todayUsage.cost
          : undefined;
    const keyTotalTokens =
      typeof totalUsage?.total_tokens === 'number' && Number.isFinite(totalUsage.total_tokens)
        ? totalUsage.total_tokens
        : undefined;
    const quotaScope: 'account' | 'key' =
      total === undefined &&
      (typeof j.balance === 'number' ||
        (planName !== undefined && /钱包|余额|wallet|balance/i.test(planName)))
        ? 'account'
        : 'key';

    const snap: QuotaSnapshot =
      currency === 'CNY'
        ? {
            source: 'sub2api',
            fetchedAt: new Date().toISOString(),
            unlimited: false,
            currency: 'CNY',
            quotaScope,
            tokenName: planName,
            keyUsedUsd,
            keyTodayUsedUsd,
            keyTotalTokens,
            totalCny: total,
            usedCny: used,
            remainingCny: remaining,
            totalUsd: total !== undefined ? total / rate : undefined,
            usedUsd: used !== undefined ? used / rate : undefined,
            remainingUsd: remaining !== undefined ? remaining / rate : undefined,
          }
        : decorateCurrencies(
            {
              source: 'sub2api',
              fetchedAt: new Date().toISOString(),
              unlimited: false,
              currency: 'USD',
              quotaScope,
              tokenName: planName,
              keyUsedUsd,
              keyTodayUsedUsd,
              keyTotalTokens,
              totalUsd: total,
              usedUsd: used,
              remainingUsd: remaining,
            },
            rate,
          );

    return { ok: true, quota: snap };
  }
  return { ok: false, error: lastErr };
}

function buildManualQuota(provider: RelayProvider, localBilledUsd: number, rate: number): QuotaSnapshot | undefined {
  if (provider.manualQuotaUsd === undefined || !Number.isFinite(provider.manualQuotaUsd)) {
    return undefined;
  }
  const totalUsd = Math.max(0, provider.manualQuotaUsd);
  const usedUsd = Math.max(0, localBilledUsd);
  const remainingUsd = Math.max(0, totalUsd - usedUsd);
  return decorateCurrencies(
    {
      source: 'manual',
      fetchedAt: new Date().toISOString(),
      unlimited: false,
      currency: 'USD',
      totalUsd,
      usedUsd,
      remainingUsd,
      note: '基于手动初始额度减去本插件累计折算费用',
    },
    rate,
  );
}

export async function fetchProviderQuota(
  provider: RelayProvider,
  apiKey: string,
  localBilledUsd = 0,
  timeoutMs = 15_000,
): Promise<QuotaSnapshot> {
  const rate =
    provider.usdToCnyRate && provider.usdToCnyRate > 0
      ? provider.usdToCnyRate
      : DEFAULT_USD_TO_CNY_RATE;
  const mode: BillingMode = provider.billingMode ?? 'auto';

  if (mode === 'manual') {
    const manual = buildManualQuota(provider, localBilledUsd, rate);
    if (manual) return manual;
    return {
      source: 'manual',
      fetchedAt: new Date().toISOString(),
      unlimited: false,
      currency: 'USD',
      error: '当前设置为手动额度模式，请在编辑中转站中填写「手动初始额度 ($)」',
    };
  }

  if (isOpenCodeGoUrl(provider.baseUrl)) {
    const manual = buildManualQuota(provider, localBilledUsd, rate);
    if (manual) return manual;
    return {
      source: 'manual',
      fetchedAt: new Date().toISOString(),
      unlimited: true,
      currency: 'USD',
      tokenName: 'OpenCode Go 订阅',
      note: 'OpenCode Go 月度订阅制（本地按官方单价统计折算用量；也可在编辑中填写参考额度）',
    };
  }

  const headers = buildAuthHeaders(provider, apiKey);
  const order: Array<Exclude<BillingMode, 'auto' | 'manual'>> =
    mode === 'auto'
      ? ['openai-billing', 'new-api', 'openrouter', 'deepseek', 'sub2api']
      : [mode];

  const errors: string[] = [];
  for (const candidate of order) {
    let attempt: { ok: true; quota: QuotaSnapshot } | { ok: false; error: string };
    if (candidate === 'openai-billing') {
      attempt = await probeOpenAiBilling(provider, headers, apiKey, rate, timeoutMs);
    } else if (candidate === 'new-api') {
      attempt = await probeNewApi(provider, headers, apiKey, rate, timeoutMs);
    } else if (candidate === 'openrouter') {
      attempt = await probeOpenRouter(provider, headers, apiKey, rate, timeoutMs);
    } else if (candidate === 'deepseek') {
      attempt = await probeDeepSeek(provider, headers, apiKey, rate, timeoutMs);
    } else {
      attempt = await probeSub2Api(provider, headers, apiKey, rate, timeoutMs);
    }

    if (attempt.ok) {
      return attempt.quota;
    }
    errors.push(`${candidate}: ${attempt.error}`);
  }

  if (mode === 'auto') {
    const manualFallback = buildManualQuota(provider, localBilledUsd, rate);
    if (manualFallback) return manualFallback;
  }

  return {
    source: mode === 'auto' ? 'openai-billing' : mode,
    fetchedAt: new Date().toISOString(),
    unlimited: false,
    currency: 'USD',
    error: `该中转站未开放标准余额查询接口，或鉴权不适用（可在编辑中填写「手动初始额度」本地推算剩余额度）。详情: ${errors[0] ?? '未知'}`,
  };
}
