export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
  metadata?: Record<string, any>;
}

export interface ChatRequest {
  userId: string;
  provider: string;
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  conversationId?: string;
  localConversationId?: string;
  metadata?: Record<string, any>;
}

/** Completion metadata a streaming provider returns when its stream ends. */
export interface StreamChatResult {
  /** Upstream finish reason, e.g. "stop" or "length" (max_tokens hit). */
  finishReason?: string;
}

export interface ChatResponse {
  id: string;
  provider: string;
  model: string;
  content: string;
  finishReason?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  raw?: any;
}
