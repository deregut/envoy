import type { Env } from '../env';
import { flag } from '../config';
import { decryptString, encryptString } from '../util/crypto';
import { newId } from '../util/ids';

export interface StoredMessage {
  id: string;
  user_id: string;
  chat_key: string;
  platform: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tokens: number;
  created_at: number;
}

async function sealed(env: Env, content: string): Promise<string> {
  return flag(env.ENCRYPT_MESSAGES) && env.ENCRYPTION_KEY ? encryptString(env.ENCRYPTION_KEY, content) : content;
}

export async function openContent(env: Env, content: string): Promise<string> {
  try {
    return await decryptString(env.ENCRYPTION_KEY ?? '', content);
  } catch {
    return '[unreadable: encrypted with a different key]';
  }
}

export async function addMessage(
  env: Env,
  m: { userId: string; chatKey: string; platform: string; role: StoredMessage['role']; content: string; tokens?: number },
): Promise<StoredMessage> {
  const row: StoredMessage = {
    id: newId(),
    user_id: m.userId,
    chat_key: m.chatKey,
    platform: m.platform,
    role: m.role,
    content: m.content,
    tokens: m.tokens ?? 0,
    created_at: Date.now(),
  };
  await env.DB.prepare(
    'INSERT INTO conversations (id, user_id, chat_key, platform, role, content, tokens, archived, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)',
  )
    .bind(row.id, row.user_id, row.chat_key, row.platform, row.role, await sealed(env, row.content), row.tokens, row.created_at)
    .run();
  return row;
}

/** Last `window` non-archived messages of a user in a chat, oldest first. */
export async function recentMessages(env: Env, userId: string, chatKey: string, window: number): Promise<StoredMessage[]> {
  if (window <= 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM conversations WHERE user_id = ?1 AND chat_key = ?2 AND archived = 0
     ORDER BY created_at DESC, rowid DESC LIMIT ?3`,
  )
    .bind(userId, chatKey, window)
    .all<StoredMessage>();
  const rows = (results ?? []).reverse();
  for (const r of rows) r.content = await openContent(env, r.content);
  return rows;
}

export async function archiveChat(env: Env, userId: string, chatKey: string): Promise<number> {
  const r = await env.DB.prepare('UPDATE conversations SET archived = 1 WHERE user_id = ?1 AND chat_key = ?2 AND archived = 0')
    .bind(userId, chatKey)
    .run();
  return r.meta?.changes ?? 0;
}

export async function listChats(env: Env, opts: { userId?: string; limit?: number }) {
  const { results } = await env.DB.prepare(
    `SELECT c.chat_key, c.user_id, c.platform, COUNT(*) AS messages, MAX(c.created_at) AS last_at, u.display_name
     FROM conversations c JOIN users u ON u.id = c.user_id
     WHERE (?1 IS NULL OR c.user_id = ?1)
     GROUP BY c.chat_key, c.user_id ORDER BY last_at DESC LIMIT ?2`,
  )
    .bind(opts.userId ?? null, Math.min(opts.limit ?? 100, 500))
    .all();
  return results ?? [];
}

export async function chatMessages(env: Env, chatKey: string, userId: string, limit = 200): Promise<StoredMessage[]> {
  const { results } = await env.DB.prepare(
    'SELECT * FROM conversations WHERE chat_key = ?1 AND user_id = ?2 ORDER BY created_at DESC, rowid DESC LIMIT ?3',
  )
    .bind(chatKey, userId, Math.min(limit, 1000))
    .all<StoredMessage>();
  const rows = (results ?? []).reverse();
  for (const r of rows) r.content = await openContent(env, r.content);
  return rows;
}
