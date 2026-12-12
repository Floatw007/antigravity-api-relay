import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const DEPLOYED_SERVER = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'plugins',
  'api-relay',
  'server',
  'mcp-server.mjs',
);

function startMockRelay(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'model-alpha' }, { id: 'model-beta' }] }));
      return;
    }

    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(bodyText);
      res.end(
        JSON.stringify({
          choices: [{ message: { content: `reply-from:${parsed.model}` } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end('{}');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('Deployed MCP server exposes UI entrypoints, app-only visibility, self-contained HTML, and full routing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'api-relay-mcp-test-'));
  const mock = await startMockRelay();

  const transport = new StdioClientTransport({
    command: 'node',
    args: [DEPLOYED_SERVER, `--data-dir=${dataDir}`],
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, {});

  try {
    await client.connect(transport);

    // 1. Verify tools & metadata
    const toolsList = await client.listTools();
    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));

    const openTool = byName.get('open_relay_manager');
    assert.ok(openTool, 'open_relay_manager should exist');
    const meta = (openTool._meta ?? {}) as Record<string, unknown>;
    assert.deepEqual(meta.ui, { resourceUri: 'ui://api-relay/app.html' });
    assert.deepEqual(meta['com.google.antigravity/ui'], {
      entrypoints: [
        { type: 'global', title: 'API中转站' },
        { type: 'aux_pane', title: 'API中转站' },
      ],
    });

    for (const appToolName of [
      'app_get_state',
      'app_save_provider',
      'app_delete_provider',
      'app_set_default',
      'app_test_provider',
      'app_add_manual_models',
      'app_save_alias',
      'app_delete_alias',
      'app_playground_chat',
      'app_clear_logs',
    ]) {
      const t = byName.get(appToolName);
      assert.ok(t, `${appToolName} should exist`);
      assert.deepEqual((t._meta as Record<string, unknown>)?.ui, { visibility: ['app'] });
    }

    // 2. Verify UI HTML resource
    const resRead = await client.readResource({ uri: 'ui://api-relay/app.html' });
    assert.equal(resRead.contents.length, 1);
    const htmlItem = resRead.contents[0] as { mimeType?: string; text?: string };
    assert.equal(htmlItem.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlItem.text && htmlItem.text.length > 1000 && htmlItem.text.length < 1_000_000);
    assert.equal(/<script[^>]+src=["']https?:/i.test(htmlItem.text), false);

    // 3. Save provider via app_save_provider
    const saveRes = await client.callTool({
      name: 'app_save_provider',
      arguments: {
        id: 'mock-relay',
        name: 'Mock 中转站',
        protocol: 'openai-chat',
        baseUrl: mock.baseUrl,
        authMode: 'inline',
        apiKey: 'sk-mock-secret-9999',
        defaultModel: 'model-alpha',
        setAsDefault: true,
      },
    });
    assert.equal(saveRes.isError, undefined);

    // 4. Test provider & fetch models
    const testRes = await client.callTool({
      name: 'app_test_provider',
      arguments: { id: 'mock-relay' },
    });
    const testSc = testRes.structuredContent as { ok: boolean; modelsCount: number };
    assert.equal(testSc.ok, true);
    assert.equal(testSc.modelsCount, 2);

    // 5. Bind alias
    await client.callTool({
      name: 'app_save_alias',
      arguments: { alias: 'beta', providerId: 'mock-relay', modelId: 'model-beta' },
    });

    // 6. Verify relay_list_providers never leaks API key
    const listProvRes = await client.callTool({ name: 'relay_list_providers', arguments: {} });
    const serialized = JSON.stringify(listProvRes);
    assert.equal(serialized.includes('sk-mock-secret-9999'), false);

    // 7. Call relay_chat using alias
    const chatRes = await client.callTool({
      name: 'relay_chat',
      arguments: { model: 'beta', prompt: 'hello' },
    });
    const chatSc = chatRes.structuredContent as { text: string; modelId: string };
    assert.equal(chatSc.modelId, 'model-beta');
    assert.equal(chatSc.text, 'reply-from:model-beta');

    // 8. Call relay_compare across alias & explicit provider/model
    const cmpRes = await client.callTool({
      name: 'relay_compare',
      arguments: {
        prompt: 'compare',
        targets: ['beta', 'mock-relay/model-alpha'],
      },
    });
    const cmpSc = cmpRes.structuredContent as { results: Array<{ ok: boolean; text?: string }> };
    assert.equal(cmpSc.results.length, 2);
    assert.equal(cmpSc.results[0].text, 'reply-from:model-beta');
    assert.equal(cmpSc.results[1].text, 'reply-from:model-alpha');

    // 9. Verify logs recorded & masked key in app_get_state
    const stateRes = await client.callTool({ name: 'app_get_state', arguments: {} });
    const stateSc = stateRes.structuredContent as {
      providers: Array<{ maskedKey: string }>;
      logs: Array<{ status: string }>;
    };
    assert.equal(stateSc.providers[0].maskedKey, 'sk-m••••9999');
    assert.ok(stateSc.logs.length >= 4);
  } finally {
    await client.close();
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
