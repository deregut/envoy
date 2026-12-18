import type { Env } from '../env';
import { timingSafeEqual } from '../util/crypto';

export type AuthResult = 'ok' | 'unauthorized' | 'unconfigured';

export function checkAdmin(req: Request, env: Env): AuthResult {
  if (!env.ADMIN_TOKEN) return 'unconfigured';
  const h = req.headers.get('authorization') ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  return token && timingSafeEqual(token, env.ADMIN_TOKEN) ? 'ok' : 'unauthorized';
}

/** Secret for signed links/tickets. */
export const signingSecret = (env: Env) => env.ENCRYPTION_KEY || env.ADMIN_TOKEN || '';
