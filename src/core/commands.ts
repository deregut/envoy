import { availableCodes, translator } from '../i18n/catalog';
import { matchOne } from '../i18n/negotiate';
import { archiveChat, recentMessages } from '../db/messages';
import { addMemory } from '../db/memories';
import { setUserLanguage } from '../db/users';
import { signToken } from '../util/crypto';
import type { Button } from '../platforms/types';
import type { Turn } from './context';
import { createLinkCode, LINK_CODE_TTL_MINUTES, redeemLinkCode } from './linking';
import { effectiveLimits } from './quota';
import { usageToday } from './quota';
import { getSession, putSession } from './session';
import { deleteUserData } from './gdpr';
import { backupMemories } from './memory';

export const AUTO_LANGUAGE = 'auto';
const DELETE_CONFIRM_MS = 5 * 60_000;
const EXPORT_TTL_MINUTES = 15;

/** Language picker built from whatever languages are discovered at runtime. */
export function languageButtons(turn: Turn): Button[][] {
  const langs = [...turn.catalog.languages.values()].map((l) => ({ id: 'lang', value: l.meta.code, label: l.meta.nativeName, style: (l.meta.code === turn.user.language ? 'primary' : 'secondary') as Button['style'] }));
  const rows: Button[][] = [];
  for (let i = 0; i < langs.length; i += 3) rows.push(langs.slice(i, i + 3));
  rows.push([{ id: 'lang', value: AUTO_LANGUAGE, label: turn.t('bot.lang.auto'), style: turn.user.language ? 'secondary' : 'primary' }]);
  return rows;
}

async function setLanguage(turn: Turn, requested: string): Promise<void> {
  if (requested.toLowerCase() === AUTO_LANGUAGE) {
    await setUserLanguage(turn.env, turn.user.id, null);
    turn.user.language = null;
    // Re-negotiate from the platform hint so the confirmation is in the new language.
    const hint = turn.event.user.locale;
    const lang = (hint && matchOne(hint, availableCodes(turn.catalog))) || turn.catalog.defaultCode;
    await turn.send({ text: translator(turn.catalog, lang)('bot.lang.auto_set') });
    return;
  }
  const code = matchOne(requested, availableCodes(turn.catalog));
  if (!code) {
    const list = [...turn.catalog.languages.values()].map((l) => `${l.meta.nativeName} (${l.meta.code})`).join(', ');
    await turn.send({ text: turn.t('bot.lang.unknown', { code: requested, list }), buttons: languageButtons(turn) });
    return;
  }
  await setUserLanguage(turn.env, turn.user.id, code);
  turn.user.language = code;
  const t = translator(turn.catalog, code);
  await turn.send({ text: t('bot.lang.set', { language: t.meta.nativeName }) });
}

export async function handleCommand(turn: Turn, name: string, args: string): Promise<void> {
  const { t, env, user } = turn;
  switch (name) {
    case 'start':
      await turn.send({ text: `${t('bot.start', { name: turn.event.user.name ?? '' })}\n\n${t('bot.help')}`.replace(/\s+!/, '!') });
      return;
    case 'help':
      await turn.send({ title: t('app.name'), text: t('bot.help') });
      return;
    case 'lang':
      if (args) await setLanguage(turn, args.split(/\s+/)[0]);
      else await turn.send({ text: t('bot.lang.prompt'), buttons: languageButtons(turn) });
      return;
    case 'reset': {
      if (turn.cfg.ai.memoryEnabled) await summarizeToMemory(turn).catch((e) => console.warn('summary failed', e));
      await archiveChat(env, user.id, turn.chatKey);
      await turn.send({ text: t('bot.reset.done') });
      return;
    }
    case 'link': {
      if (!args) {
        const code = await createLinkCode(env, user.id);
        await turn.send({ text: t('bot.link.code', { code, minutes: LINK_CODE_TTL_MINUTES }), ephemeral: true });
        return;
      }
      const r = await redeemLinkCode(env, args.split(/\s+/)[0], turn.event.platform, turn.event.user.id, user.id);
      await turn.send({ text: t(r.status === 'linked' ? 'bot.link.success' : r.status === 'same' ? 'bot.link.same' : 'bot.link.invalid'), ephemeral: true });
      return;
    }
    case 'usage': {
      const limits = effectiveLimits(user, turn.cfg);
      const u = await usageToday(env, user.id);
      await turn.send({
        text: t('bot.usage', {
          requests: u.requests,
          tokens: u.tokens,
          requestLimit: limits.dailyRequests ?? t('bot.unlimited'),
          tokenLimit: limits.dailyTokens ?? t('bot.unlimited'),
          role: t(`role.${user.role}`),
        }),
        ephemeral: true,
      });
      return;
    }
    case 'exportmydata': {
      const origin = (env.PUBLIC_URL || turn.event.origin || '').replace(/\/+$/, '');
      const secret = env.ENCRYPTION_KEY;
      if (!origin || !secret) {
        await turn.send({ text: t('bot.export.unavailable'), ephemeral: true });
        return;
      }
      const token = await signToken(secret, { uid: user.id, p: 'export' }, EXPORT_TTL_MINUTES * 60);
      await turn.send({ text: t('bot.export.link', { minutes: EXPORT_TTL_MINUTES, url: `${origin}/gdpr/export?token=${token}` }), ephemeral: true });
      return;
    }
    case 'deletemydata': {
      const s = await getSession(env, user.id);
      s.pendingDelete = Date.now() + DELETE_CONFIRM_MS;
      await putSession(env, user.id, s);
      await turn.send({
        text: t('bot.delete.confirm'),
        buttons: [[{ id: 'delete', value: 'yes', label: t('bot.delete.yes'), style: 'danger' }, { id: 'delete', value: 'no', label: t('bot.delete.no') }]],
        ephemeral: true,
      });
      return;
    }
    default:
      await turn.send({ text: t('bot.unknown_command') });
  }
}

export async function handleAction(turn: Turn, id: string, value: string): Promise<void> {
  const { t, env, user } = turn;
  if (id === 'lang') return setLanguage(turn, value);
  if (id === 'delete') {
    const s = await getSession(env, user.id);
    if (value !== 'yes') {
      delete s.pendingDelete;
      await putSession(env, user.id, s);
      await turn.send({ text: t('bot.delete.cancelled'), ephemeral: true });
      return;
    }
    if (!s.pendingDelete || s.pendingDelete < Date.now()) {
      await turn.send({ text: t('bot.delete.expired'), ephemeral: true });
      return;
    }
    const goodbye = t('bot.delete.done');
    await deleteUserData(env, user.id, turn.deps.storage(env));
    await turn.send({ text: goodbye, ephemeral: true });
    return;
  }
  await turn.send({ text: t('bot.unknown_command') });
}

/** On /reset, condense the chat into a long-term memory summary. */
async function summarizeToMemory(turn: Turn): Promise<void> {
  const history = await recentMessages(turn.env, turn.user.id, turn.chatKey, turn.cfg.ai.historyWindow);
  const dialogue = history.filter((m) => m.role === 'user' || m.role === 'assistant');
  if (dialogue.length < 4) return;
  const provider = await turn.deps.createProvider(turn.env, turn.cfg);
  const res = await provider.chat({
    model: turn.cfg.ai.model,
    messages: [
      { role: 'system', content: turn.t('ai.summary_prompt', { language: turn.t.meta.nativeName }) },
      { role: 'user', content: dialogue.map((m) => `${m.role}: ${m.content}`).join('\n').slice(-12_000) },
    ],
    maxTokens: 400,
  });
  if (res.content.trim()) {
    await addMemory(turn.env, turn.user.id, 'summary', res.content.trim());
    await backupMemories(turn.env, turn.user.id);
  }
}
