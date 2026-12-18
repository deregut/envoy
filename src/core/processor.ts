import type { Env } from '../env';
import { loadConfig } from '../config';
import { loadCatalog, negotiate, translator } from '../i18n/catalog';
import { upsertUserForIdentity } from '../db/users';
import { addMessage, recentMessages, type StoredMessage } from '../db/messages';
import { listMemories } from '../db/memories';
import { getAdapter } from '../platforms';
import type { MediaRef, NormalizedEvent, OutgoingMessage } from '../platforms/types';
import { createProvider } from '../ai/providers';
import { runAgent } from '../ai/agent';
import type { ChatMessage } from '../ai/types';
import { toolRegistry } from '../tools';
import { selectStorage, userPrefix } from '../storage';
import { newId } from '../util/ids';
import { safeFileName } from '../util/sanitize';
import type { Deps, Turn } from './context';
import { handleAction, handleCommand } from './commands';
import { checkRateLimit, userRateKey } from './ratelimit';
import { effectiveLimits, quotaExceeded, recordUsage, usageToday } from './quota';
import { getSession, putSession } from './session';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const defaultDeps = (): Deps => ({
  fetch: (...a) => fetch(...a),
  registry: toolRegistry,
  createProvider: (env, cfg) => createProvider(env, cfg),
  storage: selectStorage,
});

export const chatKeyOf = (e: NormalizedEvent) => `${e.platform}:${e.chat.id}`;

/**
 * Full workflow for one inbound event:
 * identify user & language -> commands/actions -> limits -> context -> model -> localized reply.
 */
export async function processEvent(env: Env, event: NormalizedEvent, deps: Deps = defaultDeps()): Promise<void> {
  const adapter = getAdapter(event.platform);
  if (!adapter) throw new Error(`unknown platform ${event.platform}`);
  const [cfg, catalog] = await Promise.all([loadConfig(env), loadCatalog(env)]);
  const { user } = await upsertUserForIdentity(env, event.platform, event.user.id, event.user.name ?? null, cfg.newUserRole);

  // Language: stored preference -> platform hint -> default.
  let hint = event.user.locale ?? null;
  if (!user.language && !hint && adapter.fetchUserLocale) {
    const session = await getSession(env, user.id);
    hint = session.locales?.[event.platform] ?? null;
    if (!hint) {
      hint = await adapter.fetchUserLocale(env, event, deps.fetch).catch(() => null);
      if (hint) await putSession(env, user.id, { ...session, locales: { ...session.locales, [event.platform]: hint } });
    }
    event.user.locale = hint ?? undefined;
  }
  const lang = negotiate(catalog, { userPreference: user.language, platformHint: hint });

  const turn: Turn = {
    env,
    deps,
    event,
    adapter,
    cfg,
    catalog,
    user,
    t: translator(catalog, lang),
    chatKey: chatKeyOf(event),
    send: (msg: OutgoingMessage) => adapter.send(env, event, msg, deps.fetch),
  };

  try {
    if (user.blocked) return await turn.send({ text: turn.t('bot.blocked') });

    const rl = await checkRateLimit(env.KV, userRateKey(user.id), user.role === 'admin' ? 0 : cfg.rateLimitPerMinute);
    if (!rl.allowed) return await turn.send({ text: turn.t('bot.ratelimited') });

    if (event.kind === 'action' && event.action) return await handleAction(turn, event.action.id, event.action.value);
    if (event.kind === 'command' && event.command) return await handleCommand(turn, event.command.name, event.command.args);
    await handleChat(turn);
  } catch (e) {
    console.error('processEvent failed', event.platform, (e as Error).stack ?? e);
    await turn.send({ text: turn.t('bot.error') }).catch(() => undefined);
  }
}

async function storeMedia(turn: Turn, media: MediaRef[]): Promise<string[]> {
  const notes: string[] = [];
  const storage = turn.deps.storage(turn.env);
  for (const m of media) {
    const name = safeFileName(m.name);
    if (!storage.persistent || !turn.adapter.fetchMedia) {
      notes.push(turn.t('bot.file.not_persisted', { name }));
      continue;
    }
    if ((m.size ?? 0) > MAX_FILE_BYTES) {
      notes.push(turn.t('bot.file.too_large', { name, limit: MAX_FILE_BYTES / 1024 / 1024 }));
      continue;
    }
    const file = await turn.adapter.fetchMedia(turn.env, m, turn.deps.fetch);
    if (file.data.byteLength > MAX_FILE_BYTES) {
      notes.push(turn.t('bot.file.too_large', { name, limit: MAX_FILE_BYTES / 1024 / 1024 }));
      continue;
    }
    const id = newId();
    const key = `${userPrefix(turn.user.id)}files/${id}-${name}`;
    await storage.put(key, file.data, file.contentType);
    await turn.env.DB.prepare('INSERT INTO files (id, user_id, storage_key, name, content_type, size, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
      .bind(id, turn.user.id, key, name, file.contentType, file.data.byteLength, Date.now())
      .run();
    notes.push(turn.t('bot.file.saved', { name }));
  }
  return notes;
}

async function handleChat(turn: Turn): Promise<void> {
  const { env, event, cfg, user, t, deps } = turn;
  let text = event.text?.trim() ?? '';
  if (event.media?.length) {
    const notes = await storeMedia(turn, event.media);
    if (!text) return turn.send({ text: notes.join('\n') });
    text += `\n\n[${event.media.map((m) => safeFileName(m.name)).join(', ')}]`;
  }
  if (!text) return turn.send({ text: t('bot.empty') });

  const limits = effectiveLimits(user, cfg);
  if (quotaExceeded(await usageToday(env, user.id), limits)) return turn.send({ text: t('bot.quota_exceeded') });

  const [history, memories] = await Promise.all([
    recentMessages(env, user.id, turn.chatKey, cfg.ai.historyWindow),
    cfg.ai.memoryEnabled ? listMemories(env, user.id, 20) : Promise.resolve([]),
  ]);

  const toolCtx = { env, userId: user.id, lang: t.lang, fetch: deps.fetch, config: { webSearchProvider: cfg.ai.webSearchProvider, memoryEnabled: cfg.ai.memoryEnabled } };
  const tools = limits.tools ? deps.registry.active(cfg.ai.enabledTools, toolCtx) : [];

  const system = [
    t('ai.system_prompt', { platform: event.platform, language: t.meta.nativeName, date: new Date().toISOString().slice(0, 10) }),
    tools.length ? t('ai.tools_hint') : '',
    memories.length ? `${t('ai.memory_header')}\n${memories.map((m) => `- ${m.content}`).join('\n')}` : '',
    cfg.ai.extraPrompt,
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages: ChatMessage[] = [
    { role: 'system', content: system },
    ...history.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, content: m.content }) as ChatMessage),
    { role: 'user', content: text },
  ];

  const stored = (m: StoredMessage) => deps.onStored?.(m);
  stored(await addMessage(env, { userId: user.id, chatKey: turn.chatKey, platform: event.platform, role: 'user', content: text }));

  const provider = await deps.createProvider(env, cfg);
  const run = await runAgent({ provider, model: cfg.ai.model, messages, registry: deps.registry, tools, ctx: toolCtx, maxIterations: cfg.ai.maxToolIterations });
  const answer = run.text || t('bot.error');

  stored(
    await addMessage(env, { userId: user.id, chatKey: turn.chatKey, platform: event.platform, role: 'assistant', content: answer, tokens: run.usage.input + run.usage.output }),
  );
  await recordUsage(env, user.id, event.platform, run.usage.input, run.usage.output);
  await turn.send({ text: answer });
}
