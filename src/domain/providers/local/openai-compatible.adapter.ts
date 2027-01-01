import type { ProviderAdapter } from '../base/provider-adapter.js';
import type { ChatRequest, ChatResponse, StreamChatResult } from '../../../core-types.js';

/**
 * Adapter for local OpenAI-compatible servers (Ollama, llama.cpp
 * llama-server, MiniCPM-V MLX, ...). Uses the built-in fetch so local
 * providers add no dependency.
 *
 * `baseUrl` may be given with or without the trailing "/v1":
 *   http://127.0.0.1:11434      -> http://127.0.0.1:11434/v1/chat/completions
 *   http://127.0.0.1:11434/v1   -> same
 */
export class OpenAICompatibleAdapter implements ProviderAdapter {
  private readonly endpoint: string;

  constructor(
    readonly name: string,
    baseUrl: string,
    private readonly apiKey?: string,
    private readonly fetchFn: typeof fetch = fetch
  ) {
    const trimmed = baseUrl.replace(/\/+$/, '');
    this.endpoint = trimmed.endsWith('/v1')
      ? `${trimmed}/chat/completions`
      : `${trimmed}/v1/chat/completions`;
  }

  supports(model: string): boolean {
    return !!model;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  private async post(input: ChatRequest, stream: boolean): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model: input.model,
          messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
          temperature: input.temperature,
          max_tokens: input.maxTokens,
          stream
        })
      });
    } catch (err: any) {
      throw new Error(
        `Provider ${this.name} unreachable at ${this.endpoint}: ${err?.cause?.message || err?.message || err}`
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `Provider ${this.name} returned ${res.status} from ${this.endpoint}: ${body.slice(0, 500)}`
      );
    }
    return res;
  }

  private upstreamError(error: any): Error {
    const detail =
      typeof error === 'string' ? error : error?.message || JSON.stringify(error);
    return new Error(`Provider ${this.name} stream error from ${this.endpoint}: ${detail}`);
  }

  async chat(input: ChatRequest): Promise<ChatResponse> {
    const res = await this.post(input, false);
    const data: any = await res.json();
    if (data?.error) throw this.upstreamError(data.error);
    const choice = data.choices?.[0];

    return {
      id: data.id ?? `${this.name}-${Date.now()}`,
      provider: this.name,
      model: data.model ?? input.model,
      content: choice?.message?.content ?? '',
      finishReason: choice?.finish_reason,
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens ?? 0,
            outputTokens: data.usage.completion_tokens ?? 0,
            totalTokens: data.usage.total_tokens ?? 0
          }
        : undefined,
      raw: data
    };
  }

  async *streamChat(input: ChatRequest): AsyncGenerator<string, StreamChatResult, unknown> {
    const res = await this.post(input, true);
    if (!res.body) {
      throw new Error(`Provider ${this.name} returned no stream body`);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    // A clean EOF is not completion: some upstreams close after partial
    // content with no terminating event. Only [DONE] or a non-empty
    // finish_reason marks the generation as finished.
    let completed = false;
    // Last non-empty finish_reason seen; returned to the caller so a
    // max_tokens truncation ("length") is not reported as a clean stop.
    let finishReason: string | undefined;
    const self = this;
    async function* processLine(rawLine: string): AsyncGenerator<string, void, unknown> {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice('data:'.length).trim();
      if (payload === '[DONE]') {
        completed = true;
        return;
      }
      let parsed: any;
      try {
        parsed = JSON.parse(payload);
      } catch {
        // Ignore keep-alive / malformed lines from local servers.
        return;
      }
      // Some upstreams send HTTP 200, then a JSON error event mid-stream.
      // Propagate it instead of ending normally, so callers do not save a
      // partial response and report success.
      if (parsed?.error) throw self.upstreamError(parsed.error);
      const choice = parsed.choices?.[0];
      if (choice?.finish_reason) {
        completed = true;
        finishReason = choice.finish_reason;
      }
      const delta = choice?.delta?.content;
      if (delta) yield delta;
    }
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        yield* processLine(line);
        if (completed && line.trim() === 'data: [DONE]') return { finishReason };
      }
    }
    // Flush a final line that arrived without a trailing newline.
    buffer += decoder.decode();
    if (buffer.trim()) yield* processLine(buffer);
    if (!completed) {
      throw new Error(
        `Provider ${this.name} stream from ${this.endpoint} ended before completion ` +
          `(no [DONE] or finish_reason); partial response discarded`
      );
    }
    return { finishReason };
  }
}
