import type { ToolRegistry } from '../tools/registry';
import type { Tool, ToolContext } from '../tools/types';
import type { AIProvider, ChatMessage, Usage } from './types';

export interface AgentRun {
  text: string;
  usage: Usage;
  toolsUsed: string[];
  /** Assistant/tool messages produced during the loop (for logging). */
  transcript: ChatMessage[];
}

/** Function-calling loop: model -> tool calls -> tool results -> model … until a plain answer. */
export async function runAgent(opts: {
  provider: AIProvider;
  model: string;
  messages: ChatMessage[];
  registry: ToolRegistry;
  tools: Tool[];
  ctx: ToolContext;
  maxIterations: number;
}): Promise<AgentRun> {
  const messages = [...opts.messages];
  const usage: Usage = { input: 0, output: 0 };
  const toolsUsed: string[] = [];
  const transcript: ChatMessage[] = [];
  const specs = opts.registry.specs(opts.tools);
  const allowed = opts.tools.map((t) => t.name);

  for (let i = 0; ; i++) {
    const allowTools = specs.length > 0 && i < opts.maxIterations;
    const res = await opts.provider.chat({ model: opts.model, messages, tools: allowTools ? specs : undefined });
    usage.input += res.usage.input;
    usage.output += res.usage.output;
    if (!allowTools || res.toolCalls.length === 0) {
      return { text: res.content.trim(), usage, toolsUsed, transcript };
    }
    const assistant: ChatMessage = { role: 'assistant', content: res.content, toolCalls: res.toolCalls };
    messages.push(assistant);
    transcript.push(assistant);
    for (const call of res.toolCalls) {
      toolsUsed.push(call.name);
      const result = await opts.registry.execute(call.name, call.arguments, opts.ctx, allowed);
      const toolMsg: ChatMessage = { role: 'tool', content: result, toolCallId: call.id, name: call.name };
      messages.push(toolMsg);
      transcript.push(toolMsg);
    }
  }
}
