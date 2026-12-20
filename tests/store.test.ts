import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RelayStore, sanitizeProviderForModel, sanitizeProviderForUi } from '../src/server/store.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'api-relay-store-test-'));
}

test('RelayStore persists with 0600 permissions and preserves apiKey on blank edit', () => {
  const dir = makeTempDir();
  try {
    const store = new RelayStore(dir);
    store.saveProvider({
      id: 'main-relay',
      name: '主力中转站',
      protocol: 'openai-chat',
      baseUrl: 'https://relay.example.com/v1/',
      authMode: 'inline',
      apiKey: 'sk-super-secret-12345678',
      defaultModel: 'gpt-5.4',
      extraHeaders: {
        'X-Custom-Token': 'tok-abcdef1234',
        'X-Public-Tag': 'dev',
      },
      enabled: true,
    });

    const providersFile = path.join(dir, 'providers.json');
    const mode = fs.statSync(providersFile).mode & 0o777;
    assert.equal(mode, 0o600);

    // Edit without re-entering apiKey -> preserves original apiKey
    const afterEdit = store.saveProvider({
      id: 'main-relay',
      name: '主力中转站-已改名',
      protocol: 'openai-chat',
      baseUrl: 'https://relay.example.com/v1',
      authMode: 'inline',
      defaultModel: 'gpt-5.4',
      enabled: true,
    });

    const raw = store.getProviderRaw('main-relay')!;
    assert.equal(raw.apiKey, 'sk-super-secret-12345678');
    assert.equal(raw.name, '主力中转站-已改名');

    const uiView = sanitizeProviderForUi(raw);
    assert.equal('apiKey' in uiView, false);
    assert.equal(uiView.hasKey, true);
    assert.equal(uiView.maskedKey, 'sk-s••••5678');
    assert.equal(uiView.extraHeaders?.['X-Custom-Token'], 'tok-••••1234');
    assert.equal(uiView.extraHeaders?.['X-Public-Tag'], 'dev');

    const modelView = sanitizeProviderForModel(raw);
    assert.equal('apiKey' in modelView, false);
    assert.equal('baseUrl' in modelView, false);
    assert.equal('extraHeaders' in modelView, false);
    assert.equal(afterEdit.defaultProviderId, 'main-relay');

    // Verify sanitized public-catalog.json written with 0600 and zero secrets/urls
    const catalogFile = path.join(dir, 'public-catalog.json');
    assert.equal(fs.existsSync(catalogFile), true);
    assert.equal(fs.statSync(catalogFile).mode & 0o777, 0o600);
    const catalogRaw = fs.readFileSync(catalogFile, 'utf8');
    assert.equal(catalogRaw.includes('sk-super-secret-12345678'), false);
    assert.equal(catalogRaw.includes('relay.example.com'), false);
    const catalog = JSON.parse(catalogRaw) as {
      providers: Array<{ id: string; name: string; defaultModel?: string }>;
    };
    assert.equal(catalog.providers.length, 1);
    assert.equal(catalog.providers[0].id, 'main-relay');
    assert.equal(catalog.providers[0].defaultModel, 'gpt-5.4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RelayStore resolves aliases, provider/model prefixes, and vendor/model OpenRouter IDs', () => {
  const dir = makeTempDir();
  try {
    const store = new RelayStore(dir);
    store.saveProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      protocol: 'openai-chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      authMode: 'env',
      envKey: 'TEST_RELAY_ENV_KEY',
      defaultModel: 'openai/gpt-4o',
      enabled: true,
      setAsDefault: true,
    });
    store.saveProvider({
      id: 'claude-hub',
      name: 'Claude Hub',
      protocol: 'anthropic',
      baseUrl: 'https://claude.example.com/v1',
      authMode: 'inline',
      apiKey: 'sk-ant-9876543210',
      defaultModel: 'claude-sonnet-4-6',
      enabled: true,
    });

    store.saveAlias({
      alias: 'sonnet',
      providerId: 'claude-hub',
      modelId: 'claude-sonnet-4-6',
      description: '主力 Claude',
    });

    // 1. Alias match
    const r1 = store.resolveTarget({ model: 'sonnet' });
    assert.equal(r1.provider.id, 'claude-hub');
    assert.equal(r1.modelId, 'claude-sonnet-4-6');

    // 2. Explicit <providerId>/<modelId>
    const r2 = store.resolveTarget({ model: 'claude-hub/claude-opus-4-6' });
    assert.equal(r2.provider.id, 'claude-hub');
    assert.equal(r2.modelId, 'claude-opus-4-6');

    // 3. OpenRouter vendor/model where vendor is NOT a provider ID -> routes to default provider with full model ID
    const r3 = store.resolveTarget({ model: 'anthropic/claude-3.7-sonnet' });
    assert.equal(r3.provider.id, 'openrouter');
    assert.equal(r3.modelId, 'anthropic/claude-3.7-sonnet');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RelayStore tracks usage-stats.json with 0600, backfills from legacy logs.json, and projects manual quota', () => {
  const dir = makeTempDir();
  try {
    const store = new RelayStore(dir);
    store.saveProvider({
      id: 'xinwang',
      name: '测试站',
      protocol: 'openai-chat',
      baseUrl: 'https://relay.example.com/v1',
      authMode: 'inline',
      apiKey: 'sk-test-12345678',
      billingMultiplier: 0.12,
      usdToCnyRate: 7.2,
      manualQuotaUsd: 10,
      enabled: true,
    });

    // Simulate legacy logs.json written before usage-stats.json existed
    fs.writeFileSync(
      path.join(dir, 'logs.json'),
      JSON.stringify([
        {
          id: 'legacy-1',
          timestamp: new Date().toISOString(),
          source: 'agent',
          providerId: 'xinwang',
          providerName: '测试站',
          modelId: 'gpt-6.3-astra',
          protocol: 'openai-chat',
          latencyMs: 1200,
          status: 'ok',
          totalTokens: 10000,
        },
      ]),
      { mode: 0o600 },
    );

    const state = store.getStateForUi();
    assert.equal(state.usage.total.requests, 1);
    assert.equal(state.usage.total.totalTokens, 10000);
    assert.ok(state.usage.total.billedCny > 0);

    const usageMode = fs.statSync(path.join(dir, 'usage-stats.json')).mode & 0o777;
    assert.equal(usageMode, 0o600);

    // Manual quota dynamically subtracts local billed USD
    const pUi = state.providers[0];
    assert.equal(pUi.lastQuota?.source, 'manual');
    assert.equal(pUi.lastQuota?.totalUsd, 10);
    assert.ok((pUi.lastQuota?.remainingUsd ?? 10) < 10);

    // Record another call and verify custom pricing override
    store.saveModelPricing('xinwang', 'gpt-6.3-astra', { inputPerMillion: 2, outputPerMillion: 10 });
    store.recordCallAndLog({
      source: 'playground',
      providerId: 'xinwang',
      providerName: '测试站',
      modelId: 'gpt-6.3-astra',
      protocol: 'openai-chat',
      latencyMs: 500,
      status: 'ok',
      promptTokens: 50000,
      completionTokens: 10000,
    });

    const after = store.getStateForUi();
    assert.equal(after.usage.total.requests, 2);
    assert.equal(after.usage.total.totalTokens, 70000);
    assert.equal(after.usage.byModel[0].unitPrice?.source, 'custom');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
