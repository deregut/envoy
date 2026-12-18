import type { Env } from '../env';

let memo: { at: number; data: Promise<Record<string, unknown>> } | null = null;
const TTL_MS = 30_000;

export function invalidateSettings(): void {
  memo = null;
}

/** All dashboard-managed settings as parsed JSON (values are never decrypted here). */
export async function getSettings(env: Env): Promise<Record<string, unknown>> {
  if (memo && Date.now() - memo.at < TTL_MS) return memo.data;
  const data = (async () => {
    try {
      const { results } = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
      const out: Record<string, unknown> = {};
      for (const r of results ?? []) {
        try {
          out[r.key] = JSON.parse(r.value);
        } catch {
          /* skip corrupt row */
        }
      }
      return out;
    } catch {
      return {};
    }
  })();
  memo = { at: Date.now(), data };
  return data;
}

export async function putSetting(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO settings (key, value, encrypted, updated_at) VALUES (?1, ?2, 0, ?3) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  )
    .bind(key, JSON.stringify(value), Date.now())
    .run();
  invalidateSettings();
}
