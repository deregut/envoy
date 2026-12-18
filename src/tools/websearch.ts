import type { Tool, ToolContext } from './types';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type SearchProvider = (query: string, ctx: ToolContext) => Promise<SearchResult[]>;

const take = (arr: SearchResult[]) => arr.filter((r) => r.url).slice(0, 5);

/** Registry of web search backends selected by WEB_SEARCH_PROVIDER. Add your own with `searchProviders.set()`. */
export const searchProviders = new Map<string, SearchProvider>([
  [
    'tavily',
    async (query, ctx) => {
      const r = await ctx.fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.env.WEB_SEARCH_API_KEY}` },
        body: JSON.stringify({ query, max_results: 5 }),
      });
      if (!r.ok) throw new Error(`search failed (${r.status})`);
      const d = (await r.json()) as { results?: { title: string; url: string; content: string }[] };
      return take((d.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.content })));
    },
  ],
  [
    'brave',
    async (query, ctx) => {
      const r = await ctx.fetch(`https://api.search.brave.com/res/v1/web/search?count=5&q=${encodeURIComponent(query)}`, {
        headers: { accept: 'application/json', 'x-subscription-token': ctx.env.WEB_SEARCH_API_KEY ?? '' },
      });
      if (!r.ok) throw new Error(`search failed (${r.status})`);
      const d = (await r.json()) as { web?: { results?: { title: string; url: string; description: string }[] } };
      return take((d.web?.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.description })));
    },
  ],
  [
    'searxng',
    async (query, ctx) => {
      const base = (ctx.env.WEB_SEARCH_ENDPOINT ?? '').replace(/\/+$/, '');
      const r = await ctx.fetch(`${base}/search?format=json&q=${encodeURIComponent(query)}&language=${encodeURIComponent(ctx.lang)}`);
      if (!r.ok) throw new Error(`search failed (${r.status})`);
      const d = (await r.json()) as { results?: { title: string; url: string; content: string }[] };
      return take((d.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.content ?? '' })));
    },
  ],
]);

function providerReady(ctx: ToolContext): boolean {
  const p = ctx.config.webSearchProvider;
  if (!searchProviders.has(p)) return false;
  return p === 'searxng' ? !!ctx.env.WEB_SEARCH_ENDPOINT : !!ctx.env.WEB_SEARCH_API_KEY;
}

export const webSearchTool: Tool = {
  name: 'web_search',
  description: 'Search the web for current information. Returns titles, URLs and snippets.',
  parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] },
  isAvailable: providerReady,
  async run(args, ctx) {
    const query = String(args.query ?? '').slice(0, 400);
    if (!query) throw new Error('query is required');
    const provider = searchProviders.get(ctx.config.webSearchProvider);
    if (!provider) throw new Error('web search is not configured');
    return { query, results: await provider(query, ctx) };
  },
};
