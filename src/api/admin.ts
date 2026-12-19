import type { Env } from '../env';
import { DEFAULT_ROLE_LIMITS, loadConfig, ROLES, type Role, type RoleLimits } from '../config';
import { getSettings, putSetting } from '../db/settings';
import { getUser, listIdentities, listUsers, updateUser, type UserPatch } from '../db/users';
import { chatMessages, listChats } from '../db/messages';
import { completeness, invalidateCatalog, loadCatalog, validatePack } from '../i18n/catalog';
import { PROVIDER_NAMES } from '../ai/providers';
import { toolRegistry } from '../tools';
import { searchProviders } from '../tools/websearch';
import { selectStorage } from '../storage';
import { platformStatus } from '../platforms';
import { setupTelegram } from '../platforms/telegram';
import { COMMAND_NAMES } from '../core/commands-list';
import { translator } from '../i18n/catalog';
import { exportUserData, deleteUserData } from '../core/gdpr';
import { usageToday } from '../core/quota';
import { encryptString, signToken } from '../util/crypto';
import { HttpError, json, readJson } from '../util/http';
import { isValidLangCode } from '../util/sanitize';
import { utcDay } from '../util/ids';
import { signingSecret } from './auth';

type Handler = (req: Request, env: Env, params: Record<string, string>, url: URL) => Promise<Response>;
const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, pattern, keys, handler });
}

export async function handleAdmin(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/^\/api\/admin/, '') || '/';
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    try {
      return await r.handler(req, env, params, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error('admin api error', e);
      return json({ error: 'internal error' }, 500);
    }
  }
  return json({ error: 'not found' }, 404);
}

const intOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, 'quota must be a non-negative integer or empty');
  return n;
};

// --- session / stats -------------------------------------------------------
route('GET', '/session', async (_req, env) => json({ ok: true, defaultLanguage: (await loadConfig(env)).defaultLanguage }));

/** The last `n` UTC days, oldest first, with zero rows for days without usage. */
function lastDays(n: number, rows: { day: string; requests: number; tokens: number }[]) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  return Array.from({ length: n }, (_, i) => {
    const day = utcDay(Date.now() - (n - 1 - i) * 86400_000);
    const r = byDay.get(day);
    return { day, requests: Number(r?.requests ?? 0), tokens: Number(r?.tokens ?? 0) };
  });
}

route('GET', '/stats', async (_req, env) => {
  const today = utcDay();
  const since = utcDay(Date.now() - 13 * 86400_000);
  const [users, messages, todayRow, days, byPlatform] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM conversations').first<{ n: number }>(),
    env.DB.prepare('SELECT COALESCE(SUM(requests),0) AS requests, COALESCE(SUM(tokens_in+tokens_out),0) AS tokens FROM usage WHERE day = ?1').bind(today).first<{ requests: number; tokens: number }>(),
    env.DB.prepare('SELECT day, SUM(requests) AS requests, SUM(tokens_in+tokens_out) AS tokens FROM usage WHERE day >= ?1 GROUP BY day ORDER BY day').bind(since).all(),
    env.DB.prepare('SELECT platform, COUNT(*) AS users FROM identities GROUP BY platform ORDER BY users DESC').all(),
  ]);
  return json({
    users: users?.n ?? 0,
    messages: messages?.n ?? 0,
    requestsToday: todayRow?.requests ?? 0,
    tokensToday: todayRow?.tokens ?? 0,
    days: lastDays(14, (days.results ?? []) as { day: string; requests: number; tokens: number }[]),
    byPlatform: byPlatform.results ?? [],
  });
});

// --- users -------------------------------------------------------------------
route('GET', '/users', async (_req, env, _p, url) =>
  json({ users: await listUsers(env, { q: url.searchParams.get('q') ?? undefined, offset: Number(url.searchParams.get('offset') ?? 0) }) }),
);

route('GET', '/users/:id', async (_req, env, { id }) => {
  const user = await getUser(env, id);
  if (!user) throw new HttpError(404, 'user not found');
  const [identities, usage] = await Promise.all([listIdentities(env, id), usageToday(env, id)]);
  return json({ user, identities, usage });
});

route('PATCH', '/users/:id', async (req, env, { id }) => {
  if (!(await getUser(env, id))) throw new HttpError(404, 'user not found');
  const body = await readJson<Record<string, unknown>>(req);
  const patch: UserPatch = {};
  if ('role' in body) {
    if (!ROLES.includes(body.role as Role)) throw new HttpError(400, 'invalid role');
    patch.role = body.role as Role;
  }
  if ('language' in body) {
    if (body.language !== null && body.language !== '' && !isValidLangCode(body.language)) throw new HttpError(400, 'invalid language');
    patch.language = (body.language as string) || null;
  }
  if ('daily_request_quota' in body) patch.daily_request_quota = intOrNull(body.daily_request_quota);
  if ('daily_token_quota' in body) patch.daily_token_quota = intOrNull(body.daily_token_quota);
  if ('blocked' in body) patch.blocked = !!body.blocked;
  await updateUser(env, id, patch);
  return json({ user: await getUser(env, id) });
});

route('DELETE', '/users/:id', async (_req, env, { id }) => {
  if (!(await getUser(env, id))) throw new HttpError(404, 'user not found');
  await deleteUserData(env, id);
  return json({ deleted: true });
});

route('GET', '/users/:id/export', async (_req, env, { id }) => {
  const data = await exportUserData(env, id);
  if (!data) throw new HttpError(404, 'user not found');
  return json(data, 200, { 'content-disposition': `attachment; filename="user-${id}.json"` });
});

// --- conversations -------------------------------------------------------------
route('GET', '/conversations', async (_req, env, _p, url) => json({ chats: await listChats(env, { userId: url.searchParams.get('user_id') ?? undefined }) }));

route('GET', '/conversations/messages', async (_req, env, _p, url) => {
  const chatKey = url.searchParams.get('chat_key');
  const userId = url.searchParams.get('user_id');
  if (!chatKey || !userId) throw new HttpError(400, 'chat_key and user_id are required');
  return json({ messages: await chatMessages(env, chatKey, userId) });
});

route('POST', '/live-ticket', async (req, env) => {
  const { chat_key } = await readJson<{ chat_key?: string }>(req);
  if (!chat_key || chat_key.length > 200) throw new HttpError(400, 'chat_key is required');
  if (!env.CONVERSATIONS) throw new HttpError(501, 'Durable Objects are not bound');
  return json({ ticket: await signToken(signingSecret(env), { ck: chat_key, p: 'live' }, 60) });
});

// --- AI / tools config ---------------------------------------------------------
route('GET', '/config', async (_req, env) => {
  const cfg = await loadConfig(env);
  const { apiKeyEncrypted, ...ai } = cfg.ai;
  return json({
    ai: { ...ai, apiKeySet: !!apiKeyEncrypted, envApiKeySet: !!env.AI_API_KEY },
    providers: PROVIDER_NAMES,
    tools: toolRegistry.names(),
    searchProviders: ['none', ...searchProviders.keys()],
    roleLimits: cfg.roleLimits,
    newUserRole: cfg.newUserRole,
    rateLimitPerMinute: cfg.rateLimitPerMinute,
  });
});

route('PUT', '/config', async (req, env) => {
  const body = await readJson<Record<string, any>>(req);
  const settings = await getSettings(env);
  if (body.ai) {
    const cur = (settings['ai'] ?? {}) as Record<string, unknown>;
    const a = body.ai as Record<string, unknown>;
    const next: Record<string, unknown> = { ...cur };
    if ('provider' in a) {
      if (!PROVIDER_NAMES.includes(a.provider as (typeof PROVIDER_NAMES)[number])) throw new HttpError(400, 'invalid provider');
      next.provider = a.provider;
    }
    for (const k of ['model', 'baseUrl', 'extraPrompt'] as const) if (k in a) next[k] = String(a[k] ?? '').slice(0, 4000);
    if (next.baseUrl && !/^https?:\/\//.test(String(next.baseUrl))) throw new HttpError(400, 'baseUrl must be an http(s) URL');
    for (const k of ['historyWindow', 'maxToolIterations'] as const) if (k in a) next[k] = Math.min(intOrNull(a[k]) ?? 0, 200);
    if ('enabledTools' in a) next.enabledTools = (Array.isArray(a.enabledTools) ? a.enabledTools : []).map(String).filter((n) => toolRegistry.get(n));
    if ('webSearchProvider' in a) next.webSearchProvider = String(a.webSearchProvider);
    if ('memoryEnabled' in a) next.memoryEnabled = !!a.memoryEnabled;
    if (typeof a.apiKey === 'string' && a.apiKey) {
      if (!env.ENCRYPTION_KEY) throw new HttpError(400, 'ENCRYPTION_KEY secret is required to store API keys');
      next.apiKey = await encryptString(env.ENCRYPTION_KEY, a.apiKey);
    }
    if (a.clearApiKey) delete next.apiKey;
    await putSetting(env, 'ai', next);
  }
  if (body.roleLimits) {
    const out: Record<string, RoleLimits> = {};
    for (const r of ROLES) {
      const v = body.roleLimits[r] ?? DEFAULT_ROLE_LIMITS[r];
      out[r] = { dailyRequests: intOrNull(v.dailyRequests), dailyTokens: intOrNull(v.dailyTokens), tools: !!v.tools };
    }
    await putSetting(env, 'role_limits', out);
  }
  if ('newUserRole' in body) {
    if (body.newUserRole !== 'user' && body.newUserRole !== 'guest') throw new HttpError(400, 'newUserRole must be user or guest');
    await putSetting(env, 'new_user_role', body.newUserRole);
  }
  if ('rateLimitPerMinute' in body) await putSetting(env, 'rate_limit_per_minute', intOrNull(body.rateLimitPerMinute) ?? 0);
  return json({ ok: true });
});

// --- languages -----------------------------------------------------------------
route('GET', '/languages/:code', async (_req, env, { code }) => {
  const c = await loadCatalog(env);
  const entry = c.languages.get(code);
  const row = await env.DB.prepare('SELECT meta, messages FROM translations WHERE lang_code = ?1').bind(code).first<{ meta: string; messages: string }>();
  if (!entry && !row) throw new HttpError(404, 'unknown language');
  return json({
    meta: entry?.meta ?? JSON.parse(row!.meta),
    messages: entry?.messages ?? {},
    override: row ? { meta: JSON.parse(row.meta), messages: JSON.parse(row.messages) } : null,
    sources: entry?.sources ?? [],
    missing: completeness(c, code).missing,
    defaultMessages: c.languages.get(c.defaultCode)?.messages ?? {},
  });
});

route('PUT', '/languages/:code', async (req, env, { code }) => {
  if (!isValidLangCode(code)) throw new HttpError(400, 'invalid language code');
  let pack;
  try {
    pack = validatePack(await readJson(req, 2_000_000), code);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
  await env.DB.prepare(
    'INSERT INTO translations (lang_code, meta, messages, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(lang_code) DO UPDATE SET meta = excluded.meta, messages = excluded.messages, updated_at = excluded.updated_at',
  )
    .bind(code, JSON.stringify(pack.$meta), JSON.stringify(pack.messages), Date.now())
    .run();
  invalidateCatalog();
  return json({ ok: true, code });
});

route('DELETE', '/languages/:code', async (_req, env, { code }) => {
  await env.DB.prepare('DELETE FROM translations WHERE lang_code = ?1').bind(code).run();
  invalidateCatalog();
  return json({ ok: true });
});

// --- storage -------------------------------------------------------------------
route('GET', '/storage', async (_req, env) => {
  const s = selectStorage(env);
  return json({ requested: env.STORAGE_PROVIDER || 'none', active: s.kind, persistent: s.persistent, ...s.describe() });
});

route('POST', '/storage/test', async (_req, env) => {
  const s = selectStorage(env);
  if (!s.persistent) return json({ ok: false, error: 'storage provider is none' });
  const key = `healthcheck/${crypto.randomUUID()}.txt`;
  const started = Date.now();
  try {
    await s.put(key, 'ok', 'text/plain');
    const got = await s.get(key);
    await s.delete(key);
    const ok = !!got && new TextDecoder().decode(got.body) === 'ok';
    return json({ ok, ms: Date.now() - started, error: ok ? undefined : 'read-back mismatch' });
  } catch (e) {
    return json({ ok: false, error: (e as Error).message });
  }
});

// --- platforms -----------------------------------------------------------------
route('GET', '/platforms', async (req, env) => {
  const origin = (env.PUBLIC_URL || new URL(req.url).origin).replace(/\/+$/, '');
  return json({ platforms: platformStatus(env).map((p) => ({ ...p, webhookUrl: `${origin}/webhooks/${p.name}` })) });
});

route('POST', '/platforms/telegram/setup', async (req, env) => {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) throw new HttpError(400, 'Telegram secrets are not configured');
  const c = await loadCatalog(env);
  const def = translator(c, c.defaultCode);
  const describe = (t: (k: string) => string) => (cmd: string) => t(`cmd.${cmd}`);
  await setupTelegram(
    env,
    env.PUBLIC_URL || new URL(req.url).origin,
    [...COMMAND_NAMES],
    [...c.languages.keys()].map((code) => ({ code, describe: describe(translator(c, code)) })),
    describe(def),
  );
  return json({ ok: true });
});
