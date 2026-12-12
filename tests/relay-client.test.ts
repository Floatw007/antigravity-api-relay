import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { listRemoteModels, sendChatRequest } from '../src/server/relay-client.js';
import type { RelayProvider } from '../src/server/types.js';

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function startMockRelay(): Promise<{
  baseUrl: string;
  requests: RecordedReq[];
  close: () => Promise<void>;
}> {
  const requests: RecordedReq[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      body,
    });

    res.setHeader('Content-Type', 'application/json');

    if (req.url === '/fail-auth/v1/models') {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: 'Invalid token sk-leak-test' } }));
      return;
    }

    if (req.method === 'GET' && (req.url === '/v1/models' || req.url === '/models')) {
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.4' }, { id: 'claude-sonnet-4-6' }] }));
      return;
    }

    if (req.method === 'GET' && req.url === '/gemini/v1beta/models') {
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.5-pro' }] }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'openai-chat-reply' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/responses') {
      res.end(
        JSON.stringify({
          output_text: 'openai-responses-reply',
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/messages') {
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'anthropic-reply' }],
          usage: { input_tokens: 14, output_tokens: 7 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/gemini/v1beta/models/gemini-2.5-pro:generateContent') {
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'gemini-reply' }] } }],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 4, totalTokenCount: 12 },
        }),
      );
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
        requests,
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
    baseUrl: 'http://127.0.0.1',
    authMode: 'inline',
    apiKey: 'sk-test-secret',
    enabled: true,
    cachedModels: [],
    manualModels: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('relay-client supports all 4 protocols and redacts secret in error messages', async () => {
  const mock = await startMockRelay();
  try {
    // 1. OpenAI Chat + /models
    const pChat = makeProvider({ protocol: 'openai-chat', baseUrl: `${mock.baseUrl}/v1` });
    const models = await listRemoteModels(pChat, 'sk-test-secret');
    assert.deepEqual(models.models, ['claude-sonnet-4-6', 'gpt-5.4']);

    const resChat = await sendChatRequest(pChat, 'sk-test-secret', {
      modelId: 'gpt-5.4',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(resChat.text, 'openai-chat-reply');
    assert.equal(resChat.usage.totalTokens, 15);

    // 2. OpenAI Responses
    const pResp = makeProvider({ protocol: 'openai-responses', baseUrl: `${mock.baseUrl}/v1` });
    const resResp = await sendChatRequest(pResp, 'sk-test-secret', {
      modelId: 'gpt-5.4',
      messages: [
        { role: 'system', content: 'be concise' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.equal(resResp.text, 'openai-responses-reply');
    assert.equal(resResp.usage.totalTokens, 18);

    // 3. Anthropic
    const pAnt = makeProvider({ protocol: 'anthropic', baseUrl: `${mock.baseUrl}/v1` });
    const resAnt = await sendChatRequest(pAnt, 'sk-ant-secret', {
      modelId: 'claude-sonnet-4-6',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    });
    assert.equal(resAnt.text, 'anthropic-reply');
    assert.equal(resAnt.usage.totalTokens, 21);

    const lastAntReq = mock.requests[mock.requests.length - 1];
    assert.equal(lastAntReq.headers['x-api-key'], 'sk-ant-secret');
    assert.equal(lastAntReq.headers['anthropic-version'], '2023-06-01');

    // 4. Gemini Native
    const pGem = makeProvider({ protocol: 'gemini', baseUrl: `${mock.baseUrl}/gemini` });
    const gemModels = await listRemoteModels(pGem, 'gm-key');
    assert.deepEqual(gemModels.models, ['gemini-2.5-pro']);

    const resGem = await sendChatRequest(pGem, 'gm-key', {
      modelId: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(resGem.text, 'gemini-reply');
    assert.equal(resGem.usage.totalTokens, 12);

    // 5. Auth error redacts API key
    const pFail = makeProvider({ protocol: 'openai-chat', baseUrl: `${mock.baseUrl}/fail-auth/v1` });
    await assert.rejects(
      () => listRemoteModels(pFail, 'sk-leak-test'),
      (err: Error) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(err.message.includes('sk-leak-test'), false);
        assert.match(err.message, /\[REDACTED\]/);
        return true;
      },
    );
  } finally {
    await mock.close();
  }
});
