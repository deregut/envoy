import type { Env } from '../env';
import { randomCode } from '../util/ids';

export const LINK_CODE_TTL_MINUTES = 10;

export async function createLinkCode(env: Env, userId: string, now = Date.now()): Promise<string> {
  const code = randomCode(8);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM link_codes WHERE user_id = ?1 OR expires_at < ?2').bind(userId, now),
    env.DB.prepare('INSERT INTO link_codes (code, user_id, expires_at) VALUES (?1, ?2, ?3)').bind(code, userId, now + LINK_CODE_TTL_MINUTES * 60_000),
  ]);
  return code;
}

export type LinkResult = { status: 'invalid' } | { status: 'same' } | { status: 'linked'; userId: string; merged: boolean };

/**
 * Attach the platform identity (platform, platformId), currently owned by
 * `currentUserId`, to the user that created `code`. If the current user has no
 * other identities left, its data is merged into the target and it is removed.
 */
export async function redeemLinkCode(env: Env, rawCode: string, platform: string, platformId: string, currentUserId: string, now = Date.now()): Promise<LinkResult> {
  const code = rawCode.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,16}$/.test(code)) return { status: 'invalid' };
  const row = await env.DB.prepare('SELECT user_id, expires_at FROM link_codes WHERE code = ?1').bind(code).first<{ user_id: string; expires_at: number }>();
  if (!row || row.expires_at < now) return { status: 'invalid' };
  const target = row.user_id;
  if (target === currentUserId) return { status: 'same' };

  await env.DB.batch([
    env.DB.prepare('DELETE FROM link_codes WHERE code = ?1').bind(code),
    env.DB.prepare('UPDATE identities SET user_id = ?1 WHERE platform = ?2 AND platform_id = ?3').bind(target, platform, platformId),
  ]);
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM identities WHERE user_id = ?1').bind(currentUserId).first<{ n: number }>();
  if (Number(left?.n ?? 0) > 0) return { status: 'linked', userId: target, merged: false };

  // Merge the now-orphaned user into the target.
  await env.DB.batch([
    env.DB.prepare('UPDATE conversations SET user_id = ?1 WHERE user_id = ?2').bind(target, currentUserId),
    env.DB.prepare('UPDATE memories SET user_id = ?1 WHERE user_id = ?2').bind(target, currentUserId),
    env.DB.prepare('UPDATE files SET user_id = ?1 WHERE user_id = ?2').bind(target, currentUserId),
    env.DB.prepare(
      `INSERT INTO usage (user_id, day, platform, requests, tokens_in, tokens_out)
       SELECT ?1, day, platform, requests, tokens_in, tokens_out FROM usage WHERE user_id = ?2 AND true
       ON CONFLICT(user_id, day, platform) DO UPDATE SET requests = requests + excluded.requests,
         tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
    ).bind(target, currentUserId),
    env.DB.prepare('DELETE FROM usage WHERE user_id = ?1').bind(currentUserId),
    env.DB.prepare('DELETE FROM link_codes WHERE user_id = ?1').bind(currentUserId),
    env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(currentUserId),
  ]);
  return { status: 'linked', userId: target, merged: true };
}
