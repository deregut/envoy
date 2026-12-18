import { describe, expect, it } from 'vitest';
import { evaluate, calculatorTool } from '../src/tools/calculator';
import { currentTimeTool } from '../src/tools/time';
import { webSearchTool, searchProviders } from '../src/tools/websearch';
import { createDefaultRegistry, ToolRegistry } from '../src/tools';
import type { Tool, ToolContext } from '../src/tools/types';
import { runAgent } from '../src/ai/agent';
import type { AIProvider, ChatRequest, ChatResult } from '../src/ai/types';
import { OpenAICompatibleProvider } from '../src/ai/openai';
import { WorkersAIProvider } from '../src/ai/workers-ai';
import { makeEnv, mockFetch } from './helpers/env';

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  env: makeEnv({ WEB_SEARCH_API_KEY: 'k' }),
  userId: 'u1',
  lang: 'en',
  fetch: mockFetch().fetch,
  config: { webSearchProvider: 'none', memoryEnabled: false },
  ...over,
});

describe('calculator (safe parser, no eval)', () => {
  it.each([
    ['1 + 2 * 3', 7],
    ['(1 + 2) * 3', 9],
    ['2 ^ 3 ^ 2', 512],
    ['2 ** 10', 1024],
    ['-2 ^ 2', -4],
    ['--3', 3],
    ['10 % 4', 2],
    ['sqrt(16) + abs(-3)', 7],
    ['max(1, 5, 3) - min(4, 2)', 3],
    ['round(pi * 100) / 100', 3.14],
    ['1.5e3 / 3', 500],
    ['6 × 7 ÷ 2', 21],
    ['log(1000) + ln(e)', 4],
  ])('%s = %s', (expr, want) => {
    expect(evaluate(expr)).toBeCloseTo(want as number, 10);
  });

  it.each(['1 / 0', '2 +', 'foo(1)', 'constructor', 'process.exit()', '"a"', '1; 2', '(1 + 2', 'alert`1`', '1e999 * 10'])('rejects %s', (expr) => {
    expect(() => evaluate(expr)).toThrow();
  });

  it('limits expression size and nesting', () => {
    expect(() => evaluate('1+'.repeat(300) + '1')).toThrow(/too long/);
    expect(() => evaluate('('.repeat(60) + '1' + ')'.repeat(60))).toThrow(/too deep/);
  });

  it('runs as a tool', async () => {
    expect(await calculatorTool.run({ expression: '0.1 + 0.2' }, ctx())).toEqual({ expression: '0.1 + 0.2', result: 0.3 });
  });
});

describe('current_time tool', () => {
  it('formats in the requested zone and user language', async () => {
    const out = (await currentTimeTool.run({ timezone: 'Asia/Taipei' }, ctx({ lang: 'zh-TW' }))) as any;
    expect(out.timezone).toBe('Asia/Taipei');
    expect(out.formatted).toMatch(/\d/);
    await expect(currentTimeTool.run({ timezone: 'Mars/Base' }, ctx())).rejects.toThrow(/invalid time zone/);
  });
});

describe('web_search tool', () => {
  it('is unavailable until a provider is configured', () => {
    expect(webSearchTool.isAvailable!(ctx())).toBe(false);
    expect(webSearchTool.isAvailable!(ctx({ config: { webSearchProvider: 'tavily', memoryEnabled: false } }))).toBe(true);
    expect(webSearchTool.isAvailable!(ctx({ config: { webSearchProvider: 'searxng', memoryEnabled: false } }))).toBe(false);
  });
  it('calls the selected provider', async () => {
    const f = mockFetch(() => Response.json({ results: [{ title: 'T', url: 'https://x', content: 'S' }] }));
    const out = (await webSearchTool.run({ query: 'edge' }, ctx({ fetch: f.fetch, config: { webSearchProvider: 'tavily', memoryEnabled: false } }))) as any;
    expect(out.results).toEqual([{ title: 'T', url: 'https://x', snippet: 'S' }]);
    expect(f.calls[0].url).toBe('https://api.tavily.com/search');
    expect(f.calls[0].headers.authorization).toBe('Bearer k');
    expect([...searchProviders.keys()]).toEqual(['tavily', 'brave', 'searxng']);
  });
});

describe('tool registry', () => {
  it('registers plugins and rejects duplicates / bad names', () => {
    const r = new ToolRegistry();
    const plugin: Tool = { name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} }, run: async (a) => a };
    r.register(plugin);
    expect(() => r.register(plugin)).toThrow(/already/);
    expect(() => r.register({ ...plugin, name: 'bad name' })).toThrow(/invalid/);
    expect(r.specs([plugin])[0]).toEqual({ type: 'function', function: { name: 'echo', description: 'echo', parameters: { type: 'object', properties: {} } } });
  });
  it('executes safely: unknown, disallowed, bad JSON and thrown errors become tool output', async () => {
    const r = createDefaultRegistry();
    expect(JSON.parse(await r.execute('nope', '{}', ctx(), ['nope'])).error).toMatch(/unknown/);
    expect(JSON.parse(await r.execute('calculator', '{"expression":"1+1"}', ctx(), [])).error).toMatch(/unknown/);
    expect(JSON.parse(await r.execute('calculator', '{oops', ctx(), ['calculator'])).error).toMatch(/JSON/);
    expect(JSON.parse(await r.execute('calculator', '{"expression":"1/0"}', ctx(), ['calculator'])).error).toMatch(/division/);
    expect(JSON.parse(await r.execute('calculator', { expression: '6*7' }, ctx(), ['calculator'])).result).toBe(42);
  });
  it('filters active tools by config and availability', () => {
    const r = createDefaultRegistry();
    expect(r.active(['calculator', 'web_search', 'save_memory', 'missing'], ctx()).map((t) => t.name)).toEqual(['calculator']);
  });
});

class ScriptedProvider implements AIProvider {
  name = 'scripted';
  requests: ChatRequest[] = [];
  constructor(private script: ChatResult[]) {}
  async chat(req: ChatRequest) {
    this.requests.push(JSON.parse(JSON.stringify(req)));
    return this.script.shift() ?? { content: 'done', toolCalls: [], usage: { input: 1, output: 1 } };
  }
}

describe('function-calling loop', () => {
  it('executes tool calls and feeds results back', async () => {
    const p = new ScriptedProvider([
      { content: '', toolCalls: [{ id: 'c1', name: 'calculator', arguments: '{"expression":"12*12"}' }], usage: { input: 10, output: 5 } },
      { content: '144', toolCalls: [], usage: { input: 20, output: 2 } },
    ]);
    const r = createDefaultRegistry();
    const run = await runAgent({ provider: p, model: 'm', messages: [{ role: 'user', content: '12*12?' }], registry: r, tools: [calculatorTool], ctx: ctx(), maxIterations: 3 });
    expect(run.text).toBe('144');
    expect(run.toolsUsed).toEqual(['calculator']);
    expect(run.usage).toEqual({ input: 30, output: 7 });
    const toolMsg = p.requests[1].messages.at(-1)!;
    expect(toolMsg).toMatchObject({ role: 'tool', toolCallId: 'c1', name: 'calculator' });
    expect(JSON.parse(toolMsg.content).result).toBe(144);
  });
  it('stops offering tools after maxIterations', async () => {
    const call = { content: '', toolCalls: [{ id: 'x', name: 'calculator', arguments: '{"expression":"1"}' }], usage: { input: 1, output: 1 } };
    const p = new ScriptedProvider([call, call, { content: 'final', toolCalls: [], usage: { input: 1, output: 1 } }]);
    const run = await runAgent({ provider: p, model: 'm', messages: [], registry: createDefaultRegistry(), tools: [calculatorTool], ctx: ctx(), maxIterations: 2 });
    expect(run.text).toBe('final');
    expect(p.requests[2].tools).toBeUndefined();
  });
});

describe('AI providers', () => {
  it('OpenAI-compatible: sends tools and parses tool calls (works for Groq too)', async () => {
    const f = mockFetch(() => Response.json({ choices: [{ message: { content: null, tool_calls: [{ id: 'a', function: { name: 'calculator', arguments: '{}' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 4 } }));
    const p = new OpenAICompatibleProvider('groq', 'https://api.groq.com/openai/v1/', 'gk', f.fetch);
    const res = await p.chat({ model: 'llama', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [{ id: 'z', name: 'calculator', arguments: '{}' }] }, { role: 'tool', content: '1', toolCallId: 'z', name: 'calculator' }], tools: createDefaultRegistry().specs([calculatorTool]) });
    expect(f.calls[0].url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(f.calls[0].headers.authorization).toBe('Bearer gk');
    expect(f.calls[0].body.tool_choice).toBe('auto');
    expect(f.calls[0].body.messages[1].tool_calls[0]).toEqual({ id: 'z', type: 'function', function: { name: 'calculator', arguments: '{}' } });
    expect(f.calls[0].body.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'z' });
    expect(res).toEqual({ content: '', toolCalls: [{ id: 'a', name: 'calculator', arguments: '{}' }], usage: { input: 3, output: 4 } });
  });
  it('OpenAI-compatible: surfaces API errors', async () => {
    const p = new OpenAICompatibleProvider('openai', 'https://x/v1', 'k', mockFetch(() => new Response('nope', { status: 429 })).fetch);
    await expect(p.chat({ model: 'm', messages: [] })).rejects.toThrow(/429/);
  });
  it('Workers AI: parses native and OpenAI-shaped outputs', async () => {
    const native = new WorkersAIProvider({ run: async () => ({ response: null, tool_calls: [{ name: 'calculator', arguments: { expression: '1+1' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }) });
    expect((await native.chat({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).toolCalls[0]).toEqual({ id: 'call_0', name: 'calculator', arguments: '{"expression":"1+1"}' });
    const oai = new WorkersAIProvider({ run: async () => ({ choices: [{ message: { content: 'hi' } }] }) });
    const r = await oai.chat({ model: 'm', messages: [{ role: 'user', content: 'abcd' }] });
    expect(r.content).toBe('hi');
    expect(r.usage.input).toBeGreaterThan(0);
  });
});
