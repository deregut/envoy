import type { Env, QueueMessage } from '../env';
import { getAdapter } from '../platforms';
import type { NormalizedEvent } from '../platforms/types';
import { json } from '../util/http';
import { checkRateLimit, MemoryCounterStore, platformRateKey } from './ratelimit';
import { processEvent } from './processor';
import { routeEvent } from './route';

const MAX_BODY = 1_000_000;
const platformCounters = new MemoryCounterStore();

/**
 * Webhook entry point: verify -> parse -> de-duplicate -> enqueue, and return
 * the platform's ack immediately. The AI work happens in the queue consumer.
 */
export async function handleWebhook(req: Request, env: Env, ctx: ExecutionContext, platform: string): Promise<Response> {
  const adapter = getAdapter(platform);
  if (!adapter) return json({ error: 'unknown platform' }, 404);
  if (!adapter.isConfigured(env)) return json({ error: `${platform} is not configured` }, 503);
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: 'payload too large' }, 413);
  if (!(await adapter.verify(req, raw, env))) return json({ error: 'invalid signature' }, 401);

  let result;
  try {
    result = await adapter.parse(raw, req, env);
  } catch {
    return json({ error: 'bad request' }, 400);
  }
  if (!result.events.length) return result.response;

  const limit = parseInt(env.PLATFORM_RATE_LIMIT_PER_MINUTE ?? '600', 10);
  const rl = await checkRateLimit(platformCounters, platformRateKey(platform), Number.isFinite(limit) ? limit : 600);
  if (!rl.allowed) return result.response; // ack so the platform doesn't retry, but drop the work

  const origin = new URL(req.url).origin;
  let events: NormalizedEvent[] = result.events.map((e) => ({ ...e, origin }));
  if (adapter.redelivers) events = await dedupe(env, events);
  if (events.length) await dispatch(env, ctx, events);
  return result.response;
}

async function dedupe(env: Env, events: NormalizedEvent[]): Promise<NormalizedEvent[]> {
  const fresh: NormalizedEvent[] = [];
  for (const e of events) {
    const key = `dedupe:${e.id}`;
    if (await env.KV.get(key)) continue;
    await env.KV.put(key, '1', { expirationTtl: 600 });
    fresh.push(e);
  }
  return fresh;
}

/** Queue when bound; otherwise process after the response with waitUntil. */
export async function dispatch(env: Env, ctx: ExecutionContext, events: NormalizedEvent[]): Promise<void> {
  if (env.QUEUE) {
    await env.QUEUE.sendBatch(events.map((event) => ({ body: { type: 'event', event } satisfies QueueMessage })));
    return;
  }
  ctx.waitUntil(Promise.all(events.map((e) => routeEvent(env, e).catch((err) => console.error('inline processing failed', err)))));
}

export { processEvent };
