import type { Env } from '../env';
import { newId } from '../util/ids';

export interface Memory {
  id: string;
  user_id: string;
  kind: 'fact' | 'summary';
  content: string;
  created_at: number;
}

export async function addMemory(env: Env, userId: string, kind: Memory['kind'], content: string): Promise<Memory> {
  const m: Memory = { id: newId(), user_id: userId, kind, content: content.slice(0, 2000), created_at: Date.now() };
  await env.DB.prepare('INSERT INTO memories (id, user_id, kind, content, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(m.id, m.user_id, m.kind, m.content, m.created_at)
    .run();
  return m;
}

export async function listMemories(env: Env, userId: string, limit = 20): Promise<Memory[]> {
  const { results } = await env.DB.prepare('SELECT * FROM memories WHERE user_id = ?1 ORDER BY created_at DESC LIMIT ?2')
    .bind(userId, limit)
    .all<Memory>();
  return (results ?? []).reverse();
}
