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

const { buildApp } = await import('../src/app.js');
const { InflightQueue } = await import('../src/domain/queue/inflight-queue.js');

interface SeenRequest {
  body: any;
}

async function startMockOllama(): Promise<{ server: Server; baseUrl: string; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      seen.push({ body });
      if (body.model === 'boom') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'upstream exploded' }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (body.model === 'stream-boom') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({ error: { message: 'model crashed mid-stream' } })}\n\n`
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        if (body.model === 'stream-length') {
          // Upstream truncated at max_tokens: finish_reason "length".
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'trunc' }, finish_reason: 'length' }] })}\n\n`
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] })}\n\n`
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock',
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'Hello from local' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, seen };
}

async function makeApp(env: Record<string, string> = {}) {
  const mock = await startMockOllama();
  const app = await buildApp({
    logger: false,
    env: {
      ...process.env,
      JWT_SECRET: 'test-secret',
      OLLAMA_BASE_URL: mock.baseUrl,
      LLAMA_SERVER_ENABLED: 'false',
      ...env
    }
  });
  return { app, mock };
}

test('POST /v1/messages non-streaming: claude* name routes to local ollama default', async () => {
  const { app, mock } = await makeApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'anything-when-auth-off' },
      payload: {
        model: 'claude-sonnet-4-5',
        max_tokens: 1024,
        system: [{ type: 'text', text: 'Be brief.' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
      }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.equal(body.model, 'claude-sonnet-4-5');
    assert.deepEqual(body.content, [{ type: 'text', text: 'Hello from local' }]);
    assert.equal(body.stop_reason, 'end_turn');
    assert.deepEqual(body.usage, { input_tokens: 11, output_tokens: 3 });
    // Upstream saw the fallback local model and converted messages.
    assert.equal(mock.seen[0].body.model, 'qwen2.5:7b');
    assert.deepEqual(mock.seen[0].body.messages, [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'hi' }
    ]);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages streaming emits Anthropic SSE event sequence', async () => {
  const { app, mock } = await makeApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'qwen2.5:7b',
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /text\/event-stream/);
    const events = [...res.body.matchAll(/^event: (.+)$/gm)].map((m) => m[1]);
    assert.deepEqual(events, [
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop'
    ]);
    assert.match(res.body, /"text":"Hel"/);
    assert.match(res.body, /"text":"lo"/);
    // Upstream finish_reason "stop" maps to end_turn in message_delta.
    assert.match(res.body, /"stop_reason":"end_turn"/);
    // Registry model kept its ollama routing.
    assert.equal(mock.seen[0].body.model, 'qwen2.5:7b');
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages with REQUIRE_AUTH: x-api-key JWT and GATEWAY_API_KEY work, others 401', async () => {
  const { app, mock } = await makeApp({
    REQUIRE_AUTH: 'true',
    GATEWAY_API_KEY: 'static-key-123'
  });
  try {
    const payload = {
      model: 'claude-sonnet-4-5',
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }]
    };
    const noKey = await app.inject({ method: 'POST', url: '/v1/messages', payload });
    assert.equal(noKey.statusCode, 401);
    assert.equal(noKey.json().type, 'error');
    assert.equal(noKey.json().error.type, 'authentication_error');

    const badKey = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'wrong' },
      payload
    });
    assert.equal(badKey.statusCode, 401);

    const staticKey = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': 'static-key-123' },
      payload
    });
    assert.equal(staticKey.statusCode, 200);

    const jwt = app.jwt.sign({ sub: 'tester' });
    const jwtKey = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { 'x-api-key': jwt },
      payload
    });
    assert.equal(jwtKey.statusCode, 200);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages upstream failure propagates as Anthropic api_error', async () => {
  const { app, mock } = await makeApp({ ANTHROPIC_INGRESS_FALLBACK_MODEL: 'boom' });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.statusCode, 502);
    assert.equal(res.json().type, 'error');
    assert.equal(res.json().error.type, 'api_error');
    assert.match(res.json().error.message, /upstream exploded/);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages mid-stream failure emits SSE error, not message_stop', async () => {
  const { app, mock } = await makeApp({ ANTHROPIC_INGRESS_FALLBACK_MODEL: 'stream-boom' });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /^event: error$/m);
    assert.match(res.body, /model crashed mid-stream/);
    assert.doesNotMatch(res.body, /^event: message_stop$/m);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages validates messages array', async () => {
  const { app, mock } = await makeApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: { model: 'claude-sonnet-4-5', max_tokens: 16 }
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error.type, 'invalid_request_error');
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/messages streaming: upstream length maps to stop_reason max_tokens', async () => {
  const { app, mock } = await makeApp({ ANTHROPIC_INGRESS_FALLBACK_MODEL: 'stream-length' });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/messages',
      payload: {
        model: 'claude-sonnet-4-5',
        max_tokens: 16,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /"text":"trunc"/);
    const delta = res.body
      .split('\n\n')
      .find((block) => block.startsWith('event: message_delta'));
    assert.ok(delta, 'message_delta event present');
    const data = JSON.parse(delta.split('\n')[1].slice('data: '.length));
    assert.equal(data.delta.stop_reason, 'max_tokens');
    assert.match(res.body, /^event: message_stop$/m);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('POST /v1/chat/completions streaming: upstream length is the final finish_reason', async () => {
  const { app, mock } = await makeApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: {
        model: 'ollama/stream-length',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /"finish_reason":"length"/);
    assert.match(res.body, /data: \[DONE\]/);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test('InflightQueue bounds concurrency and runs FIFO', async () => {
  const queue = new InflightQueue(1);
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const first = queue.run(async () => {
    order.push('first-start');
    await gate;
    order.push('first-end');
  });
  const second = queue.run(async () => {
    order.push('second');
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queue.inflightCount, 1);
  assert.equal(queue.queuedCount, 1);
  assert.deepEqual(order, ['first-start']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second']);
});
