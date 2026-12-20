import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateCost, resolveModelPrice } from '../src/server/pricing.js';

test('pricing engine resolves builtin models, custom overrides, and calculates multiplier + CNY cost', () => {
  const builtin = resolveModelPrice('gpt-6.3-astra');
  assert.ok(builtin);
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.inputPerMillion, 8);
  assert.equal(builtin.outputPerMillion, 40);

  const claude = resolveModelPrice('anthropic/claude-sonnet-4.6');
  assert.ok(claude);
  assert.equal(claude.inputPerMillion, 3);
  assert.equal(claude.outputPerMillion, 15);

  const custom = resolveModelPrice('gpt-6.3-astra', {
    'gpt-6.3-astra': { inputPerMillion: 4, outputPerMillion: 20 },
  });
  assert.ok(custom);
  assert.equal(custom.source, 'custom');
  assert.equal(custom.inputPerMillion, 4);

  // 1M input ($8) + 0.5M output ($20) = $28 official * 0.12x = $3.36 * 7.2 = ¥24.192
  const calc = calculateCost({
    modelId: 'gpt-6.3-astra',
    promptTokens: 1_000_000,
    completionTokens: 500_000,
    billingMultiplier: 0.12,
    usdToCnyRate: 7.2,
  });
  assert.equal(calc.priced, true);
  assert.equal(calc.estimatedSplit, false);
  assert.ok(Math.abs(calc.officialUsd - 28) < 1e-9);
  assert.ok(Math.abs(calc.billedUsd - 3.36) < 1e-9);
  assert.ok(Math.abs(calc.billedCny - 24.192) < 1e-9);
});

test('pricing engine handles total-only fallback and unknown models safely', () => {
  const blended = calculateCost({
    modelId: 'gpt-6.3-astra',
    totalTokens: 1_000_000,
    billingMultiplier: 1,
    usdToCnyRate: 7.2,
  });
  assert.equal(blended.priced, true);
  assert.equal(blended.estimatedSplit, true);
  assert.ok(Math.abs(blended.officialUsd - 24) < 1e-9);

  const unknown = calculateCost({
    modelId: 'totally-unknown-custom-model-xyz',
    promptTokens: 1000,
    completionTokens: 500,
  });
  assert.equal(unknown.priced, false);
  assert.equal(unknown.officialUsd, 0);
  assert.equal(unknown.billedUsd, 0);
  assert.equal(unknown.billedCny, 0);

  const freeCustom = calculateCost({
    modelId: 'subq-savant-1.4-free',
    promptTokens: 1200,
    completionTokens: 300,
    customPricing: {
      'subq-savant-1.4-free': { inputPerMillion: 0, outputPerMillion: 0 },
    },
  });
  assert.equal(freeCustom.priced, true);
  assert.equal(freeCustom.unitPrice?.source, 'custom');
  assert.equal(freeCustom.officialUsd, 0);
  assert.equal(freeCustom.billedUsd, 0);
  assert.equal(freeCustom.billedCny, 0);
});
