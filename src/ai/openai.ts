import type { AIProvider, ChatMessage, ChatRequest, ChatResult } from './types';
import { estimateTokens } from './types';

/** Any OpenAI Chat Completions–compatible API: OpenAI, Groq, OpenRouter, Together, vLLM, Ollama… */
export class OpenAICompatibleProvider implements AIProvider {
  constructor(
    readonly name: string,
    private baseUrl: string,
    private apiKey: string | undefined,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  static toWire(m: ChatMessage): Record<string, unknown> {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } })),
      };
    }
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId, name: m.name };
    return { role: m.role, content: m.content };
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map(OpenAICompatibleProvider.toWire),
      max_tokens: req.maxTokens ?? 1024,
    };
    if (req.tools?.length) {
      body.tools = req.tools;
      body.tool_choice = 'auto';
    }
    const r = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${this.name} API error ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = (await r.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = d.choices?.[0]?.message ?? {};
    const content = msg.content ?? '';
    return {
      content,
      toolCalls: (msg.tool_calls ?? []).map((c, i) => ({ id: c.id || `call_${i}`, name: c.function.name, arguments: c.function.arguments || '{}' })),
      usage: {
        input: d.usage?.prompt_tokens ?? estimateTokens(req.messages.map((m) => m.content).join('\n')),
        output: d.usage?.completion_tokens ?? estimateTokens(content),
      },
    };
  }
}
