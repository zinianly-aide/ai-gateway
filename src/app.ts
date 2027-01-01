import Fastify from 'fastify';
import cors from '@fastify/cors';
import sensible from '@fastify/sensible';
import fastifyJwt from '@fastify/jwt';
import { ProviderRegistry } from './domain/providers/provider-registry.js';
import { OpenAIAdapter } from './domain/providers/openai/openai.adapter.js';
import { AnthropicAdapter } from './domain/providers/anthropic/anthropic.adapter.js';
import { DifyAdapter } from './domain/providers/dify.adapter.js';
import { OpenAICompatibleAdapter } from './domain/providers/local/openai-compatible.adapter.js';
import { TokenCounterService } from './domain/usage/token-counter.service.js';
import { CompressionService } from './domain/chat/compression.service.js';
import { ChatService } from './domain/chat/chat.service.js';
import { PersistenceService } from './domain/usage/persistence.service.js';
import { CostService } from './domain/usage/cost.service.js';
import { ModelRouterService } from './domain/routing/model-router.service.js';
import { loadModelsConfig } from './config/models.js';
import { devLoginEnabled, requireAuth, resolveJwtSecret } from './config/auth.js';
import { chatRoutes } from './routes/chat.js';
import { healthRoutes } from './routes/health.js';
import { authRoutes } from './routes/auth.js';
import { conversationRoutes } from './routes/conversations.js';
import { usageRoutes } from './routes/usage.js';
import { modelRoutes } from './routes/models.js';
import { anthropicMessagesRoutes } from './routes/anthropic-messages.js';
import { InflightQueue, maxInflightFromEnv } from './domain/queue/inflight-queue.js';
import { timingSafeEqual } from 'node:crypto';

export interface BuildAppOptions {
  env?: NodeJS.ProcessEnv;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}) {
  const env = options.env ?? process.env;
  const app = Fastify({ logger: options.logger ?? true });

  await app.register(cors);
  await app.register(sensible);
  const jwt = resolveJwtSecret(env, (m) => app.log.warn(m));
  await app.register(fastifyJwt, { secret: jwt.secret });

  const registry = new ProviderRegistry();
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY) {
    registry.registerProvider(new OpenAIAdapter(env.OPENAI_BASE_URL, env.OPENAI_API_KEY));
  }
  if (env.ANTHROPIC_API_KEY) {
    registry.registerProvider(new AnthropicAdapter(env.ANTHROPIC_API_KEY));
  }
  if (env.DIFY_BASE_URL && env.DIFY_API_KEY) {
    registry.registerProvider(new DifyAdapter(env.DIFY_BASE_URL, env.DIFY_API_KEY));
  }
  // Local providers need no API key and are on by default (local-first);
  // disable with OLLAMA_ENABLED=false / LLAMA_SERVER_ENABLED=false.
  if (env.OLLAMA_ENABLED !== 'false') {
    registry.registerProvider(
      new OpenAICompatibleAdapter(
        'ollama',
        env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
        env.OLLAMA_API_KEY || undefined
      )
    );
  }
  if (env.LLAMA_SERVER_ENABLED !== 'false') {
    registry.registerProvider(
      new OpenAICompatibleAdapter(
        'llama-server',
        env.LLAMA_SERVER_BASE_URL || 'http://127.0.0.1:8080',
        env.LLAMA_SERVER_API_KEY || undefined
      )
    );
  }

  const tokenCounter = new TokenCounterService();
  const compressionService = new CompressionService();
  const costService = new CostService();
  const persistenceService = new PersistenceService(tokenCounter, costService);
  const chatService = new ChatService(registry, tokenCounter, compressionService, persistenceService);
  const modelRouter = new ModelRouterService(loadModelsConfig(env));

  app.decorate('chatService', chatService);
  app.decorate('modelRouter', modelRouter);
  const authRequired = requireAuth(env);
  // Optional static key for clients that cannot mint a JWT (Claude Code
  // sends ANTHROPIC_API_KEY as x-api-key, ANTHROPIC_AUTH_TOKEN as Bearer).
  const gatewayApiKey = env.GATEWAY_API_KEY?.trim() || undefined;
  const matchesGatewayKey = (candidate: string) => {
    if (!gatewayApiKey) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(gatewayApiKey);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  app.addHook('preHandler', async (req: any, reply: any) => {
    const auth = req.headers.authorization;
    const bearer = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;
    // Anthropic clients authenticate with x-api-key instead of Bearer.
    const credential = bearer || (req.headers['x-api-key'] as string | undefined);
    if (credential) {
      if (matchesGatewayKey(credential)) {
        req.user = { id: 'gateway-api-key' };
        return;
      }
      try {
        const decoded = app.jwt.verify(credential) as any;
        req.user = { id: decoded.sub || 'demo-user' };
        return;
      } catch {}
    }
    // Decide from the matched route, not the raw URL: the router decodes
    // percent-encoded path characters (/%76%31/models -> /v1/models), so
    // testing req.url would let encoded requests skip authentication.
    const routeUrl: string | undefined = req.routeOptions?.url;
    if (authRequired && routeUrl?.startsWith('/v1/')) {
      if (routeUrl === '/v1/messages') {
        return reply.code(401).send({
          type: 'error',
          error: { type: 'authentication_error', message: 'Unauthorized' }
        });
      }
      return reply.code(401).send({
        error: { message: 'Unauthorized', type: 'authentication_error', param: null, code: null }
      });
    }
    req.user = { id: 'demo-user' };
  });

  await healthRoutes(app);
  await authRoutes(app, { devLoginEnabled: devLoginEnabled(env) });
  await chatRoutes(app);
  await modelRoutes(app);
  await anthropicMessagesRoutes(app, {
    queue: new InflightQueue(maxInflightFromEnv(env)),
    ingressModel: env.ANTHROPIC_INGRESS_MODEL?.trim() || undefined,
    ingressProvider: env.ANTHROPIC_INGRESS_PROVIDER?.trim() || 'ollama',
    fallbackModel: env.ANTHROPIC_INGRESS_FALLBACK_MODEL?.trim() || 'qwen2.5:7b'
  });
  await conversationRoutes(app);
  await usageRoutes(app);

  return app;
}
