import type { Env } from '../env';
import { timingSafeEqual } from '../util/crypto';
import { cleanText } from '../util/sanitize';
import { json } from '../util/http';
import { chunkText, decodeAction, encodeAction, type MediaRef, type NormalizedEvent, type OutgoingMessage, type PlatformAdapter, type WebhookResult } from './types';

const API = 'https://api.telegram.org';

interface TgUser { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string }
interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: 'private' | 'group' | 'supergroup' | 'channel' };
  text?: string;
  caption?: string;
  entities?: { type: string; offset: number; length: number }[];
  photo?: { file_id: string; file_size?: number; width: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  reply_to_message?: { from?: TgUser };
}
interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
}

const displayName = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id);

export async function tgCall(env: Env, method: string, body: unknown, fetchImpl: typeof fetch = fetch): Promise<any> {
  const r = await fetchImpl(`${API}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const d = (await r.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: unknown };
  if (!r.ok || !d.ok) throw new Error(`Telegram ${method} failed: ${r.status} ${d.description ?? ''}`);
  return d.result;
}

export const telegramAdapter: PlatformAdapter = {
  name: 'telegram',
  redelivers: true,

  isConfigured: (env) => !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET),

  async verify(req, _raw, env) {
    const got = req.headers.get('x-telegram-bot-api-secret-token');
    return !!env.TELEGRAM_WEBHOOK_SECRET && !!got && timingSafeEqual(got, env.TELEGRAM_WEBHOOK_SECRET);
  },

  parse(raw): WebhookResult {
    const update = JSON.parse(raw) as TgUpdate;
    const ok = json({ ok: true });
    const now = Date.now();

    if (update.callback_query) {
      const cq = update.callback_query;
      const chat = cq.message?.chat;
      if (!chat || !cq.data) return { response: ok, events: [] };
      return {
        response: ok,
        events: [
          {
            id: `tg:${update.update_id}`,
            platform: 'telegram',
            kind: 'action',
            user: { id: String(cq.from.id), name: displayName(cq.from), locale: cq.from.language_code },
            chat: { id: String(chat.id), type: chat.type === 'private' ? 'dm' : 'group' },
            action: decodeAction(cq.data),
            reply: { chatId: chat.id, callbackQueryId: cq.id },
            receivedAt: now,
          },
        ],
      };
    }

    const msg = update.message;
    if (!msg || !msg.from || msg.from.is_bot) return { response: ok, events: [] };
    const text = cleanText(msg.text ?? msg.caption ?? '');
    const isDm = msg.chat.type === 'private';
    const base = {
      id: `tg:${update.update_id}`,
      platform: 'telegram',
      user: { id: String(msg.from.id), name: displayName(msg.from), locale: msg.from.language_code },
      chat: { id: String(msg.chat.id), type: isDm ? 'dm' : 'group' } as const,
      reply: { chatId: msg.chat.id, replyTo: isDm ? undefined : msg.message_id },
      receivedAt: now,
    };

    const media: MediaRef[] = [];
    if (msg.photo?.length) {
      const best = [...msg.photo].sort((a, b) => b.width - a.width)[0];
      media.push({ kind: 'image', fileId: best.file_id, name: `photo_${msg.message_id}.jpg`, mime: 'image/jpeg', size: best.file_size });
    }
    if (msg.document) {
      media.push({ kind: 'file', fileId: msg.document.file_id, name: msg.document.file_name ?? `file_${msg.message_id}`, mime: msg.document.mime_type, size: msg.document.file_size });
    }

    const cmd = msg.entities?.find((e) => e.type === 'bot_command' && e.offset === 0);
    if (cmd && msg.text) {
      const name = msg.text.slice(1, cmd.length).split('@')[0].toLowerCase();
      return { response: ok, events: [{ ...base, kind: 'command', command: { name, args: text.slice(cmd.length).trim() } }] };
    }

    // In groups (privacy mode) only answer mentions and replies to the bot.
    if (!isDm) {
      const mentioned = msg.entities?.some((e) => e.type === 'mention') || msg.reply_to_message?.from?.is_bot;
      if (!mentioned) return { response: ok, events: [] };
    }
    if (!text && !media.length) return { response: ok, events: [] };
    return { response: ok, events: [{ ...base, kind: 'message', text, media: media.length ? media : undefined }] };
  },

  async send(env, event, msg: OutgoingMessage, fetchImpl = fetch) {
    const reply = event.reply as { chatId: number; replyTo?: number; callbackQueryId?: string; answered?: boolean };
    if (reply.callbackQueryId && !reply.answered) {
      reply.answered = true;
      await tgCall(env, 'answerCallbackQuery', { callback_query_id: reply.callbackQueryId }, fetchImpl).catch(() => undefined);
    }
    const full = msg.title ? `${msg.title}\n\n${msg.text}` : msg.text;
    const chunks = chunkText(full, 4000);
    for (let i = 0; i < chunks.length; i++) {
      const last = i === chunks.length - 1;
      await tgCall(
        env,
        'sendMessage',
        {
          chat_id: reply.chatId,
          text: chunks[i],
          ...(reply.replyTo && i === 0 ? { reply_parameters: { message_id: reply.replyTo, allow_sending_without_reply: true } } : {}),
          ...(last && msg.buttons?.length
            ? { reply_markup: { inline_keyboard: msg.buttons.map((row) => row.map((b) => ({ text: b.label, callback_data: encodeAction(b.id, b.value).slice(0, 64) }))) } }
            : {}),
        },
        fetchImpl,
      );
    }
  },

  async fetchMedia(env, media, fetchImpl = fetch) {
    const file = (await tgCall(env, 'getFile', { file_id: media.fileId }, fetchImpl)) as { file_path: string };
    const r = await fetchImpl(`${API}/file/bot${env.TELEGRAM_BOT_TOKEN}/${file.file_path}`);
    if (!r.ok) throw new Error(`Telegram file download failed: ${r.status}`);
    return { data: await r.arrayBuffer(), contentType: media.mime ?? r.headers.get('content-type') ?? 'application/octet-stream' };
  },
};

/** setWebhook + setMyCommands for every discovered language (descriptions come from the locale files). */
export async function setupTelegram(
  env: Env,
  publicUrl: string,
  commands: string[],
  languages: { code: string; describe: (cmd: string) => string }[],
  defaultDescribe: (cmd: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await tgCall(
    env,
    'setWebhook',
    {
      url: `${publicUrl.replace(/\/+$/, '')}/webhooks/telegram`,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    },
    fetchImpl,
  );
  const list = (d: (c: string) => string) => commands.map((c) => ({ command: c, description: d(c).slice(0, 256) }));
  await tgCall(env, 'setMyCommands', { commands: list(defaultDescribe) }, fetchImpl);
  for (const l of languages) {
    // Telegram scopes command lists by 2-letter ISO 639-1 language code.
    const lc = l.code.split('-')[0].toLowerCase();
    if (lc.length !== 2) continue;
    await tgCall(env, 'setMyCommands', { commands: list(l.describe), language_code: lc }, fetchImpl);
  }
}
