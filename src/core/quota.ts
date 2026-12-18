import type { Env } from '../env';
import type { AppConfig, RoleLimits } from '../config';
import type { UserRow } from '../db/users';
import { utcDay } from '../util/ids';

export interface UsageToday {
  requests: number;
  tokens: number;
}

/** Per-user overrides beat role defaults. */
export function effectiveLimits(user: Pick<UserRow, 'role' | 'daily_request_quota' | 'daily_token_quota'>, cfg: Pick<AppConfig, 'roleLimits'>): RoleLimits {
  const role = cfg.roleLimits[user.role] ?? cfg.roleLimits.guest;
  return {
    dailyRequests: user.daily_request_quota ?? role.dailyRequests,
    dailyTokens: user.daily_token_quota ?? role.dailyTokens,
    tools: role.tools,
  };
}

export function quotaExceeded(usage: UsageToday, limits: RoleLimits): 'requests' | 'tokens' | null {
  if (limits.dailyRequests !== null && usage.requests >= limits.dailyRequests) return 'requests';
  if (limits.dailyTokens !== null && usage.tokens >= limits.dailyTokens) return 'tokens';
  return null;
}

export async function usageToday(env: Env, userId: string, now = Date.now()): Promise<UsageToday> {
  const r = await env.DB.prepare(
    'SELECT COALESCE(SUM(requests), 0) AS requests, COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens FROM usage WHERE user_id = ?1 AND day = ?2',
  )
    .bind(userId, utcDay(now))
    .first<{ requests: number; tokens: number }>();
  return { requests: Number(r?.requests ?? 0), tokens: Number(r?.tokens ?? 0) };
}

export async function recordUsage(env: Env, userId: string, platform: string, tokensIn: number, tokensOut: number, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO usage (user_id, day, platform, requests, tokens_in, tokens_out) VALUES (?1, ?2, ?3, 1, ?4, ?5)
     ON CONFLICT(user_id, day, platform) DO UPDATE SET requests = requests + 1, tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
  )
    .bind(userId, utcDay(now), platform, Math.round(tokensIn), Math.round(tokensOut))
    .run();
}
