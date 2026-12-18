import type { AIProvider, ChatMessage, ChatRequest, ChatResult } from './types';
import { estimateTokens } from './types';

interface WorkersAIOutput {
  response?: string | Record<string, unknown> | null;
  tool_calls?: { id?: string; name: string; arguments: unknown }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  // Some models return the OpenAI shape.
  choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
}

/** Cloudflare Workers AI via the `AI` binding (function calling on supported models). */
export class WorkersAIProvider implements AIProvider {
  readonly name = 'workers-ai';
  constructor(private ai: { run(model: string, input: Record<string, unknown>): Promise<unknown> }) {}

  static toWire(m: ChatMessage): Record<string, unknown> {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || JSON.stringify(m.toolCalls.map((c) => ({ name: c.name, arguments: safeParse(c.arguments) }))),
      };
    }
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId, name: m.name };
    return { role: m.role, content: m.content };
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const input: Record<string, unknown> = { messages: req.messages.map(WorkersAIProvider.toWire), max_tokens: req.maxTokens ?? 1024 };
    if (req.tools?.length) input.tools = req.tools;
    const out = (await this.ai.run(req.model, input)) as WorkersAIOutput;
    let content = '';
    let toolCalls: ChatResult['toolCalls'] = [];
    if (out.choices) {
      const msg = out.choices[0]?.message ?? {};
      content = msg.content ?? '';
      toolCalls = (msg.tool_calls ?? []).map((c, i) => ({ id: c.id || `call_${i}`, name: c.function.name, arguments: c.function.arguments }));
    } else {
      content = typeof out.response === 'string' ? out.response : out.response ? JSON.stringify(out.response) : '';
      toolCalls = (out.tool_calls ?? []).map((c, i) => ({
        id: c.id || `call_${i}`,
        name: c.name,
        arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}),
      }));
    }
    return {
      content,
      toolCalls,
      usage: {
        input: out.usage?.prompt_tokens ?? estimateTokens(req.messages.map((m) => m.content).join('\n')),
        output: out.usage?.completion_tokens ?? estimateTokens(content),
      },
    };
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
