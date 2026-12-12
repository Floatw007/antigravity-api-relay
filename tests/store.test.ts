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
