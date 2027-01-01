import type { FastifyInstance } from 'fastify';
import type { ChatMessage } from '../core-types.js';
import { InflightQueue } from '../domain/queue/inflight-queue.js';

/**
 * Anthropic-compatible ingress: POST /v1/messages
 * (merged from claude-local-proxy, gateway convergence step 2).
 *
 * Lets Claude Code (or any Anthropic SDK client) drive local models
 * through this gateway:
 *
 *   ANTHROPIC_BASE_URL=http://127.0.0.1:3000
 *   ANTHROPIC_API_KEY=<gateway JWT or GATEWAY_API_KEY>   # sent as x-api-key
 *   # or ANTHROPIC_AUTH_TOKEN=<same>                     # sent as Bearer
 *
 * Auth is the same as every /v1/* route: open when REQUIRE_AUTH is off;
 * when on, the credential must be a valid gateway JWT or the static
 * GATEWAY_API_KEY. Both `Authorization: Bearer` and `x-api-key` are read
 * (see the preHandler in app.ts), because Anthropic clients use x-api-key.
 *
 * Model routing goes through the model registry, with one deliberate
 * difference from /v1/chat/completions: a `claude*` model name here means
 * "the client thinks it is talking to Claude", not "route to Anthropic
 * cloud". So resolution is:
 *   1. ANTHROPIC_INGRESS_MODEL env (a registry id, resolved normally)
 *   2. Registry exact match whose provider is not `anthropic`
 *      (e.g. model "qwen2.5:7b" -> ollama)
 *   3. ollama/<model> or llama/<model> prefix
 *   4. Default: ANTHROPIC_INGRESS_PROVIDER (default "ollama") with
 *      ANTHROPIC_INGRESS_FALLBACK_MODEL (default "qwen2.5:7b")
 *
 * Concurrency is bounded by MAX_INFLIGHT (default 1) with FIFO queueing;
 * see InflightQueue for why queueing beats 429 for local inference.
 *
 * Known limitation, inherited from claude-local-proxy: text only. Tool
 * definitions are accepted and ignored, `tool_result` blocks are flattened
 * to text, and the model cannot emit `tool_use` blocks — so Claude Code
 * gets chat, not agentic tool execution, until a local model with reliable
 * tool calling is wired up.
 */

export interface AnthropicMessagesOptions {
  queue: InflightQueue;
  ingressModel?: string;
  ingressProvider: string;
  fallbackModel: string;
}

function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, any>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'tool_result') parts.push(textFromBlocks(b.content));
    else if (b.type === 'tool_use') {
      parts.push(`[tool_use ${b.name ?? ''} ${JSON.stringify(b.input ?? {})}]`);
    }
    // image / document / thinking blocks are dropped: local text models
    // cannot consume them through the OpenAI-compatible adapter.
  }
  return parts.filter(Boolean).join('\n');
}

export function anthropicToChatMessages(body: any): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const system = textFromBlocks(body?.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const m of body?.messages ?? []) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    messages.push({ role, content: textFromBlocks(m?.content) });
  }
  return messages;
}

function anthropicError(reply: any, status: number, type: string, message: string) {
  return reply.code(status).send({ type: 'error', error: { type, message } });
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function anthropicMessagesRoutes(
  app: FastifyInstance,
  options: AnthropicMessagesOptions
) {
  const resolveRoute = (requestedModel: string) => {
    if (options.ingressModel) {
      return app.modelRouter.resolve({ model: options.ingressModel });
    }
    const routed = app.modelRouter.resolve({ model: requestedModel });
    // Registry hit on a local/other provider, or explicit local prefix:
    // keep it. A claude* name resolving to Anthropic cloud (or the
    // registry default) is the client naming Claude, not a routing wish.
    if (
      routed.provider !== 'anthropic' &&
      (requestedModel.startsWith('ollama/') ||
        requestedModel.startsWith('llama/') ||
        requestedModel.startsWith('llama-server/') ||
        app.modelRouter.listModels().some((m) => m.id === requestedModel))
    ) {
      return routed;
    }
    return { provider: options.ingressProvider, model: options.fallbackModel };
  };

  app.post('/v1/messages', async (req: any, reply) => {
    const body = (req.body ?? {}) as any;
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return anthropicError(
        reply,
        400,
        'invalid_request_error',
        'messages is required and must be a non-empty array'
      );
    }

    const requestedModel = typeof body.model === 'string' ? body.model : '';
    const routed = resolveRoute(requestedModel);
    const displayModel = requestedModel || routed.model;
    const input = {
      userId: req.user.id,
      provider: routed.provider,
      model: routed.model,
      messages: anthropicToChatMessages(body),
      temperature: body.temperature,
      maxTokens: body.max_tokens ?? 4096,
      metadata: { ingress: 'anthropic' }
    };
    const messageId = `msg_${crypto.randomUUID().replace(/-/g, '')}`;

    try {
      if (body.stream) {
        await options.queue.run(async () => {
          const { stream, onFinal } = await app.chatService.streamChat({
            ...input,
            stream: true
          });
          reply.raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive'
          });
          const send = (event: string, data: unknown) =>
            reply.raw.write(sseEvent(event, data));
          send('message_start', {
            type: 'message_start',
            message: {
              id: messageId,
              type: 'message',
              role: 'assistant',
              model: displayModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 }
            }
          });
          send('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' }
          });
          try {
            for await (const chunk of stream) {
              if (chunk) {
                send('content_block_delta', {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: chunk }
                });
              }
            }
          } catch (err: any) {
            // Mid-stream upstream failure: Anthropic SSE error event, not a
            // fake successful message_stop.
            send('error', {
              type: 'error',
              error: {
                type: 'api_error',
                message: err?.message || 'Upstream stream failed'
              }
            });
            reply.raw.end();
            return;
          }
          const final = await onFinal();
          send('content_block_stop', { type: 'content_block_stop', index: 0 });
          send('message_delta', {
            type: 'message_delta',
            delta: {
              // Upstream "length" means max_tokens truncated the reply;
              // reporting end_turn would hide that from the client.
              stop_reason:
                final.finishReason === 'length' || final.finishReason === 'max_tokens'
                  ? 'max_tokens'
                  : 'end_turn',
              stop_sequence: null
            },
            usage: { output_tokens: 0 }
          });
          send('message_stop', { type: 'message_stop' });
          reply.raw.end();
        });
        return reply;
      }

      const result = await options.queue.run(() =>
        app.chatService.chat({ ...input, stream: false })
      );
      return reply.send({
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: displayModel,
        content: [{ type: 'text', text: result.content }],
        stop_reason: result.finishReason === 'length' ? 'max_tokens' : 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: result.usage?.inputTokens ?? 0,
          output_tokens: result.usage?.outputTokens ?? 0
        }
      });
    } catch (err: any) {
      req.log.error(err);
      if (reply.raw.headersSent) {
        reply.raw.end();
        return reply;
      }
      return anthropicError(reply, 502, 'api_error', err?.message || 'Upstream request failed');
    }
  });
}
