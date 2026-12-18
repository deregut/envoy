import type { ToolSpec } from '../tools/types';

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments. */
  arguments: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface Usage {
  input: number;
  output: number;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens?: number;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  usage: Usage;
}

/** A chat model backend. Add one by implementing this and registering it in ai/providers.ts. */
export interface AIProvider {
  readonly name: string;
  chat(req: ChatRequest): Promise<ChatResult>;
}

export const estimateTokens = (s: string) => Math.ceil(s.length / 4);
