import type { Env } from '../../src/env';
import { createD1 } from './d1';
import { MemoryKV } from './kv';
import { invalidateCatalog } from '../../src/i18n/catalog';
import { invalidateSettings } from '../../src/db/settings';

export const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

export function makeEnv(overrides: Partial<Env> = {}): Env & { KV: MemoryKV & KVNamespace; DB: ReturnType<typeof createD1> } {
  invalidateCatalog();
  invalidateSettings();
  return {
    DB: createD1(),
    KV: new MemoryKV() as unknown as MemoryKV & KVNamespace,
    DEFAULT_LANGUAGE: 'en',
    AI_PROVIDER: 'workers-ai',
    AI_MODEL: 'test-model',
    STORAGE_PROVIDER: 'none',
    ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ADMIN_TOKEN: 'admin-secret',
    RATE_LIMIT_PER_MINUTE: '100',
    ...overrides,
  } as any;
}

/** ExecutionContext that lets tests await waitUntil work. */
export function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext,
    flush: async () => {
      while (pending.length) await pending.shift();
    },
  };
}

/** Records outbound fetches and answers platform APIs with OK. */
export function mockFetch(handler?: (url: string, init: RequestInit) => Response | undefined) {
  const calls: { url: string; method: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const rawBody = req ? await req.clone().text() : init.body;
    let body: any = rawBody;
    try {
      body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
    } catch {
      /* not json */
    }
    const headers = Object.fromEntries(new Headers(req ? req.headers : init.headers).entries());
    calls.push({ url, method: req?.method ?? init.method ?? 'GET', body, headers });
    const custom = handler?.(url, init);
    if (custom) return custom;
    if (url.includes('api.telegram.org')) return Response.json({ ok: true, result: {} });
    if (url.includes('slack.com/api')) return Response.json({ ok: true });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fn, calls };
}
