import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Model registry configuration.
 *
 * Models and their provider mapping live in a JSON config file instead of
 * being hard-coded in the router. Resolution order for the config file:
 *
 *   1. $MODELS_CONFIG_PATH (explicit path; missing file is an error)
 *   2. ./config/models.json relative to the working directory, if present
 *   3. Built-in defaults (the historical hard-coded list, unchanged)
 *
 * Config file shape:
 * {
 *   "defaultProvider": "openai",
 *   "models": [
 *     { "id": "gpt-4o-mini", "provider": "openai", "owned_by": "openai-compatible" },
 *     { "id": "qwen2.5:7b", "provider": "ollama" },
 *     { "id": "autoglm", "provider": "llama-server", "upstreamModel": "autoglm-phone-9b" }
 *   ]
 * }
 *
 * `upstreamModel` is optional: when set, the gateway forwards that model
 * name to the provider while clients keep using `id`.
 */
export interface ModelEntry {
  id: string;
  provider: string;
  owned_by?: string;
  upstreamModel?: string;
}

export interface ModelsConfig {
  defaultProvider: string;
  models: ModelEntry[];
}

/** Historical hard-coded defaults, kept so existing clients see no change. */
export const DEFAULT_MODELS_CONFIG: ModelsConfig = {
  defaultProvider: 'openai',
  models: [
    { id: 'dify-app', provider: 'dify', owned_by: 'dify' },
    { id: 'claude-3-5-sonnet', provider: 'anthropic', owned_by: 'anthropic' },
    { id: 'gpt-4o-mini', provider: 'openai', owned_by: 'openai-compatible' }
  ]
};

export function parseModelsConfig(raw: unknown, source = '<inline>'): ModelsConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid models config in ${source}: expected a JSON object`);
  }
  const obj = raw as Record<string, unknown>;

  const defaultProvider =
    typeof obj.defaultProvider === 'string' && obj.defaultProvider.trim()
      ? obj.defaultProvider.trim()
      : DEFAULT_MODELS_CONFIG.defaultProvider;

  if (!Array.isArray(obj.models)) {
    throw new Error(`Invalid models config in ${source}: "models" must be an array`);
  }

  const seen = new Set<string>();
  const models: ModelEntry[] = obj.models.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid models config in ${source}: models[${i}] must be an object`);
    }
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === 'string' ? e.id.trim() : '';
    const provider = typeof e.provider === 'string' ? e.provider.trim() : '';
    if (!id || !provider) {
      throw new Error(
        `Invalid models config in ${source}: models[${i}] needs non-empty "id" and "provider"`
      );
    }
    if (seen.has(id)) {
      throw new Error(`Invalid models config in ${source}: duplicate model id "${id}"`);
    }
    seen.add(id);
    return {
      id,
      provider,
      owned_by: typeof e.owned_by === 'string' && e.owned_by.trim() ? e.owned_by.trim() : undefined,
      upstreamModel:
        typeof e.upstreamModel === 'string' && e.upstreamModel.trim()
          ? e.upstreamModel.trim()
          : undefined
    };
  });

  return { defaultProvider, models };
}

export function loadModelsConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): ModelsConfig {
  const explicit = env.MODELS_CONFIG_PATH?.trim();
  if (explicit) {
    const file = path.resolve(cwd, explicit);
    return parseModelsConfig(JSON.parse(readFileSync(file, 'utf8')), file);
  }

  const candidate = path.join(cwd, 'config', 'models.json');
  if (existsSync(candidate)) {
    return parseModelsConfig(JSON.parse(readFileSync(candidate, 'utf8')), candidate);
  }

  return structuredClone(DEFAULT_MODELS_CONFIG);
}
