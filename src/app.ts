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
  app.addHook('preHandler', async (req: any, reply: any) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        const decoded = await req.jwtVerify();
        req.user = { id: (decoded as any).sub || 'demo-user' };
        return;
      } catch {}
    }
    // Decide from the matched route, not the raw URL: the router decodes
    // percent-encoded path characters (/%76%31/models -> /v1/models), so
    // testing req.url would let encoded requests skip authentication.
    const routeUrl: string | undefined = req.routeOptions?.url;
    if (authRequired && routeUrl?.startsWith('/v1/')) {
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
  await conversationRoutes(app);
  await usageRoutes(app);

  return app;
}
