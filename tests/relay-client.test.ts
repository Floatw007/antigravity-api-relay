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
      const parsed = JSON.parse(body || '{}');
      if (parsed.stream) {
        if (parsed.stream_options && req.headers['x-reject-stream-options'] === '1') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
          return;
        }
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'think-' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'stream-' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'chat' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'openai-chat-reply' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/responses') {
      const parsed = JSON.parse(body || '{}');
      if (parsed.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'stream-' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'resp' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.end(
        JSON.stringify({
          output_text: 'openai-responses-reply',
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/messages') {
      const parsed = JSON.parse(body || '{}');
      if (parsed.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 11 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'stream-' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ant' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 5 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'anthropic-reply' }],
          usage: { input_tokens: 14, output_tokens: 7 },
        }),
      );
      return;
    }

    if (req.method === 'POST' && req.url === '/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'stream-' }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'gem' }] } }], usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, totalTokenCount: 8 } })}\n\n`);
      res.end();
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

    // 6. SSE Streaming across all 4 protocols + stream_options fallback
    const pStreamChat = makeProvider({
      protocol: 'openai-chat',
      baseUrl: `${mock.baseUrl}/v1`,
      extraHeaders: { 'x-reject-stream-options': '1' },
    });
    const chatChunks: string[] = [];
    const chatReason: string[] = [];
    const streamChatRes = await sendChatRequest(pStreamChat, 'sk-test-secret', {
      modelId: 'gpt-5.4',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => {
        if (d.text) chatChunks.push(d.text);
        if (d.reasoning) chatReason.push(d.reasoning);
      },
    });
    assert.equal(streamChatRes.text, 'stream-chat');
    assert.deepEqual(chatChunks, ['stream-', 'chat']);
    assert.deepEqual(chatReason, ['think-']);
    assert.equal(streamChatRes.usage.totalTokens, 10);

    const respChunks: string[] = [];
    const streamRespRes = await sendChatRequest(pResp, 'sk-test-secret', {
      modelId: 'gpt-5.4',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => d.text && respChunks.push(d.text),
    });
    assert.equal(streamRespRes.text, 'stream-resp');
    assert.equal(streamRespRes.usage.totalTokens, 13);

    const antChunks: string[] = [];
    const streamAntRes = await sendChatRequest(pAnt, 'sk-ant-secret', {
      modelId: 'claude-sonnet-4-6',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => d.text && antChunks.push(d.text),
    });
    assert.equal(streamAntRes.text, 'stream-ant');
    assert.equal(streamAntRes.usage.totalTokens, 16);

    const gemChunks: string[] = [];
    const streamGemRes = await sendChatRequest(pGem, 'gm-key', {
      modelId: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
      onDelta: (d) => d.text && gemChunks.push(d.text),
    });
    assert.equal(streamGemRes.text, 'stream-gem');
    assert.equal(streamGemRes.usage.totalTokens, 8);
  } finally {
    await mock.close();
  }
});

test('relay-client discovers per-model routes/pricing and injects OpenCode Go session headers', async () => {
  const seenHeaders: Array<{ url: string; ua?: string; session?: string }> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const url = req.url ?? '';
    seenHeaders.push({
      url,
      ua: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      session:
        typeof req.headers['x-opencode-session'] === 'string'
          ? req.headers['x-opencode-session']
          : undefined,
    });
    res.setHeader('Content-Type', 'application/json');

    const basePrefix = `http://127.0.0.1:${(server.address() as { port: number }).port}/opencode.ai/inference/go`;
    if (req.method === 'GET' && url === '/opencode.ai/inference/go/openai/v1/models') {
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'deepseek-v4.1-flash',
              type: 'chat',
              recommended_api: 'chat-completions',
              api: { 'chat-completions': { base_url: `${basePrefix}/openai/v1` } },
              cost: { text: { input: { price: 0.15 }, output: { price: 0.6 } } },
            },
            {
              id: 'subq-savant-1.4-free',
              type: 'chat',
              recommended_api: 'responses',
              api: { responses: { base_url: `${basePrefix}/openai/v1` } },
              cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            },
            {
              id: 'claude-haiku-5-5',
              type: 'chat',
              recommended_api: 'messages',
              api: { messages: { base_url: `${basePrefix}/anthropic/v1` } },
              cost: { text: { input: { price: 0.1 }, output: { price: 0.5 } } },
            },
            {
              id: 'gemini-4-argon',
              type: 'chat',
              recommended_api: 'interactions',
              api: {
                'generate-content': { base_url: `${basePrefix}/google/v1beta` },
                interactions: { base_url: `${basePrefix}/google/v1beta` },
              },
              cost: { text: { input: { price: 4 }, output: { price: 20 } } },
            },
            { id: 'text-embedding-3-small', type: 'embedding' },
            { id: 'gpt-6-luna-decision', type: 'decision' },
          ],
        }),
      );
      return;
    }

    if (req.method === 'POST' && url === '/opencode.ai/inference/go/openai/v1/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { content: 'go-chat' } }], usage: { total_tokens: 5 } }));
      return;
    }
    if (req.method === 'POST' && url === '/opencode.ai/inference/go/openai/v1/responses') {
      res.end(JSON.stringify({ output_text: 'go-resp', usage: { total_tokens: 6 } }));
      return;
    }
    if (req.method === 'POST' && url === '/opencode.ai/inference/go/anthropic/v1/messages') {
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'go-ant' }], usage: { input_tokens: 3, output_tokens: 4 } }));
      return;
    }
    if (req.method === 'POST' && url === '/opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent') {
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'go-gem' }] } }], usageMetadata: { totalTokenCount: 7 } }));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'unexpected route: ' + url }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const goOpenAiBase = `http://127.0.0.1:${port}/opencode.ai/inference/go/openai/v1`;

  try {
    const provider = makeProvider({
      id: 'opencode-go',
      name: 'OpenCode Go',
      protocol: 'openai-chat',
      baseUrl: goOpenAiBase,
      apiKey: 'go-secret',
    });

    const catalog = await listRemoteModels(provider, 'go-secret');
    assert.deepEqual(catalog.models, [
      'claude-haiku-5-5',
      'deepseek-v4.1-flash',
      'gemini-4-argon',
      'subq-savant-1.4-free',
    ]);
    assert.equal(catalog.modelRoutes?.['deepseek-v4.1-flash']?.protocol, 'openai-chat');
    assert.equal(catalog.modelRoutes?.['subq-savant-1.4-free']?.protocol, 'openai-responses');
    assert.equal(catalog.modelRoutes?.['claude-haiku-5-5']?.protocol, 'anthropic');
    assert.equal(catalog.modelRoutes?.['claude-haiku-5-5']?.baseUrl, `http://127.0.0.1:${port}/opencode.ai/inference/go/anthropic/v1`);
    assert.equal(catalog.modelRoutes?.['gemini-4-argon']?.protocol, 'gemini');
    assert.equal(catalog.modelRoutes?.['gemini-4-argon']?.baseUrl, `http://127.0.0.1:${port}/opencode.ai/inference/go/google/v1beta`);
    assert.deepEqual(catalog.discoveredPricing?.['subq-savant-1.4-free'], { inputPerMillion: 0, outputPerMillion: 0 });
    assert.deepEqual(catalog.discoveredPricing?.['deepseek-v4.1-flash'], { inputPerMillion: 0.15, outputPerMillion: 0.6 });

    provider.modelRoutes = catalog.modelRoutes;

    const r1 = await sendChatRequest(provider, 'go-secret', {
      modelId: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'ses_test_go',
    });
    assert.equal(r1.text, 'go-chat');

    const r2 = await sendChatRequest(provider, 'go-secret', {
      modelId: 'subq-savant-1.4-free',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'ses_test_go',
    });
    assert.equal(r2.text, 'go-resp');

    const r3 = await sendChatRequest(provider, 'go-secret', {
      modelId: 'claude-haiku-5-5',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'ses_test_go',
    });
    assert.equal(r3.text, 'go-ant');

    const r4 = await sendChatRequest(provider, 'go-secret', {
      modelId: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'ses_test_go',
    });
    assert.equal(r4.text, 'go-gem');

    for (const h of seenHeaders) {
      assert.match(h.ua ?? '', /antigravity-api-relay\//);
      assert.ok(h.session && h.session.length > 0);
    }
    const chatReqHeaders = seenHeaders.slice(1);
    assert.ok(chatReqHeaders.every((h) => h.session === 'ses_test_go'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('relay-client sends reasoningEffort across all 4 protocols, falls back on 400, and splits Gemini thoughts', async () => {
  const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
  let chatRejectReasoning = true;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    seenBodies.push({ url: req.url ?? '', body: parsed });

    if (req.url === '/v1/chat/completions') {
      if (chatRejectReasoning && parsed.reasoning_effort !== undefined) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok-chat' } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }

    if (req.url === '/v1/responses') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ output_text: 'ok-resp', usage: { total_tokens: 5 } }));
      return;
    }

    if (req.url === '/v1/messages') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'ok-ant' }], usage: { input_tokens: 2, output_tokens: 3 } }));
      return;
    }

    if (req.url === '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'step1-', thought: true }] } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'answer' }] } }], usageMetadata: { totalTokenCount: 9 } })}\n\n`,
      );
      res.end();
      return;
    }

    res.statusCode = 404;
    res.end('{}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

  try {
    // 1. OpenAI Chat: sends reasoning_effort, gracefully falls back on 400
    const chatRes = await sendChatRequest(
      makeProvider({ protocol: 'openai-chat', baseUrl }),
      'k',
      {
        modelId: 'gpt-5.4',
        messages: [{ role: 'user', content: 'hi' }],
        reasoningEffort: 'high',
        onDelta: () => {},
      },
    );
    assert.equal(chatRes.text, 'ok-chat');
    assert.equal(seenBodies[0].body.reasoning_effort, 'high');
    assert.equal(seenBodies[1].body.reasoning_effort, undefined);

    // 2. OpenAI Responses: sends reasoning.effort
    await sendChatRequest(
      makeProvider({ protocol: 'openai-responses', baseUrl }),
      'k',
      {
        modelId: 'gpt-5.4',
        messages: [{ role: 'user', content: 'hi' }],
        reasoningEffort: 'medium',
      },
    );
    const respReq = seenBodies.find((b) => b.url === '/v1/responses')!;
    assert.deepEqual(respReq.body.reasoning, { effort: 'medium' });

    // 3. Anthropic: sends thinking budget and strips custom temperature
    await sendChatRequest(
      makeProvider({ protocol: 'anthropic', baseUrl }),
      'k',
      {
        modelId: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.4,
        maxTokens: 2048,
        reasoningEffort: 'low',
      },
    );
    const antReq = seenBodies.find((b) => b.url === '/v1/messages')!;
    assert.deepEqual(antReq.body.thinking, { type: 'enabled', budget_tokens: 2048 });
    assert.equal(antReq.body.temperature, undefined);
    assert.equal(antReq.body.max_tokens, 4096);

    // 4. Gemini: sends thinkingConfig + includeThoughts and separates thought deltas
    const gemReasons: string[] = [];
    const gemTexts: string[] = [];
    const gemRes = await sendChatRequest(
      makeProvider({ protocol: 'gemini', baseUrl: baseUrl.replace('/v1', '') }),
      'k',
      {
        modelId: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'hi' }],
        reasoningEffort: 'high',
        onDelta: (d) => {
          if (d.reasoning) gemReasons.push(d.reasoning);
          if (d.text) gemTexts.push(d.text);
        },
      },
    );
    const gemReq = seenBodies.find((b) => b.url.includes('streamGenerateContent'))!;
    assert.deepEqual((gemReq.body.generationConfig as Record<string, unknown>).thinkingConfig, {
      thinkingBudget: 24576,
      includeThoughts: true,
    });
    assert.deepEqual(gemReasons, ['step1-']);
    assert.deepEqual(gemTexts, ['answer']);
    assert.equal(gemRes.text, 'answer');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
