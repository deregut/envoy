import { describe, expect, it } from 'vitest';
import { telegramAdapter } from '../src/platforms/telegram';
import { makeEnv, mockFetch } from './helpers/env';

const env = makeEnv({ TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_WEBHOOK_SECRET: 'tg-secret_1' });
const req = (secret?: string) =>
  new Request('https://bot.example/webhooks/telegram', { method: 'POST', headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {} });
const from = { id: 42, first_name: 'Ada', last_name: 'L', language_code: 'zh-hant' };

describe('telegram adapter', () => {
  it('is configured only with token and secret', () => {
    expect(telegramAdapter.isConfigured(env)).toBe(true);
    expect(telegramAdapter.isConfigured(makeEnv())).toBe(false);
  });

  it('validates the secret token header', async () => {
    expect(await telegramAdapter.verify(req('tg-secret_1'), '', env)).toBe(true);
    expect(await telegramAdapter.verify(req('wrong'), '', env)).toBe(false);
    expect(await telegramAdapter.verify(req(), '', env)).toBe(false);
    expect(await telegramAdapter.verify(req('tg-secret_1'), '', makeEnv())).toBe(false);
  });

  it('parses commands with bot suffix and args', () => {
    const body = { update_id: 1, message: { message_id: 5, from, chat: { id: 42, type: 'private' }, text: '/lang@EnvoyBot zh-TW', entities: [{ type: 'bot_command', offset: 0, length: 14 }] } };
    const { events, response } = telegramAdapter.parse(JSON.stringify(body), req(), env) as any;
    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'command', command: { name: 'lang', args: 'zh-TW' }, user: { id: '42', name: 'Ada L', locale: 'zh-hant' }, chat: { type: 'dm' } });
  });

  it('parses text, strips control characters, and normalizes photos/documents', () => {
    const body = {
      update_id: 2,
      message: { message_id: 6, from, chat: { id: 42, type: 'private' }, caption: 'look\u0000 here', photo: [{ file_id: 's', width: 90 }, { file_id: 'L', width: 1280, file_size: 1000 }], document: { file_id: 'd1', file_name: 'a.pdf', mime_type: 'application/pdf' } },
    };
    const [ev] = (telegramAdapter.parse(JSON.stringify(body), req(), env) as any).events;
    expect(ev.kind).toBe('message');
    expect(ev.text).toBe('look here');
    expect(ev.media).toEqual([
      { kind: 'image', fileId: 'L', name: 'photo_6.jpg', mime: 'image/jpeg', size: 1000 },
      { kind: 'file', fileId: 'd1', name: 'a.pdf', mime: 'application/pdf', size: undefined },
    ]);
  });

  it('ignores group chatter unless the bot is mentioned, and ignores bots', () => {
    const group = (extra: object) => JSON.stringify({ update_id: 3, message: { message_id: 7, from, chat: { id: -1, type: 'group' }, text: 'hello', ...extra } });
    expect((telegramAdapter.parse(group({}), req(), env) as any).events).toHaveLength(0);
    expect((telegramAdapter.parse(group({ entities: [{ type: 'mention', offset: 0, length: 4 }] }), req(), env) as any).events).toHaveLength(1);
    const bot = JSON.stringify({ update_id: 4, message: { message_id: 8, from: { id: 9, is_bot: true }, chat: { id: 9, type: 'private' }, text: 'x' } });
    expect((telegramAdapter.parse(bot, req(), env) as any).events).toHaveLength(0);
  });

  it('parses inline-keyboard callbacks as actions', () => {
    const body = { update_id: 9, callback_query: { id: 'cq1', from, data: 'lang:zh-TW', message: { message_id: 1, chat: { id: 42, type: 'private' } } } };
    const [ev] = (telegramAdapter.parse(JSON.stringify(body), req(), env) as any).events;
    expect(ev).toMatchObject({ kind: 'action', action: { id: 'lang', value: 'zh-TW' }, reply: { chatId: 42, callbackQueryId: 'cq1' } });
  });

  it('sends messages with inline keyboards, answers callbacks, and chunks long text', async () => {
    const f = mockFetch();
    const ev: any = { platform: 'telegram', reply: { chatId: 42, callbackQueryId: 'cq1' } };
    await telegramAdapter.send(env, ev, { text: 'x'.repeat(5000), buttons: [[{ id: 'lang', value: 'en', label: 'English' }]] }, f.fetch);
    expect(f.calls.map((c) => c.url.split('/').pop())).toEqual(['answerCallbackQuery', 'sendMessage', 'sendMessage']);
    expect(f.calls[0].url).toContain('/bot123:abc/');
    expect(f.calls[1].body.reply_markup).toBeUndefined();
    expect(f.calls[2].body.reply_markup.inline_keyboard[0][0]).toEqual({ text: 'English', callback_data: 'lang:en' });
    expect(f.calls[1].body.text.length + f.calls[2].body.text.length).toBe(5000);
  });

  it('downloads media through getFile', async () => {
    const f = mockFetch((url) => (url.endsWith('/getFile') ? Response.json({ ok: true, result: { file_path: 'photos/p.jpg' } }) : url.includes('/file/bot') ? new Response('IMG') : undefined));
    const m = await telegramAdapter.fetchMedia!(env, { kind: 'image', fileId: 'L', name: 'p.jpg', mime: 'image/jpeg' }, f.fetch);
    expect(new TextDecoder().decode(m.data)).toBe('IMG');
    expect(f.calls[1].url).toBe('https://api.telegram.org/file/bot123:abc/photos/p.jpg');
  });
});
