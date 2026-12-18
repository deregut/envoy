/** Minimal key/value store so the limiter works on KV or in memory. */
export interface CounterStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * Fixed-window rate limiter. With KV it is best-effort (eventually consistent),
 * which is fine for abuse protection; use a Durable Object for strict limits.
 * `limit <= 0` disables limiting.
 */
export async function checkRateLimit(
  store: CounterStore,
  key: string,
  limit: number,
  windowSeconds = 60,
  now = Date.now(),
): Promise<RateLimitResult> {
  if (limit <= 0) return { allowed: true, remaining: Infinity, resetAt: now };
  const windowMs = windowSeconds * 1000;
  let state = { count: 0, reset: now + windowMs };
  const raw = await store.get(key);
  if (raw) {
    try {
      const s = JSON.parse(raw) as { count: number; reset: number };
      if (s.reset > now) state = s;
    } catch {
      /* corrupt -> new window */
    }
  }
  if (state.count >= limit) return { allowed: false, remaining: 0, resetAt: state.reset };
  state.count++;
  // KV requires expirationTtl >= 60.
  const ttl = Math.max(60, Math.ceil((state.reset - now) / 1000));
  await store.put(key, JSON.stringify(state), { expirationTtl: ttl });
  return { allowed: true, remaining: limit - state.count, resetAt: state.reset };
}

/** In-isolate store (used for the platform-wide limiter to avoid KV's 1 write/sec/key limit). */
export class MemoryCounterStore implements CounterStore {
  private m = new Map<string, { v: string; exp: number }>();
  async get(key: string) {
    const e = this.m.get(key);
    if (!e) return null;
    if (e.exp < Date.now()) {
      this.m.delete(key);
      return null;
    }
    return e.v;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }) {
    this.m.set(key, { v: value, exp: Date.now() + (opts?.expirationTtl ?? 3600) * 1000 });
  }
}

export const userRateKey = (userId: string) => `ratelimit:${userId}`;
export const platformRateKey = (platform: string) => `ratelimit:platform:${platform}`;
