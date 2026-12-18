import type { Env } from '../env';
import type { Role } from '../config';
import { newId } from '../util/ids';

export interface UserRow {
  id: string;
  platform: string;
  platform_id: string;
  display_name: string | null;
  language: string | null;
  role: Role;
  daily_request_quota: number | null;
  daily_token_quota: number | null;
  blocked: number;
  created_at: number;
  updated_at: number;
}

export async function getUser(env: Env, id: string): Promise<UserRow | null> {
  return env.DB.prepare('SELECT * FROM users WHERE id = ?1').bind(id).first<UserRow>();
}

export async function findUserByIdentity(env: Env, platform: string, platformId: string): Promise<UserRow | null> {
  return env.DB.prepare(
    'SELECT u.* FROM identities i JOIN users u ON u.id = i.user_id WHERE i.platform = ?1 AND i.platform_id = ?2',
  )
    .bind(platform, platformId)
    .first<UserRow>();
}

/** Find or create the user behind a platform account. */
export async function upsertUserForIdentity(
  env: Env,
  platform: string,
  platformId: string,
  displayName: string | null,
  role: Role,
): Promise<{ user: UserRow; created: boolean }> {
  const existing = await findUserByIdentity(env, platform, platformId);
  if (existing) {
    if (displayName && displayName !== existing.display_name) {
      await env.DB.prepare('UPDATE users SET display_name = ?1, updated_at = ?2 WHERE id = ?3')
        .bind(displayName, Date.now(), existing.id)
        .run();
      existing.display_name = displayName;
    }
    return { user: existing, created: false };
  }
  const id = newId();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO users (id, platform, platform_id, display_name, language, role, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?6)',
    ).bind(id, platform, platformId, displayName, role, now),
    env.DB.prepare(
      'INSERT OR IGNORE INTO identities (platform, platform_id, user_id, username, created_at) VALUES (?1, ?2, ?3, ?4, ?5)',
    ).bind(platform, platformId, id, displayName, now),
  ]);
  // Lost a race? Return whoever owns the identity.
  const owner = await findUserByIdentity(env, platform, platformId);
  if (owner && owner.id !== id) {
    await env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(id).run();
    return { user: owner, created: false };
  }
  return { user: owner!, created: true };
}

export async function setUserLanguage(env: Env, userId: string, lang: string | null): Promise<void> {
  await env.DB.prepare('UPDATE users SET language = ?1, updated_at = ?2 WHERE id = ?3').bind(lang, Date.now(), userId).run();
}

export interface UserPatch {
  role?: Role;
  language?: string | null;
  daily_request_quota?: number | null;
  daily_token_quota?: number | null;
  blocked?: boolean;
  display_name?: string | null;
}

const PATCHABLE = ['role', 'language', 'daily_request_quota', 'daily_token_quota', 'blocked', 'display_name'] as const;

export async function updateUser(env: Env, id: string, patch: UserPatch): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const col of PATCHABLE) {
    if (col in patch) {
      const v = (patch as Record<string, unknown>)[col];
      sets.push(`${col} = ?${values.length + 1}`); // column names come from a fixed allow-list
      values.push(col === 'blocked' ? (v ? 1 : 0) : v ?? null);
    }
  }
  if (!sets.length) return;
  sets.push(`updated_at = ?${values.length + 1}`);
  values.push(Date.now());
  values.push(id);
  await env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?${values.length}`).bind(...values).run();
}

export async function listIdentities(env: Env, userId: string) {
  const { results } = await env.DB.prepare('SELECT platform, platform_id, username, created_at FROM identities WHERE user_id = ?1')
    .bind(userId)
    .all<{ platform: string; platform_id: string; username: string | null; created_at: number }>();
  return results ?? [];
}

export async function listUsers(env: Env, opts: { q?: string; limit?: number; offset?: number }) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = opts.q ? `%${opts.q.replace(/[%_]/g, '')}%` : null;
  const { results } = await env.DB.prepare(
    `SELECT u.*, (SELECT group_concat(platform, ',') FROM identities i WHERE i.user_id = u.id) AS platforms
     FROM users u
     WHERE (?1 IS NULL OR u.display_name LIKE ?1 OR u.id LIKE ?1 OR u.platform_id LIKE ?1)
     ORDER BY u.created_at DESC LIMIT ?2 OFFSET ?3`,
  )
    .bind(q, limit, offset)
    .all<UserRow & { platforms: string | null }>();
  return results ?? [];
}
