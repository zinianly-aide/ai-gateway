import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.LOCAL_STORE_PATH = path.join(
  mkdtempSync(path.join(tmpdir(), 'ai-gateway-store-')),
  'store.json'
);

const { OpenAICompatibleAdapter } = await import(
  '../src/domain/providers/local/openai-compatible.adapter.js'
);
const { buildApp } = await import('../src/app.js');

interface SeenRequest {
  url: string;
  authorization?: string;
  body: any;
}

async function startMockUpstream(): Promise<{
  server: Server;
  baseUrl: string;
  seen: SeenRequest[];
}> {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization, body });
      if (body.model === 'boom') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream exploded' }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (body.model === 'stream-boom') {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`
          );
          res.write(
            `data: ${JSON.stringify({ error: { message: 'model crashed mid-stream', type: 'server_error' } })}\n\n`
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        if (body.model === 'stream-truncated') {
          // Partial content, then a clean close with no terminating event.
          res.end(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'hel' }, finish_reason: null }]
            })}\n\n`
          );
          return;
        }
        if (body.model === 'stream-finish-reason') {
          // No [DONE], but a non-empty finish_reason marks completion.
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'hel' }, finish_reason: null }]
            })}\n\n`
          );
          res.end(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }]
            })}\n\n`
          );
          return;
        }
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\n`
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          model: body.model,
          choices: [
            { message: { role: 'assistant', content: `echo:${body.model}` }, finish_reason: 'stop' }
          ],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, seen };
}

const chatInput = (model: string) => ({
  userId: 'test-user',
  provider: 'ollama',
  model,
  messages: [{ role: 'user' as const, content: 'hi' }]
});

test('adapter forwards to /v1/chat/completions with or without /v1 in base URL', async () => {
  const { server, baseUrl, seen } = await startMockUpstream();
  try {
    for (const base of [baseUrl, `${baseUrl}/v1`, `${baseUrl}/v1/`]) {
      const adapter = new OpenAICompatibleAdapter('ollama', base);
      const res = await adapter.chat(chatInput('qwen2.5:7b'));
      assert.equal(res.content, 'echo:qwen2.5:7b');
      assert.equal(res.provider, 'ollama');
      assert.deepEqual(res.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
    }
    assert.deepEqual(
      seen.map((s) => s.url),
      ['/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions']
    );
    assert.equal(seen[0].body.model, 'qwen2.5:7b');
    assert.equal(seen[0].authorization, undefined);
  } finally {
    server.close();
  }
});

test('adapter sends API key when configured and surfaces upstream errors', async () => {
  const { server, baseUrl, seen } = await startMockUpstream();
  try {
    const adapter = new OpenAICompatibleAdapter('llama-server', baseUrl, 'local-key');
    await adapter.chat(chatInput('autoglm'));
    assert.equal(seen[0].authorization, 'Bearer local-key');

    await assert.rejects(() => adapter.chat(chatInput('boom')), /returned 500/);
  } finally {
    server.close();
  }
});

test('adapter reports unreachable local server clearly', async () => {
  const adapter = new OpenAICompatibleAdapter('ollama', 'http://127.0.0.1:1');
  await assert.rejects(() => adapter.chat(chatInput('qwen2.5:7b')), /unreachable/);
});

test('adapter streams SSE deltas', async () => {
  const { server, baseUrl } = await startMockUpstream();
  try {
    const adapter = new OpenAICompatibleAdapter('ollama', baseUrl);
    let text = '';
    for await (const chunk of adapter.streamChat(chatInput('qwen2.5:7b'))) {
      text += chunk;
    }
    assert.equal(text, 'hello');
  } finally {
    server.close();
  }
});

test('gateway routes registry and prefixed models to the local provider', async () => {
  const { server, baseUrl, seen } = await startMockUpstream();
  const app = await buildApp({
    env: { JWT_SECRET: 'test-secret', OLLAMA_BASE_URL: baseUrl },
    logger: false
  });
  try {
    // Registry entry from config/models.json.
    const viaRegistry = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'qwen2.5:7b', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(viaRegistry.statusCode, 200);
    assert.equal(viaRegistry.json().choices[0].message.content, 'echo:qwen2.5:7b');

    // Prefix rule, no registry entry needed.
    const viaPrefix = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'ollama/llama3.1:8b', messages: [{ role: 'user', content: 'hi' }] }
    });
    assert.equal(viaPrefix.statusCode, 200);
    assert.equal(seen.at(-1)?.body.model, 'llama3.1:8b');

    // Streaming through the gateway.
    const streamed = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'ollama/qwen2.5:7b',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(streamed.statusCode, 200);
    assert.match(streamed.body, /hel/);
    assert.match(streamed.body, /\[DONE\]/);
  } finally {
    await app.close();
    server.close();
  }
});

test('adapter propagates mid-stream error events instead of completing', async () => {
  const { server, baseUrl } = await startMockUpstream();
  try {
    const adapter = new OpenAICompatibleAdapter('ollama', baseUrl);
    let text = '';
    await assert.rejects(async () => {
      for await (const chunk of adapter.streamChat(chatInput('stream-boom'))) {
        text += chunk;
      }
    }, /stream error.*model crashed mid-stream/);
    // Partial content was yielded before the error, but the generator threw
    // rather than finishing normally, so callers must not report success.
    assert.equal(text, 'hel');
  } finally {
    server.close();
  }
});

test('adapter rejects a stream that ends without a terminating event', async () => {
  const { server, baseUrl } = await startMockUpstream();
  try {
    const adapter = new OpenAICompatibleAdapter('ollama', baseUrl);
    let text = '';
    await assert.rejects(async () => {
      for await (const chunk of adapter.streamChat(chatInput('stream-truncated'))) {
        text += chunk;
      }
    }, /ended before completion/);
    // Partial content was yielded, but the generator threw rather than
    // finishing normally, so callers must not save it as a success.
    assert.equal(text, 'hel');
  } finally {
    server.close();
  }
});

test('adapter accepts finish_reason as completion without [DONE]', async () => {
  const { server, baseUrl } = await startMockUpstream();
  try {
    const adapter = new OpenAICompatibleAdapter('ollama', baseUrl);
    let text = '';
    for await (const chunk of adapter.streamChat(chatInput('stream-finish-reason'))) {
      text += chunk;
    }
    assert.equal(text, 'hello');
  } finally {
    server.close();
  }
});
