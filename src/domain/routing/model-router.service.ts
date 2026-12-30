import { DEFAULT_MODELS_CONFIG, type ModelsConfig } from '../../config/models.js';

/**
 * Model routing, in priority order:
 *   1. Explicit `provider` in the request.
 *   2. Exact match in the model registry (config/models.json); the
 *      registry may rename the model via `upstreamModel`.
 *   3. Prefix rules kept for compatibility:
 *        dify-app, dify/*        -> dify   (model name forwarded as-is)
 *        claude*                 -> anthropic
 *        ollama/<model>          -> ollama (prefix stripped)
 *        llama/<model>,
 *        llama-server/<model>    -> llama-server (prefix stripped)
 *   4. The registry's defaultProvider (historically "openai").
 */
export class ModelRouterService {
  private readonly byId: Map<string, ModelsConfig['models'][number]>;

  constructor(private readonly config: ModelsConfig = DEFAULT_MODELS_CONFIG) {
    this.byId = new Map(config.models.map((m) => [m.id, m]));
  }

  resolve(input: { provider?: string; model?: string }) {
    const provider = input.provider?.trim();
    const model = input.model?.trim() || '';

    if (provider) {
      return { provider, model };
    }

    const registered = this.byId.get(model);
    if (registered) {
      return { provider: registered.provider, model: registered.upstreamModel ?? model };
    }

    if (model === 'dify-app' || model.startsWith('dify/')) {
      return { provider: 'dify', model };
    }

    if (model.startsWith('claude')) {
      return { provider: 'anthropic', model };
    }

    if (model.startsWith('ollama/')) {
      return { provider: 'ollama', model: model.slice('ollama/'.length) };
    }

    if (model.startsWith('llama-server/')) {
      return { provider: 'llama-server', model: model.slice('llama-server/'.length) };
    }

    if (model.startsWith('llama/')) {
      return { provider: 'llama-server', model: model.slice('llama/'.length) };
    }

    return { provider: this.config.defaultProvider, model };
  }

  listModels() {
    return this.config.models.map((m) => ({
      id: m.id,
      object: 'model',
      owned_by: m.owned_by ?? m.provider,
      provider: m.provider
    }));
  }
}
