import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import worker from '../src/index';
import { ConversationSession } from '../src/do/conversation';
import { makeCtx, makeEnv, mockFetch } from './helpers/env';

const TG_SECRET = 'tg_secret';
const SLACK_SECRET = 'slack-signing-secret';

/** Fake Workers AI binding: calls the calculator once when asked about math, then answers. */
function fakeAI() {
  const calls: any[] = [];
  return {
    calls,
    async run(_model: string, input: any) {
      calls.push(JSON.parse(JSON.stringify(input)));
      const last = input.messages.at(-1);
      if (last.role === 'user' && /\d+\s*[*x]\s*\d+/.test(last.content) && input.tools) {
        return { response: null, tool_calls: [{ name: 'calculator', arguments: { expression: last.content.match(/\d+\s*[*]\s*\d+/)[0] } }], usage: { prompt_tokens: 50, completion_tokens: 10 } };
      }
      if (last.role === 'tool') return { response: `= ${JSON.parse(last.content).result}`, usage: { prompt_tokens: 60, completion_tokens: 5 } };
      return { response: `echo: ${last.content}`, usage: { prompt_tokens: 40, completion_tokens: 8 } };
    },
  };
}

let net: ReturnType<typeof mockFetch>;
beforeEach(() => {
  net = mockFetch();
  vi.stubGlobal('fetch', net.fetch);
});
afterEach(() => vi.unstubAllGlobals());

function setup(over: Record<string, unknown> = {}) {
  const ai = fakeAI();
  const env = makeEnv({ TELEGRAM_BOT_TOKEN: 'T0K', TELEGRAM_WEBHOOK_SECRET: TG_SECRET, SLACK_SIGNING_SECRET: SLACK_SECRET, SLACK_BOT_TOKEN: 'xoxb', AI: ai as any, ...over });
  return { env, ai };
}

async function call(env: any, path: string, init: RequestInit = {}) {
  const { ctx, flush } = makeCtx();
  const res = await worker.fetch(new Request(`https://envoy.test${path}`, init), env, ctx);
  await flush();
  return res;
}

let updateId = 1;
const tg = (env: any, message: Record<string, unknown>, from: Record<string, unknown> = { id: 7, first_name: 'Ada', language_code: 'en' }) =>
  call(env, '/webhooks/telegram', {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': TG_SECRET, 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: updateId++, message: { message_id: updateId, from, chat: { id: from.id, type: 'private' }, ...message } }),
  });
const tgCmd = (env: any, text: string, from?: Record<string, unknown>) =>
  tg(env, { text, entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] }, from);
const tgCallback = (env: any, data: string, from = { id: 7, first_name: 'Ada', language_code: 'en' }) =>
  call(env, '/webhooks/telegram', {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': TG_SECRET },
    body: JSON.stringify({ update_id: updateId++, callback_query: { id: `cq${updateId}`, from, data, message: { message_id: 1, chat: { id: from.id, type: 'private' } } } }),
  });
const sent = () => net.calls.filter((c) => c.url.endsWith('/sendMessage')).map((c) => c.body);
const lastText = () => sent().at(-1)?.text as string;

describe('HTTP surface', () => {
  it('serves /health with security headers', async () => {
    const r = await call(makeEnv(), '/health');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: 'ok' });
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });
  it('reports unconfigured platforms and unknown routes', async () => {
    expect((await call(makeEnv(), '/webhooks/discord', { method: 'POST', body: '{}' })).status).toBe(503);
    expect((await call(makeEnv(), '/webhooks/nope', { method: 'POST' })).status).toBe(404);
    expect((await call(makeEnv(), '/api/whatever')).status).toBe(404);
  });
  it('rejects unsigned webhooks on every platform', async () => {
    const kp = generateKeyPairSync('ed25519');
    const pub = (kp.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
    const { env } = setup({ DISCORD_PUBLIC_KEY: pub, DISCORD_APPLICATION_ID: 'a' });
    expect((await call(env, '/webhooks/telegram', { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await call(env, '/webhooks/discord', { method: 'POST', body: '{}', headers: { 'x-signature-ed25519': '00', 'x-signature-timestamp': '1' } })).status).toBe(401);
    expect((await call(env, '/webhooks/slack', { method: 'POST', body: '{}', headers: { 'x-slack-signature': 'v0=00', 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)) } })).status).toBe(401);
    // A correctly signed Discord PING succeeds
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"type":1}';
    const ok = await call(env, '/webhooks/discord', { method: 'POST', body, headers: { 'x-signature-ed25519': sign(null, Buffer.from(ts + body), kp.privateKey).toString('hex'), 'x-signature-timestamp': ts } });
    expect(await ok.json()).toEqual({ type: 1 });
  });
  it('answers Slack url_verification when signed', async () => {
    const { env } = setup();
    const body = JSON.stringify({ type: 'url_verification', challenge: 'c123' });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = 'v0=' + createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${body}`).digest('hex');
    const r = await call(env, '/webhooks/slack', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } });
    expect(await r.json()).toEqual({ challenge: 'c123' });
  });
});

describe('telegram end to end (inline processing)', () => {
  it('answers chat with history, tool calling, usage tracking and the right language', async () => {
    const { env, ai } = setup();
    expect((await tg(env, { text: 'hello' })).status).toBe(200);
    expect(lastText()).toBe('echo: hello');
    await tg(env, { text: 'what is 12 * 12' });
    expect(lastText()).toBe('= 144');
    // System prompt was English, context included the previous turn, tools were offered.
    const req = ai.calls.at(-2);
    expect(req.messages[0].content).toMatch(/^You are Envoy/);
    expect(req.messages[0].content).toContain('Always reply in English');
    expect(req.messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(req.tools.map((t: any) => t.function.name)).toEqual(['calculator', 'current_time']);
    const rows = (await env.DB.prepare('SELECT role, content FROM conversations ORDER BY created_at').all()).results;
    expect(rows).toHaveLength(4);
    const usage = await env.DB.prepare('SELECT requests, tokens_in, tokens_out FROM usage').first<any>();
    expect(usage).toEqual({ requests: 2, tokens_in: 40 + 50 + 60, tokens_out: 8 + 10 + 5 });
  });

  it('negotiates 正體中文 from the Telegram language_code and localizes the AI prompt', async () => {
    const { env, ai } = setup();
    const from = { id: 8, first_name: '小明', language_code: 'zh-hant' };
    await tgCmd(env, '/help', from);
    expect(lastText()).toContain('使者');
    expect(lastText()).toContain('/lang — 選擇語言');
    await tg(env, { text: '你好' }, from);
    expect(ai.calls.at(-1).messages[0].content).toContain('一律使用正體中文回覆');
  });

  it('/lang builds the picker from discovered languages and stores the preference', async () => {
    const { env } = setup();
    await tgCmd(env, '/lang');
    const kb = sent().at(-1).reply_markup.inline_keyboard.flat();
    expect(kb.map((b: any) => b.callback_data)).toEqual(['lang:en', 'lang:zh-TW', 'lang:auto']);
    expect(kb.map((b: any) => b.text)).toEqual(['English', '正體中文', 'Automatic (follow my app)']);
    await tgCallback(env, 'lang:zh-TW');
    expect(lastText()).toBe('語言已設定為正體中文。');
    await tgCmd(env, '/reset');
    expect(lastText()).toBe('對話已清除，我們重新開始吧！');
    await tgCmd(env, '/lang auto');
    expect(lastText()).toBe('Language will now follow your app settings.');
    await tgCmd(env, '/lang xx-YY');
    expect(lastText()).toContain('Unknown language "xx-YY"');
  });

  it('a language uploaded from the dashboard is immediately usable by the bot', async () => {
    const { env } = setup();
    const pack = { $meta: { code: 'fr', name: 'French', nativeName: 'Français', dir: 'ltr' }, messages: { 'bot.reset.done': 'Conversation effacée !' } };
    const auth = { authorization: 'Bearer admin-secret', 'content-type': 'application/json' };
    expect((await call(env, '/api/admin/languages/fr', { method: 'PUT', headers: auth, body: JSON.stringify(pack) })).status).toBe(200);
    const langs = (await (await call(env, '/api/i18n/languages', { headers: { 'accept-language': 'fr-CA,fr;q=0.9' } })).json()) as any;
    expect(langs.languages.map((l: any) => l.code)).toEqual(['en', 'zh-TW', 'fr']);
    expect(langs.negotiated).toBe('fr');
    const fr = langs.languages.find((l: any) => l.code === 'fr');
    expect(fr.sources).toEqual(['d1']);
    expect(fr.completeness).toBeLessThan(5);
    await tgCmd(env, '/reset', { id: 9, first_name: 'Jean', language_code: 'fr' });
    expect(lastText()).toBe('Conversation effacée !');
    await tgCmd(env, '/usage', { id: 9, first_name: 'Jean', language_code: 'fr' });
    expect(lastText()).toMatch(/^Today: 0\/200 requests/); // key-by-key fallback to default
    const msgs = (await (await call(env, '/api/i18n/fr')).json()) as any;
    expect(msgs.messages['dash.nav.users']).toBe('Users');
  });

  it('enforces rate limits and quotas', async () => {
    const { env } = setup({ RATE_LIMIT_PER_MINUTE: '2' });
    await tg(env, { text: 'a' });
    await tg(env, { text: 'b' });
    await tg(env, { text: 'c' });
    expect(lastText()).toMatch(/too quickly/);

    const s2 = setup();
    await tg(s2.env, { text: 'first' });
    await s2.env.DB.prepare('UPDATE users SET daily_request_quota = 1').run();
    await tg(s2.env, { text: 'second' });
    expect(lastText()).toBe("You've reached your daily limit. It resets at 00:00 UTC.");
  });

  it('blocks blocked users and gives guests no tools', async () => {
    const { env, ai } = setup({ NEW_USER_ROLE: 'guest' });
    await tg(env, { text: '3 * 3' });
    expect(ai.calls.at(-1).tools).toBeUndefined();
    await env.DB.prepare('UPDATE users SET blocked = 1').run();
    await tg(env, { text: 'hi' });
    expect(lastText()).toMatch(/disabled by an administrator/);
  });

  it('de-duplicates redelivered updates', async () => {
    const { env, ai } = setup();
    const body = JSON.stringify({ update_id: 999, message: { message_id: 1, from: { id: 7, first_name: 'A' }, chat: { id: 7, type: 'private' }, text: 'once' } });
    const init = { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': TG_SECRET }, body };
    await call(env, '/webhooks/telegram', init);
    await call(env, '/webhooks/telegram', init);
    expect(ai.calls).toHaveLength(1);
  });

  it('stores media in object storage, or says it is not persisted', async () => {
    const objects = new Map<string, unknown>();
    const bucket = { put: async (k: string, v: unknown) => void objects.set(k, v) } as unknown as R2Bucket;
    net = mockFetch((url) => (url.endsWith('/getFile') ? Response.json({ ok: true, result: { file_path: 'docs/a.pdf' } }) : url.includes('/file/botT0K/') ? new Response('PDF') : undefined));
    vi.stubGlobal('fetch', net.fetch);
    const { env } = setup({ STORAGE_PROVIDER: 'r2', BUCKET: bucket });
    await tg(env, { document: { file_id: 'F', file_name: 'a.pdf', mime_type: 'application/pdf', file_size: 3 } });
    expect(lastText()).toBe('📎 Received and saved a.pdf.');
    expect([...objects.keys()][0]).toMatch(/^users\/[0-9a-f-]+\/files\/[0-9a-f-]+-a\.pdf$/);
    expect(await env.DB.prepare('SELECT name, size FROM files').first()).toEqual({ name: 'a.pdf', size: 3 });

    const none = setup();
    await tg(none.env, { document: { file_id: 'F', file_name: 'b.pdf' } });
    expect(lastText()).toContain('File storage is disabled');

    // R2 selected but no BUCKET binding at all (e.g. the [[r2_buckets]] block is commented out): no crash, just not persisted.
    const unbound = setup({ STORAGE_PROVIDER: 'r2', MEMORY_BACKUP: 'true' });
    await tg(unbound.env, { document: { file_id: 'F', file_name: 'c.pdf' } });
    expect(lastText()).toContain('File storage is disabled');
    await tgCmd(unbound.env, '/deletemydata');
    await tgCallback(unbound.env, 'delete:yes');
    expect(lastText()).toBe('All of your data has been deleted. Goodbye!');
  });

  it('/deletemydata asks for confirmation and erases everything', async () => {
    const { env } = setup();
    await tg(env, { text: 'remember me' });
    await tgCmd(env, '/deletemydata');
    const kb = sent().at(-1).reply_markup.inline_keyboard[0];
    expect(kb.map((b: any) => b.callback_data)).toEqual(['delete:yes', 'delete:no']);
    await tgCallback(env, 'delete:no');
    expect(lastText()).toMatch(/cancelled/);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM conversations').first<any>()).n).toBe(2);
    await tgCallback(env, 'delete:yes');
    expect(lastText()).toMatch(/expired/); // cancel cleared the pending confirmation
    await tgCmd(env, '/deletemydata');
    await tgCallback(env, 'delete:yes');
    expect(lastText()).toBe('All of your data has been deleted. Goodbye!');
    for (const t of ['users', 'identities', 'conversations', 'usage']) expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<any>()).n).toBe(0);
    expect([...env.KV.store.keys()].filter((k) => k.startsWith('session:') || k.startsWith('ratelimit:'))).toEqual([]);
  });

  it('/exportmydata returns a signed, expiring download link', async () => {
    const { env } = setup();
    await tg(env, { text: 'my data' });
    await tgCmd(env, '/exportmydata');
    const url = lastText().match(/https:\/\/envoy\.test\/gdpr\/export\?token=\S+/)![0];
    const r = await call(env, url.replace('https://envoy.test', ''));
    const data = (await r.json()) as any;
    expect(data.conversations.map((c: any) => c.content)).toEqual(['my data', 'echo: my data']);
    expect(data.identities[0]).toMatchObject({ platform: 'telegram', platform_id: '7' });
    expect((await call(env, '/gdpr/export?token=bad')).status).toBe(403);
  });

  it('encrypts message content at rest when ENCRYPT_MESSAGES=true', async () => {
    const { env, ai } = setup({ ENCRYPT_MESSAGES: 'true' });
    await tg(env, { text: 'secret plans' });
    await tg(env, { text: 'again' });
    const raw = (await env.DB.prepare('SELECT content FROM conversations').all<any>()).results;
    expect(raw.every((r: any) => r.content.startsWith('enc:v1:'))).toBe(true);
    expect(ai.calls.at(-1).messages[1].content).toBe('secret plans'); // decrypted for context
  });
});

describe('cross-platform identity linking', () => {
  it('links a Slack account to an existing Telegram user and merges data', async () => {
    const { env } = setup();
    await tg(env, { text: 'from telegram' });
    await tgCmd(env, '/link');
    const code = lastText().match(/link code is ([A-Z0-9]+)/)![1];

    const slack = async (text: string) => {
      const body = JSON.stringify({ type: 'event_callback', event_id: `Ev${updateId++}`, event: { type: 'message', channel_type: 'im', user: 'US1', channel: 'D1', ts: '1.1', text } });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = 'v0=' + createHmac('sha256', SLACK_SECRET).update(`v0:${ts}:${body}`).digest('hex');
      return call(env, '/webhooks/slack', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-slack-signature': sig, 'x-slack-request-timestamp': ts } });
    };
    await slack('hello from slack');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<any>()).n).toBe(2);
    await slack(`!link ${code}`);
    const posts = net.calls.filter((c) => c.url.endsWith('chat.postMessage'));
    expect(posts.at(-1)!.body.text).toMatch(/Accounts linked/);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<any>()).n).toBe(1);
    const ids = (await env.DB.prepare('SELECT platform FROM identities ORDER BY platform').all<any>()).results.map((r: any) => r.platform);
    expect(ids).toEqual(['slack', 'telegram']);
    expect((await env.DB.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM conversations').first<any>()).n).toBe(1);
    await slack(`!link ${code}`);
    expect(net.calls.filter((c) => c.url.endsWith('chat.postMessage')).at(-1)!.body.text).toMatch(/invalid or has expired/);
  });
});

describe('queue + durable object path', () => {
  it('webhook enqueues; the consumer processes; the DO serializes and broadcasts', async () => {
    const queued: any[] = [];
    const { env } = setup({ QUEUE: { sendBatch: async (msgs: any[]) => void queued.push(...msgs) } as any });
    await tg(env, { text: 'queued' });
    expect(sent()).toHaveLength(0); // nothing processed in the webhook
    expect(queued[0].body).toMatchObject({ type: 'event', event: { platform: 'telegram', text: 'queued' } });

    // Durable Object stub backed by a real ConversationSession instance
    const sockets: { send: (s: string) => void }[] = [];
    const broadcast: any[] = [];
    sockets.push({ send: (s) => broadcast.push(JSON.parse(s)) });
    const instances = new Map<string, ConversationSession>();
    (env as any).CONVERSATIONS = {
      idFromName: (n: string) => n,
      get: (id: string) => {
        if (!instances.has(id)) instances.set(id, new ConversationSession({ getWebSockets: () => sockets, acceptWebSocket() {} } as any, env));
        const inst = instances.get(id)!;
        return { fetch: (url: string, init: RequestInit) => inst.fetch(new Request(url, init)) };
      },
    };
    const acked: string[] = [];
    await worker.queue!(
      { messages: queued.map((q, i) => ({ id: String(i), body: q.body, ack: () => acked.push('ack'), retry: () => acked.push('retry') })) } as any,
      env,
      makeCtx().ctx,
    );
    expect(acked).toEqual(['ack']);
    expect(lastText()).toBe('echo: queued');
    expect(broadcast.map((b) => b.message.role)).toEqual(['user', 'assistant']);
    expect(instances.size).toBe(1);
  });

  it('processes events for the same chat strictly in order', async () => {
    const { env } = setup();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (env as any).AI = {
      run: async (_m: string, input: any) => {
        const text = input.messages.at(-1).content;
        order.push(`start:${text}`);
        if (text === 'slow') await gate;
        order.push(`end:${text}`);
        return { response: text };
      },
    };
    const doInst = new ConversationSession({ getWebSockets: () => [], acceptWebSocket() {} } as any, env);
    const ev = (id: string, text: string) => ({ id, platform: 'telegram', kind: 'message', text, user: { id: '1' }, chat: { id: '1', type: 'dm' }, reply: { chatId: 1 }, receivedAt: Date.now() });
    const p1 = doInst.fetch(new Request('https://c/process', { method: 'POST', body: JSON.stringify(ev('a', 'slow')) }));
    const p2 = doInst.fetch(new Request('https://c/process', { method: 'POST', body: JSON.stringify(ev('b', 'fast')) }));
    await new Promise((r) => setTimeout(r, 20));
    release();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['start:slow', 'end:slow', 'start:fast', 'end:fast']);
  });
});

describe('admin API', () => {
  const auth = { authorization: 'Bearer admin-secret', 'content-type': 'application/json' };

  it('requires the admin token', async () => {
    expect((await call(makeEnv(), '/api/admin/stats')).status).toBe(401);
    expect((await call(makeEnv(), '/api/admin/stats', { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await call(makeEnv({ ADMIN_TOKEN: '' }), '/api/admin/stats', { headers: auth })).status).toBe(503);
  });

  it('manages users, quotas, stats and conversations', async () => {
    const { env } = setup();
    await tg(env, { text: 'hi' });
    const { users } = (await (await call(env, '/api/admin/users', { headers: auth })).json()) as any;
    expect(users).toHaveLength(1);
    expect(users[0].platforms).toBe('telegram');
    const id = users[0].id;
    const patched = await call(env, `/api/admin/users/${id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ role: 'guest', daily_request_quota: 3, language: 'zh-TW' }) });
    expect(((await patched.json()) as any).user).toMatchObject({ role: 'guest', daily_request_quota: 3, language: 'zh-TW' });
    expect((await call(env, `/api/admin/users/${id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ role: 'root' }) })).status).toBe(400);
    expect((await call(env, `/api/admin/users/${id}`, { method: 'PATCH', headers: auth, body: JSON.stringify({ daily_token_quota: -1 }) })).status).toBe(400);
    const stats = (await (await call(env, '/api/admin/stats', { headers: auth })).json()) as any;
    expect(stats).toMatchObject({ users: 1, messages: 2, requestsToday: 1 });
    expect(stats.days).toHaveLength(14);
    expect(stats.days.at(-1)).toMatchObject({ requests: 1 });
    expect(stats.days.slice(0, 13).every((d: any) => d.requests === 0)).toBe(true);
    const chats = (await (await call(env, '/api/admin/conversations', { headers: auth })).json()) as any;
    expect(chats.chats[0]).toMatchObject({ chat_key: 'telegram:7', messages: 2 });
    const msgs = (await (await call(env, `/api/admin/conversations/messages?chat_key=telegram:7&user_id=${id}`, { headers: auth })).json()) as any;
    expect(msgs.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect((await call(env, `/api/admin/users/${id}/export`, { headers: auth })).status).toBe(200);
    expect((await call(env, `/api/admin/users/${id}`, { method: 'DELETE', headers: auth })).status).toBe(200);
    expect((await call(env, `/api/admin/users/${id}`, { headers: auth })).status).toBe(404);
  });

  it('stores AI config with the API key encrypted and never returns it', async () => {
    const { env } = setup();
    const put = await call(env, '/api/admin/config', { method: 'PUT', headers: auth, body: JSON.stringify({ ai: { provider: 'groq', model: 'llama-3.3-70b-versatile', apiKey: 'gsk_live_secret', historyWindow: 8, enabledTools: ['calculator', 'bogus'] } }) });
    expect(put.status).toBe(200);
    const raw = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai'").first<any>()).value;
    expect(raw).not.toContain('gsk_live_secret');
    expect(JSON.parse(raw).apiKey).toMatch(/^enc:v1:/);
    const cfg = (await (await call(env, '/api/admin/config', { headers: auth })).json()) as any;
    expect(cfg.ai).toMatchObject({ provider: 'groq', model: 'llama-3.3-70b-versatile', apiKeySet: true, historyWindow: 8, enabledTools: ['calculator'] });
    expect(JSON.stringify(cfg)).not.toContain('gsk_live_secret');
    expect((await call(env, '/api/admin/config', { method: 'PUT', headers: auth, body: JSON.stringify({ ai: { provider: 'evil' } }) })).status).toBe(400);

    // The bot now talks to Groq with the decrypted key.
    net = mockFetch((url) => (url.startsWith('https://api.groq.com/') ? Response.json({ choices: [{ message: { content: 'from groq' } }] }) : undefined));
    vi.stubGlobal('fetch', net.fetch);
    await tg(env, { text: 'hi' });
    const groq = net.calls.find((c) => c.url === 'https://api.groq.com/openai/v1/chat/completions')!;
    expect(groq.headers.authorization).toBe('Bearer gsk_live_secret');
    expect(groq.body.model).toBe('llama-3.3-70b-versatile');
    expect(lastText()).toBe('from groq');
  });

  it('rejects invalid translation packs and reports storage/platform status', async () => {
    const { env } = setup();
    expect((await call(env, '/api/admin/languages/fr', { method: 'PUT', headers: auth, body: JSON.stringify({ $meta: { code: 'de', nativeName: 'x' }, messages: {} }) })).status).toBe(400);
    expect((await call(env, '/api/admin/languages/fr', { method: 'PUT', headers: auth, body: '{not json' })).status).toBe(400);
    const lang = (await (await call(env, '/api/admin/languages/zh-TW', { headers: auth })).json()) as any;
    expect(lang.missing).toEqual([]);
    expect(lang.meta.nativeName).toBe('正體中文');
    const storage = (await (await call(env, '/api/admin/storage', { headers: auth })).json()) as any;
    expect(storage).toMatchObject({ active: 'none', persistent: false });
    const p = (await (await call(env, '/api/admin/platforms', { headers: auth })).json()) as any;
    expect(p.platforms).toEqual([
      { name: 'telegram', configured: true, webhookUrl: 'https://envoy.test/webhooks/telegram' },
      { name: 'discord', configured: false, webhookUrl: 'https://envoy.test/webhooks/discord' },
      { name: 'slack', configured: true, webhookUrl: 'https://envoy.test/webhooks/slack' },
    ]);
  });

  it('registers the Telegram webhook and per-language command menus', async () => {
    const { env } = setup();
    expect((await call(env, '/api/admin/platforms/telegram/setup', { method: 'POST', headers: auth })).status).toBe(200);
    const calls = net.calls.filter((c) => c.url.includes('api.telegram.org'));
    expect(calls[0].body).toMatchObject({ url: 'https://envoy.test/webhooks/telegram', secret_token: TG_SECRET });
    const menus = calls.filter((c) => c.url.endsWith('setMyCommands'));
    expect(menus.map((m) => m.body.language_code)).toEqual([undefined, 'en', 'zh']);
    expect(menus[2].body.commands.find((c: any) => c.command === 'lang').description).toBe('選擇語言');
  });
});
