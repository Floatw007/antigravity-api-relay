import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchProviderQuota } from '../src/server/quota-client.js';
import { summarizeSharedQuotas } from '../src/shared/quota-summary.js';
import type { RelayProvider } from '../src/server/types.js';

function startMockBillingServer(): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = req.url ?? '';

    // OpenAI Billing
    if (url === '/oai/v1/dashboard/billing/subscription') {
      res.end(
        JSON.stringify({
          hard_limit_usd: 50,
          access_until: 1893456000,
        }),
      );
      return;
    }
    if (url.startsWith('/oai/v1/dashboard/billing/usage')) {
      // 1234 cents = $12.34
      res.end(JSON.stringify({ total_usage: 1234 }));
      return;
    }

    // New-API /api/usage/token
    if (url === '/api/usage/token') {
      if (req.headers.authorization === 'Bearer sk-unlimited') {
        res.end(JSON.stringify({ code: true, data: { unlimited_quota: true, name: 'VIP' } }));
        return;
      }
      if (req.headers.authorization === 'Bearer sk-bad-leak') {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'invalid sk-bad-leak' }));
        return;
      }
      res.end(
        JSON.stringify({
          code: true,
          data: {
            name: 'MainKey',
            total_granted: 10_000_000, // $20 at 500k/USD
            total_used: 2_500_000, // $5
            total_available: 7_500_000, // $15
            unlimited_quota: false,
            expires_at: 0,
          },
        }),
      );
      return;
    }

    // OpenRouter credits
    if (url === '/or/v1/credits') {
      res.end(JSON.stringify({ data: { total_credits: 40, total_usage: 10 } }));
      return;
    }

    // DeepSeek CNY balance
    if (url === '/user/balance') {
      res.end(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '72.00' }] }));
      return;
    }

    // Sub2API
    if (url === '/v1/usage') {
      if (req.headers.authorization === 'Bearer sk-sub-wallet') {
        res.end(
          JSON.stringify({
            balance: 111.0218403,
            remaining: 111.0218403,
            planName: '钱包余额',
            unit: 'USD',
            usage: {
              today: { actual_cost: 0.3932, total_tokens: 120442 },
              total: { actual_cost: 0.9781, total_tokens: 265384 },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ remaining: 18.5, limit: 25, used: 6.5, unit: 'USD' }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function makeProvider(overrides: Partial<RelayProvider>): RelayProvider {
  const now = new Date().toISOString();
  return {
    id: 'p1',
    name: 'Test Relay',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1/v1',
    authMode: 'inline',
    apiKey: 'sk-test',
    enabled: true,
    cachedModels: [],
    manualModels: [],
    usdToCnyRate: 7.2,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('quota-client fetches OpenAI Billing, New-API, OpenRouter, DeepSeek, Sub2API, and manual fallback', async () => {
  const mock = await startMockBillingServer();
  try {
    // 1. OpenAI Billing
    const qOai = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/oai/v1`, billingMode: 'openai-billing' }),
      'sk-test',
    );
    assert.equal(qOai.source, 'openai-billing');
    assert.equal(qOai.totalUsd, 50);
    assert.equal(qOai.usedUsd, 12.34);
    assert.ok(Math.abs((qOai.remainingUsd ?? 0) - 37.66) < 1e-6);
    assert.ok(Math.abs((qOai.remainingCny ?? 0) - 37.66 * 7.2) < 1e-5);

    // 2. New-API
    const qNewApi = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'new-api', quotaPerUsd: 500_000 }),
      'sk-test',
    );
    assert.equal(qNewApi.source, 'new-api');
    assert.equal(qNewApi.totalUsd, 20);
    assert.equal(qNewApi.usedUsd, 5);
    assert.equal(qNewApi.remainingUsd, 15);
    assert.equal(qNewApi.tokenName, 'MainKey');

    const qUnlim = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'new-api' }),
      'sk-unlimited',
    );
    assert.equal(qUnlim.unlimited, true);

    // 3. OpenRouter
    const qOr = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/or/v1`, billingMode: 'openrouter' }),
      'sk-test',
    );
    assert.equal(qOr.source, 'openrouter');
    assert.equal(qOr.remainingUsd, 30);

    // 4. DeepSeek (CNY -> USD)
    const qDs = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'deepseek', usdToCnyRate: 7.2 }),
      'sk-test',
    );
    assert.equal(qDs.source, 'deepseek');
    assert.equal(qDs.currency, 'CNY');
    assert.equal(qDs.remainingCny, 72);
    assert.equal(qDs.remainingUsd, 10);

    // 5. Sub2API
    const qSub = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'sub2api' }),
      'sk-test',
    );
    assert.equal(qSub.source, 'sub2api');
    assert.equal(qSub.remainingUsd, 18.5);

    // 6. Manual fallback when remote unsupported
    const qManual = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/none/v1`, billingMode: 'manual', manualQuotaUsd: 25 }),
      'sk-test',
      3.5,
    );
    assert.equal(qManual.source, 'manual');
    assert.equal(qManual.totalUsd, 25);
    assert.equal(qManual.usedUsd, 3.5);
    assert.equal(qManual.remainingUsd, 21.5);

    // 7. Secret redaction in error message
    const qErr = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'new-api' }),
      'sk-bad-leak',
    );
    assert.ok(qErr.error);
    assert.equal(qErr.error.includes('sk-bad-leak'), false);

    // 8. Sub2API shared wallet metadata & per-key usage
    const qWallet = await fetchProviderQuota(
      makeProvider({ baseUrl: `${mock.baseUrl}/v1`, billingMode: 'sub2api' }),
      'sk-sub-wallet',
    );
    assert.equal(qWallet.source, 'sub2api');
    assert.equal(qWallet.quotaScope, 'account');
    assert.equal(qWallet.tokenName, '钱包余额');
    assert.ok(Math.abs((qWallet.keyUsedUsd ?? 0) - 0.9781) < 1e-6);
    assert.ok(Math.abs((qWallet.keyTodayUsedUsd ?? 0) - 0.3932) < 1e-6);
    assert.equal(qWallet.keyTotalTokens, 265384);
  } finally {
    await mock.close();
  }
});

test('summarizeSharedQuotas deduplicates shared same-origin account wallets without merging distinct accounts', () => {
  // 1. Two Sub2API groups sharing one $111.02 wallet (even with small refresh drift) + 1 subscription
  const deduped = summarizeSharedQuotas([
    {
      id: 'pool_pro',
      name: 'RelayA_pro',
      baseUrl: 'https://relay.example.com/v1',
      enabled: true,
      usdToCnyRate: 7.2,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:00:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 111.02,
        remainingCny: 111.02 * 7.2,
      },
    },
    {
      id: 'pool_free',
      name: 'RelayA_free',
      baseUrl: 'https://relay.example.com/v1',
      enabled: true,
      usdToCnyRate: 7.2,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:05:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 110.8,
        remainingCny: 110.8 * 7.2,
      },
    },
    {
      id: 'opencode-go',
      name: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/inference/go/openai/v1',
      enabled: true,
      lastQuota: {
        source: 'manual',
        fetchedAt: '2026-12-14T10:05:00.000Z',
        unlimited: true,
      },
    },
  ]);

  assert.equal(deduped.walletCount, 1);
  assert.equal(deduped.providerCount, 2);
  assert.equal(deduped.dedupedCount, 1);
  assert.equal(deduped.unlimitedCount, 1);
  assert.ok(Math.abs(deduped.totalRemainingUsd - 110.8) < 1e-6);
  assert.deepEqual(deduped.sharedPeersByProviderId.pool_pro.peerIds, ['pool_free']);
  assert.equal(deduped.sharedPeersByProviderId.pool_free.isPrimary, true);
  assert.equal(deduped.sharedPeersByProviderId.pool_pro.isPrimary, false);

  // 2. Two truly distinct accounts on the same origin ($111 vs $10) stay separate
  const distinctAccounts = summarizeSharedQuotas([
    {
      id: 'acct-a',
      name: '账号A',
      baseUrl: 'https://relay.example.com/v1',
      enabled: true,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:00:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 111,
        remainingCny: 799.2,
      },
    },
    {
      id: 'acct-b',
      name: '账号B',
      baseUrl: 'https://relay.example.com/v1',
      enabled: true,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:00:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 10,
        remainingCny: 72,
      },
    },
  ]);
  assert.equal(distinctAccounts.walletCount, 2);
  assert.equal(distinctAccounts.dedupedCount, 0);
  assert.equal(distinctAccounts.totalRemainingUsd, 121);
  assert.deepEqual(distinctAccounts.sharedPeersByProviderId, {});

  // 3. Explicit accountGroup forces separation even with identical balances
  const explicitSeparated = summarizeSharedQuotas([
    {
      id: 'p1',
      name: '池1',
      baseUrl: 'https://relay.example.com/v1',
      accountGroup: 'acct-1',
      enabled: true,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:00:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 50,
        remainingCny: 360,
      },
    },
    {
      id: 'p2',
      name: '池2',
      baseUrl: 'https://relay.example.com/v1',
      accountGroup: 'acct-2',
      enabled: true,
      lastQuota: {
        source: 'sub2api',
        fetchedAt: '2026-12-14T10:00:00.000Z',
        unlimited: false,
        quotaScope: 'account',
        remainingUsd: 50,
        remainingCny: 360,
      },
    },
  ]);
  assert.equal(explicitSeparated.walletCount, 2);
  assert.equal(explicitSeparated.totalRemainingUsd, 100);
});
