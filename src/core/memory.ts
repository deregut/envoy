import type { Env } from '../env';
import { flag } from '../config';
import { listMemories } from '../db/memories';
import { selectStorage, userPrefix } from '../storage';

/** Optional mirror of a user's memories to R2/S3 (MEMORY_BACKUP=true). */
export async function backupMemories(env: Env, userId: string): Promise<void> {
  if (!flag(env.MEMORY_BACKUP)) return;
  const storage = selectStorage(env);
  if (!storage.persistent) return;
  const memories = await listMemories(env, userId, 1000);
  await storage.put(`${userPrefix(userId)}memories.json`, JSON.stringify({ userId, memories }, null, 2), 'application/json');
}
