import type { ChatRequest, ChatResponse, StreamChatResult } from '../../../core-types.js';

export interface ProviderAdapter {
  name: string;
  supports(model: string): boolean;
  chat(input: ChatRequest): Promise<ChatResponse>;
  /**
   * Yields text deltas; the generator's return value carries completion
   * metadata (finishReason) so callers can tell a normal stop from a
   * max_tokens truncation. Providers with nothing to report may return
   * void, which callers treat as a normal stop.
   */
  streamChat?(input: ChatRequest): AsyncGenerator<string, StreamChatResult | void, unknown>;
}
