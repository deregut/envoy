import type { Tool, ToolContext, ToolSpec } from './types';

export class ToolRegistry {
  private tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`invalid tool name: ${tool.name}`);
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
    return this;
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Tools that are enabled by config and available in this context. */
  active(enabled: readonly string[], ctx: ToolContext): Tool[] {
    return enabled
      .map((n) => this.tools.get(n))
      .filter((t): t is Tool => !!t && (t.isAvailable ? t.isAvailable(ctx) : true));
  }

  specs(tools: Tool[]): ToolSpec[] {
    return tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  /** Run a tool call; never throws — errors are returned to the model as text. */
  async execute(name: string, rawArgs: unknown, ctx: ToolContext, allowed: readonly string[]): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool || !allowed.includes(name)) return JSON.stringify({ error: `unknown tool: ${name}` });
    let args: Record<string, unknown> = {};
    try {
      args = typeof rawArgs === 'string' ? (rawArgs.trim() ? JSON.parse(rawArgs) : {}) : ((rawArgs as Record<string, unknown>) ?? {});
    } catch {
      return JSON.stringify({ error: 'arguments must be valid JSON' });
    }
    try {
      const out = await tool.run(args, ctx);
      const s = typeof out === 'string' ? out : JSON.stringify(out);
      return s.length > 8000 ? s.slice(0, 8000) + '…' : s;
    } catch (e) {
      return JSON.stringify({ error: (e as Error).message || 'tool failed' });
    }
  }
}
