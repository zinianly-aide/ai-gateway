import { randomBytes } from 'node:crypto';

/**
 * Auth-related environment handling.
 *
 * JWT secret policy: there is no weak built-in default. When JWT_SECRET is
 * unset (or still the old placeholder "change-me"), a random secret is
 * generated at startup and a warning is printed. This mirrors the
 * QuestPhoneStream signaling-token behaviour: local-first setups keep
 * working out of the box, but nobody ships a guessable secret. The trade-off
 * is that issued tokens stop verifying after a restart until JWT_SECRET is
 * set explicitly.
 */

export function isTruthy(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

export interface JwtSecretResolution {
  secret: string;
  generated: boolean;
}

export function resolveJwtSecret(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (m) => console.warn(m)
): JwtSecretResolution {
  const configured = env.JWT_SECRET?.trim();
  if (configured && configured !== 'change-me') {
    return { secret: configured, generated: false };
  }
  if (configured === 'change-me') {
    warn(
      '[ai-gateway] JWT_SECRET is still the placeholder "change-me"; ignoring it and generating a random secret. Set a real JWT_SECRET for stable tokens.'
    );
  } else {
    warn(
      '[ai-gateway] JWT_SECRET is not set; generating a random secret for this process. Tokens will not survive a restart. Set JWT_SECRET for stable tokens.'
    );
  }
  return { secret: randomBytes(32).toString('hex'), generated: true };
}

/** Dev login issues an admin JWT with no credentials; opt-in only. */
export function devLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthy(env.ENABLE_DEV_LOGIN);
}

/**
 * When REQUIRE_AUTH=true, /v1/* requests without a valid JWT are rejected
 * with 401. Default off to preserve existing local behaviour.
 */
export function requireAuth(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthy(env.REQUIRE_AUTH);
}
