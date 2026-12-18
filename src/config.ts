import type { Env } from './env';
import { getSettings } from './db/settings';

/**
 * The only place a fallback language literal exists. Every other module asks
 * `defaultLanguage(env)`. Override with the DEFAULT_LANGUAGE var.
 */
const FALLBACK_DEFAULT_LANGUAGE = 'en';

export function defaultLanguage(env: Pick<Env, 'DEFAULT_LANGUAGE'>): string {
  return (env.DEFAULT_LANGUAGE || '').trim() || FALLBACK_DEFAULT_LANGUAGE;
}

/** Optional APP_NAME override; otherwise the localized "app.name" message is used. */
export function appNameOverride(env: Pick<Env, 'APP_NAME'>): string | null {
  return (env.APP_NAME || '').trim() || null;
}

export type Role = 'admin' | 'user' | 'guest';
export const ROLES: readonly Role[] = ['admin', 'user', 'guest'];

export interface RoleLimits {
  dailyRequests: number | null; // null = unlimited
  dailyTokens: number | null;
  tools: boolean;
}

export const DEFAULT_ROLE_LIMITS: Record<Role, RoleLimits> = {
  admin: { dailyRequests: null, dailyTokens: null, tools: true },
  user: { dailyRequests: 200, dailyTokens: 200_000, tools: true },
  guest: { dailyRequests: 20, dailyTokens: 20_000, tools: false },
};

export interface AppConfig {
  appNameOverride: string | null;
  defaultLanguage: string;
  ai: {
    provider: string;
    model: string;
    baseUrl: string;
    /** Encrypted key stored via dashboard (decrypted lazily); falls back to AI_API_KEY. */
    apiKeyEncrypted: string | null;
    historyWindow: number;
    maxToolIterations: number;
    enabledTools: string[];
    extraPrompt: string;
    webSearchProvider: string;
    memoryEnabled: boolean;
  };
  roleLimits: Record<Role, RoleLimits>;
  newUserRole: Role;
  rateLimitPerMinute: number;
  platformRateLimitPerMinute: number;
}

const int = (v: unknown, d: number) => {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};
const bool = (v: unknown, d: boolean) => (v === undefined || v === null || v === '' ? d : v === true || v === 'true' || v === '1');
const list = (v: unknown) =>
  Array.isArray(v) ? v.map(String) : String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** Env vars, overridden by dashboard settings stored in D1. */
export async function loadConfig(env: Env): Promise<AppConfig> {
  const s = await getSettings(env);
  const ai = (s['ai'] ?? {}) as Record<string, unknown>;
  const roleLimits = { ...DEFAULT_ROLE_LIMITS, ...((s['role_limits'] as object) ?? {}) } as Record<Role, RoleLimits>;
  const newRole = String(s['new_user_role'] ?? env.NEW_USER_ROLE ?? 'user') as Role;
  return {
    appNameOverride: appNameOverride(env),
    defaultLanguage: defaultLanguage(env),
    ai: {
      provider: String(ai.provider || env.AI_PROVIDER || 'workers-ai'),
      model: String(ai.model || env.AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      baseUrl: String(ai.baseUrl ?? env.AI_BASE_URL ?? ''),
      apiKeyEncrypted: typeof ai.apiKey === 'string' && ai.apiKey ? ai.apiKey : null,
      historyWindow: int(ai.historyWindow ?? env.HISTORY_WINDOW, 20),
      maxToolIterations: int(ai.maxToolIterations ?? env.MAX_TOOL_ITERATIONS, 4),
      enabledTools: list(ai.enabledTools ?? env.ENABLED_TOOLS ?? 'calculator,current_time'),
      extraPrompt: String(ai.extraPrompt ?? ''),
      webSearchProvider: String(ai.webSearchProvider || env.WEB_SEARCH_PROVIDER || 'none'),
      memoryEnabled: bool(ai.memoryEnabled ?? env.MEMORY_ENABLED, true),
    },
    roleLimits,
    newUserRole: ROLES.includes(newRole) ? newRole : 'user',
    rateLimitPerMinute: int(s['rate_limit_per_minute'] ?? env.RATE_LIMIT_PER_MINUTE, 20),
    platformRateLimitPerMinute: int(env.PLATFORM_RATE_LIMIT_PER_MINUTE, 600),
  };
}

export function flag(v: string | undefined, d = false): boolean {
  return bool(v, d);
}
