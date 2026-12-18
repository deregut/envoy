import type { Env } from '../env';
import { openContent } from '../db/messages';
import { selectStorage, userPrefix, type StorageProvider } from '../storage';
import { userRateKey } from './ratelimit';
import { deleteSession } from './session';

/** GDPR Art. 20 — everything stored about a user, decrypted. */
export async function exportUserData(env: Env, userId: string) {
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?1').bind(userId).first();
  if (!user) return null;
  const q = (sql: string) => env.DB.prepare(sql).bind(userId).all().then((r) => r.results ?? []);
  const [identities, conversations, memories, usage, files] = await Promise.all([
    q('SELECT platform, platform_id, username, created_at FROM identities WHERE user_id = ?1'),
    q('SELECT id, chat_key, platform, role, content, tokens, archived, created_at FROM conversations WHERE user_id = ?1 ORDER BY created_at'),
    q('SELECT id, kind, content, created_at FROM memories WHERE user_id = ?1 ORDER BY created_at'),
    q('SELECT day, platform, requests, tokens_in, tokens_out FROM usage WHERE user_id = ?1 ORDER BY day'),
    q('SELECT id, storage_key, name, content_type, size, created_at FROM files WHERE user_id = ?1'),
  ]);
  for (const c of conversations as { content: string }[]) c.content = await openContent(env, c.content);
  return { exported_at: new Date().toISOString(), user, identities, conversations, memories, usage, files };
}

/** GDPR Art. 17 — delete every row, object and KV entry belonging to a user. */
export async function deleteUserData(env: Env, userId: string, storage: StorageProvider = selectStorage(env)): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM conversations WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM memories WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM usage WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM files WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM link_codes WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM identities WHERE user_id = ?1').bind(userId),
    env.DB.prepare('DELETE FROM users WHERE id = ?1').bind(userId),
  ]);
  await Promise.all([
    storage.deletePrefix(userPrefix(userId)).catch((e) => console.error('storage delete failed', e)),
    deleteSession(env, userId),
    env.KV.delete(userRateKey(userId)),
  ]);
}
