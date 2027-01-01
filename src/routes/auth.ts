import type { FastifyInstance } from 'fastify';

export async function authRoutes(
  app: FastifyInstance,
  options: { devLoginEnabled?: boolean } = {}
) {
  // Dev login mints an admin JWT with no credentials, so it is only
  // registered when explicitly enabled (ENABLE_DEV_LOGIN=true).
  if (!options.devLoginEnabled) return;

  app.post('/auth/dev-login', async (_req, reply) => {
    const token = await reply.jwtSign({ sub: 'demo-user', role: 'admin' });
    return { accessToken: token };
  });
}
