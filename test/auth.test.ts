import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Keep persistence writes out of the repo during app-level tests.
process.env.LOCAL_STORE_PATH = path.join(
  mkdtempSync(path.join(tmpdir(), 'ai-gateway-store-')),
  'store.json'
);

const { resolveJwtSecret, devLoginEnabled, requireAuth } = await import('../src/config/auth.js');
const { buildApp } = await import('../src/app.js');

test('resolveJwtSecret: configured secret is used as-is', () => {
  const warnings: string[] = [];
  const result = resolveJwtSecret({ JWT_SECRET: 'a-real-secret' }, (m) => warnings.push(m));
  assert.deepEqual(result, { secret: 'a-real-secret', generated: false });
  assert.deepEqual(warnings, []);
});

test('resolveJwtSecret: unset or "change-me" generates a random secret with warning', () => {
  for (const env of [{}, { JWT_SECRET: 'change-me' }, { JWT_SECRET: '  ' }]) {
    const warnings: string[] = [];
    const a = resolveJwtSecret(env, (m) => warnings.push(m));
    const b = resolveJwtSecret(env, () => {});
    assert.equal(a.generated, true);
    assert.ok(a.secret.length >= 32);
    assert.notEqual(a.secret, 'change-me');
    assert.notEqual(a.secret, b.secret);
    assert.equal(warnings.length, 1);
  }
});

test('dev login and require-auth are opt-in', () => {
  assert.equal(devLoginEnabled({}), false);
  assert.equal(devLoginEnabled({ ENABLE_DEV_LOGIN: 'true' }), true);
  assert.equal(devLoginEnabled({ ENABLE_DEV_LOGIN: 'false' }), false);
  assert.equal(requireAuth({}), false);
  assert.equal(requireAuth({ REQUIRE_AUTH: '1' }), true);
});

test('dev-login route is absent unless explicitly enabled', async () => {
  const app = await buildApp({ env: { JWT_SECRET: 'test-secret' }, logger: false });
  try {
    const res = await app.inject({ method: 'POST', url: '/auth/dev-login' });
    assert.equal(res.statusCode, 404);
  } finally {
    await app.close();
  }
});

test('REQUIRE_AUTH: /v1/* rejects missing/bad JWT and accepts a valid one', async () => {
  const app = await buildApp({
    env: { JWT_SECRET: 'test-secret', ENABLE_DEV_LOGIN: 'true', REQUIRE_AUTH: 'true' },
    logger: false
  });
  try {
    assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
    assert.equal((await app.inject({ url: '/v1/models' })).statusCode, 401);
    // Percent-encoded path characters must not bypass auth: the router
    // decodes /%76%31/... to /v1/... before matching, so the check has to
    // run against the matched route rather than the raw URL.
    assert.equal((await app.inject({ url: '/%76%31/models' })).statusCode, 401);
    assert.equal((await app.inject({ url: '/%76%31/conversations' })).statusCode, 401);
    // Public routes stay public even when encoded.
    assert.equal((await app.inject({ url: '/%68ealth' })).statusCode, 200);
    assert.equal(
      (
        await app.inject({
          url: '/v1/models',
          headers: { authorization: 'Bearer not-a-token' }
        })
      ).statusCode,
      401
    );

    const login = await app.inject({ method: 'POST', url: '/auth/dev-login' });
    assert.equal(login.statusCode, 200);
    const { accessToken } = login.json();

    const models = await app.inject({
      url: '/v1/models',
      headers: { authorization: `Bearer ${accessToken}` }
    });
    assert.equal(models.statusCode, 200);
    const ids = models.json().data.map((m: any) => m.id);
    // Shipped config/models.json: historical models plus local ones.
    assert.ok(ids.includes('dify-app'));
    assert.ok(ids.includes('qwen2.5:7b'));
    assert.ok(ids.includes('autoglm'));
  } finally {
    await app.close();
  }
});

test('without REQUIRE_AUTH, /v1/models stays open (existing behaviour)', async () => {
  const app = await buildApp({ env: {}, logger: false });
  try {
    const res = await app.inject({ url: '/v1/models' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().object, 'list');
  } finally {
    await app.close();
  }
});
