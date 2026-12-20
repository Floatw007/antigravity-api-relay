import type { ModelPrice, ResolvedModelPrice } from './types.js';

export const DEFAULT_USD_TO_CNY_RATE = 7.2;
export const DEFAULT_BILLING_MULTIPLIER = 1;

// Reference API prices (USD per 1M tokens)
const BUILTIN_PRICING: Record<string, ModelPrice> = {
  // GPT-6 / 5 / 4 / o-series
  'gpt-6.3-astra': { inputPerMillion: 8, outputPerMillion: 40 },
  'gpt-6.2-astra': { inputPerMillion: 8, outputPerMillion: 40 },
  'gpt-6-astra': { inputPerMillion: 8, outputPerMillion: 40 },
  'gpt-6.2-sol': { inputPerMillion: 5, outputPerMillion: 20 },
  'gpt-6.1-sol': { inputPerMillion: 5, outputPerMillion: 20 },
  'gpt-6-sol': { inputPerMillion: 5, outputPerMillion: 20 },
  'gpt-6.1-terra': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-5.6-terra': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-6': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-5.6': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-5.5': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-5.4': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-5': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-4.1': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-6-luna': { inputPerMillion: 1.5, outputPerMillion: 6 },
  'gpt-5.6-luna': { inputPerMillion: 1.5, outputPerMillion: 6 },
  'gpt-5.6-sol': { inputPerMillion: 5, outputPerMillion: 20 },
  'gpt-5.3-codex-spark': { inputPerMillion: 2, outputPerMillion: 8 },
  'codex-auto-review': { inputPerMillion: 2, outputPerMillion: 8 },
  'gpt-5.4-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-5-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4o-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  'gpt-4.1-nano': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  'gpt-5-nano': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  o3: { inputPerMillion: 2, outputPerMillion: 8 },
  'o4-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  'o3-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },

  // Claude series
  'claude-opus-5-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-6': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4-5': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-opus-4': { inputPerMillion: 5, outputPerMillion: 25 },
  'claude-sonnet-5-5': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4-6': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4-5': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-sonnet-4': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-7-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-sonnet': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-haiku-4-5': { inputPerMillion: 0.8, outputPerMillion: 4 },
  'claude-3-5-haiku': { inputPerMillion: 0.8, outputPerMillion: 4 },

  // Gemini series
  'gemini-4-neon': { inputPerMillion: 3, outputPerMillion: 15 },
  'gemini-4-carbon': { inputPerMillion: 2, outputPerMillion: 10 },
  'gemini-4-argon': { inputPerMillion: 2, outputPerMillion: 10 },
  'gemini-4-hydrogen': { inputPerMillion: 1.5, outputPerMillion: 7.5 },
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10 },
  'gemini-3-pro': { inputPerMillion: 1.25, outputPerMillion: 10 },
  'gemini-2.5-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gemini-2.0-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gemini-3-flash': { inputPerMillion: 0.15, outputPerMillion: 0.6 },

  // DeepSeek / Qwen / Kimi / GLM
  'deepseek-r1': { inputPerMillion: 0.55, outputPerMillion: 2.19 },
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19 },
  'deepseek-v3': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'deepseek-v4': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'qwen-max': { inputPerMillion: 1.6, outputPerMillion: 6.4 },
  'qwen3-max': { inputPerMillion: 1.6, outputPerMillion: 6.4 },
  'qwen4-max': { inputPerMillion: 1.6, outputPerMillion: 6.4 },
  'qwen-plus': { inputPerMillion: 0.4, outputPerMillion: 1.2 },
  'qwen-coder': { inputPerMillion: 0.4, outputPerMillion: 1.2 },
  'kimi-k2': { inputPerMillion: 0.6, outputPerMillion: 2.5 },
  'kimi-k3': { inputPerMillion: 0.6, outputPerMillion: 2.5 },
  'glm-4': { inputPerMillion: 1, outputPerMillion: 3 },
  'glm-5': { inputPerMillion: 1, outputPerMillion: 3 },
};

function normalizeModelId(modelId: string): string {
  let s = modelId.trim().toLowerCase();
  const slashIdx = s.indexOf('/');
  if (slashIdx > 0) {
    s = s.slice(slashIdx + 1);
  }
  s = s.replace(/^models\//, '');
  s = s.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/g, '$1-$2');
  s = s.replace(/(claude-\d+)\.(\d+)-(sonnet|opus|haiku)/g, '$1-$2-$3');
  return s;
}

export function resolveModelPrice(
  modelId: string,
  customPricing?: Record<string, ModelPrice>,
): ResolvedModelPrice | undefined {
  const raw = modelId.trim();
  if (!raw) return undefined;

  if (customPricing) {
    const lowerRaw = raw.toLowerCase();
    for (const [k, v] of Object.entries(customPricing)) {
      if (
        k.trim().toLowerCase() === lowerRaw &&
        Number.isFinite(v.inputPerMillion) &&
        Number.isFinite(v.outputPerMillion)
      ) {
        return {
          inputPerMillion: v.inputPerMillion,
          outputPerMillion: v.outputPerMillion,
          source: 'custom',
        };
      }
    }
  }

  const normalized = normalizeModelId(raw);
  if (BUILTIN_PRICING[normalized]) {
    return { ...BUILTIN_PRICING[normalized], source: 'builtin' };
  }

  let bestKey = '';
  for (const key of Object.keys(BUILTIN_PRICING)) {
    if (
      (normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}.`)) &&
      key.length > bestKey.length
    ) {
      bestKey = key;
    }
  }
  if (bestKey) {
    return { ...BUILTIN_PRICING[bestKey], source: 'builtin' };
  }

  return undefined;
}

export interface CostCalculationResult {
  priced: boolean;
  estimatedSplit: boolean;
  officialUsd: number;
  billedUsd: number;
  billedCny: number;
  unitPrice?: ResolvedModelPrice;
}

export function calculateCost(params: {
  modelId: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  billingMultiplier?: number;
  usdToCnyRate?: number;
  customPricing?: Record<string, ModelPrice>;
}): CostCalculationResult {
  const unitPrice = resolveModelPrice(params.modelId, params.customPricing);
  if (!unitPrice) {
    return {
      priced: false,
      estimatedSplit: false,
      officialUsd: 0,
      billedUsd: 0,
      billedCny: 0,
    };
  }

  const inTok = Number.isFinite(params.promptTokens) && (params.promptTokens ?? 0) > 0 ? params.promptTokens! : 0;
  const outTok =
    Number.isFinite(params.completionTokens) && (params.completionTokens ?? 0) > 0
      ? params.completionTokens!
      : 0;
  const totTok = Number.isFinite(params.totalTokens) && (params.totalTokens ?? 0) > 0 ? params.totalTokens! : 0;

  let officialUsd = 0;
  let estimatedSplit = false;

  if (inTok > 0 || outTok > 0) {
    officialUsd =
      (inTok * unitPrice.inputPerMillion + outTok * unitPrice.outputPerMillion) / 1_000_000;
  } else if (totTok > 0) {
    estimatedSplit = true;
    const avgPerMillion = (unitPrice.inputPerMillion + unitPrice.outputPerMillion) / 2;
    officialUsd = (totTok * avgPerMillion) / 1_000_000;
  }

  const multiplier =
    Number.isFinite(params.billingMultiplier) && (params.billingMultiplier ?? 0) > 0
      ? params.billingMultiplier!
      : DEFAULT_BILLING_MULTIPLIER;
  const rate =
    Number.isFinite(params.usdToCnyRate) && (params.usdToCnyRate ?? 0) > 0
      ? params.usdToCnyRate!
      : DEFAULT_USD_TO_CNY_RATE;

  const billedUsd = officialUsd * multiplier;
  const billedCny = billedUsd * rate;

  return {
    priced: true,
    estimatedSplit,
    officialUsd,
    billedUsd,
    billedCny,
    unitPrice,
  };
}

export function formatMoney(val: number, digits = 4): string {
  if (!Number.isFinite(val)) return '0';
  return val.toFixed(digits);
}
