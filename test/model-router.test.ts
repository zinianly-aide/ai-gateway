import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadModelsConfig, parseModelsConfig } from '../src/config/models.js';
import { ModelRouterService } from '../src/domain/routing/model-router.service.js';

test('default registry preserves the historical model list', () => {
  const router = new ModelRouterService();
  assert.deepEqual(router.listModels(), [
    { id: 'dify-app', object: 'model', owned_by: 'dify', provider: 'dify' },
    { id: 'claude-3-5-sonnet', object: 'model', owned_by: 'anthropic', provider: 'anthropic' },
    { id: 'gpt-4o-mini', object: 'model', owned_by: 'openai-compatible', provider: 'openai' }
  ]);
});

test('registry match wins over prefix rules and can rename upstream model', () => {
  const router = new ModelRouterService(
    parseModelsConfig({
      defaultProvider: 'ollama',
      models: [
        { id: 'claude-local', provider: 'ollama', upstreamModel: 'qwen2.5:7b' },
        { id: 'autoglm', provider: 'llama-server' }
      ]
    })
  );
  assert.deepEqual(router.resolve({ model: 'claude-local' }), {
    provider: 'ollama',
    model: 'qwen2.5:7b'
  });
  assert.deepEqual(router.resolve({ model: 'autoglm' }), {
    provider: 'llama-server',
    model: 'autoglm'
  });
});

test('prefix rules: dify, claude, ollama, llama-server', () => {
  const router = new ModelRouterService();
  assert.deepEqual(router.resolve({ model: 'dify-app' }), { provider: 'dify', model: 'dify-app' });
  assert.deepEqual(router.resolve({ model: 'dify/my-app' }), {
    provider: 'dify',
    model: 'dify/my-app'
  });
  assert.deepEqual(router.resolve({ model: 'claude-3-5-sonnet-20241022' }), {
    provider: 'anthropic',
    model: 'claude-3-5-sonnet-20241022'
  });
  assert.deepEqual(router.resolve({ model: 'ollama/qwen2.5:7b' }), {
    provider: 'ollama',
    model: 'qwen2.5:7b'
  });
  assert.deepEqual(router.resolve({ model: 'llama/autoglm-phone-9b' }), {
    provider: 'llama-server',
    model: 'autoglm-phone-9b'
  });
  assert.deepEqual(router.resolve({ model: 'llama-server/autoglm-phone-9b' }), {
    provider: 'llama-server',
    model: 'autoglm-phone-9b'
  });
});

test('fallback uses defaultProvider; explicit provider wins over everything', () => {
  const router = new ModelRouterService(
    parseModelsConfig({ defaultProvider: 'ollama', models: [] })
  );
  assert.deepEqual(router.resolve({ model: 'something-else' }), {
    provider: 'ollama',
    model: 'something-else'
  });
  assert.deepEqual(router.resolve({ provider: 'dify', model: 'claude-x' }), {
    provider: 'dify',
    model: 'claude-x'
  });
  // Historical default when nothing is configured.
  assert.deepEqual(new ModelRouterService().resolve({ model: 'gpt-4o' }), {
    provider: 'openai',
    model: 'gpt-4o'
  });
});

test('parseModelsConfig rejects malformed registries', () => {
  assert.throws(() => parseModelsConfig(null), /expected a JSON object/);
  assert.throws(() => parseModelsConfig({}), /"models" must be an array/);
  assert.throws(() => parseModelsConfig({ models: [{ id: 'x' }] }), /needs non-empty/);
  assert.throws(
    () =>
      parseModelsConfig({
        models: [
          { id: 'x', provider: 'ollama' },
          { id: 'x', provider: 'openai' }
        ]
      }),
    /duplicate model id/
  );
});

test('loadModelsConfig: explicit path, ./config/models.json, then defaults', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ai-gateway-models-'));
  const file = path.join(dir, 'custom.json');
  writeFileSync(file, JSON.stringify({ models: [{ id: 'm1', provider: 'ollama' }] }));

  const explicit = loadModelsConfig({ MODELS_CONFIG_PATH: file }, dir);
  assert.equal(explicit.models[0].id, 'm1');
  assert.equal(explicit.defaultProvider, 'openai');

  const defaults = loadModelsConfig({}, dir);
  assert.deepEqual(
    defaults.models.map((m) => m.id),
    ['dify-app', 'claude-3-5-sonnet', 'gpt-4o-mini']
  );
});
