import type { Env } from '../env';

/** Short-lived per-user state in KV (session:{user_id}). */
export interface Session {
  /** Expiry (ms) of a pending /deletemydata confirmation. */
  pendingDelete?: number;
  /** Cached platform locale hints (e.g. Slack users.info). */
  locales?: Record<string, string>;
}

const key = (userId: string) => `session:${userId}`;

export async function getSession(env: Env, userId: string): Promise<Session> {
  return ((await env.KV.get(key(userId), 'json')) as Session | null) ?? {};
}

export async function putSession(env: Env, userId: string, s: Session): Promise<void> {
  await env.KV.put(key(userId), JSON.stringify(s), { expirationTtl: 60 * 60 * 24 * 7 });
}

export async function deleteSession(env: Env, userId: string): Promise<void> {
  await env.KV.delete(key(userId));
}
