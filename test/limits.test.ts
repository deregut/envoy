import { describe, expect, it } from 'vitest';
import { checkRateLimit, MemoryCounterStore } from '../src/core/ratelimit';
import { effectiveLimits, quotaExceeded, recordUsage, usageToday } from '../src/core/quota';
import { DEFAULT_ROLE_LIMITS } from '../src/config';
import { upsertUserForIdentity } from '../src/db/users';
import { MemoryKV } from './helpers/kv';
import { makeEnv } from './helpers/env';

describe('rate limiter', () => {
  it('allows up to the limit per window then blocks', async () => {
    const kv = new MemoryKV();
    const t0 = 1_700_000_000_000;
    for (let i = 0; i < 3; i++) expect((await checkRateLimit(kv, 'ratelimit:u', 3, 60, t0 + i)).allowed).toBe(true);
    const blocked = await checkRateLimit(kv, 'ratelimit:u', 3, 60, t0 + 10);
    expect(blocked).toMatchObject({ allowed: false, remaining: 0, resetAt: t0 + 60_000 });
    expect((await checkRateLimit(kv, 'ratelimit:other', 3, 60, t0 + 10)).allowed).toBe(true);
  });
  it('resets after the window', async () => {
    const kv = new MemoryCounterStore();
    const t0 = Date.now();
    await checkRateLimit(kv, 'k', 1, 60, t0);
    expect((await checkRateLimit(kv, 'k', 1, 60, t0 + 1000)).allowed).toBe(false);
    expect((await checkRateLimit(kv, 'k', 1, 60, t0 + 61_000)).allowed).toBe(true);
  });
  it('is disabled with limit 0 and tolerates corrupt state', async () => {
    const kv = new MemoryKV();
    expect((await checkRateLimit(kv, 'k', 0)).allowed).toBe(true);
    expect(kv.store.size).toBe(0);
    await kv.put('k', 'garbage');
    expect((await checkRateLimit(kv, 'k', 1)).allowed).toBe(true);
  });
  it('writes KV with a valid TTL (>= 60s)', async () => {
    const kv = new MemoryKV(); // throws if TTL < 60
    await expect(checkRateLimit(kv, 'k', 5, 10)).resolves.toMatchObject({ allowed: true });
  });
});

describe('quotas', () => {
  const cfg = { roleLimits: DEFAULT_ROLE_LIMITS };
  it('uses role defaults, per-user overrides win', () => {
    expect(effectiveLimits({ role: 'guest', daily_request_quota: null, daily_token_quota: null }, cfg)).toEqual(DEFAULT_ROLE_LIMITS.guest);
    expect(effectiveLimits({ role: 'user', daily_request_quota: 5, daily_token_quota: null }, cfg)).toMatchObject({ dailyRequests: 5, dailyTokens: 200_000 });
    expect(effectiveLimits({ role: 'admin', daily_request_quota: null, daily_token_quota: null }, cfg).dailyRequests).toBeNull();
  });
  it('detects exceeded request and token quotas', () => {
    const l = { dailyRequests: 2, dailyTokens: 100, tools: true };
    expect(quotaExceeded({ requests: 1, tokens: 99 }, l)).toBeNull();
    expect(quotaExceeded({ requests: 2, tokens: 0 }, l)).toBe('requests');
    expect(quotaExceeded({ requests: 0, tokens: 100 }, l)).toBe('tokens');
    expect(quotaExceeded({ requests: 1e9, tokens: 1e9 }, { dailyRequests: null, dailyTokens: null, tools: true })).toBeNull();
  });
  it('tracks usage per user per UTC day across platforms', async () => {
    const env = makeEnv();
    const { user } = await upsertUserForIdentity(env, 'telegram', '1', 'A', 'user');
    const day = Date.UTC(2026, 0, 1, 12);
    await recordUsage(env, user.id, 'telegram', 10, 5, day);
    await recordUsage(env, user.id, 'slack', 1, 1, day);
    await recordUsage(env, user.id, 'telegram', 100, 100, day + 86_400_000);
    expect(await usageToday(env, user.id, day)).toEqual({ requests: 2, tokens: 17 });
    expect(await usageToday(env, user.id, day + 86_400_000)).toEqual({ requests: 1, tokens: 200 });
  });
});
