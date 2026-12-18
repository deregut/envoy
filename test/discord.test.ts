import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { discordAdapter } from '../src/platforms/discord';
import { makeEnv, mockFetch } from './helpers/env';

// Real Ed25519 key pair generated per run.
let publicKeyHex = '';
let privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
beforeAll(() => {
  const kp = generateKeyPairSync('ed25519');
  privateKey = kp.privateKey;
  publicKeyHex = (kp.publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32).toString('hex');
});

const signed = (body: string, ts = String(Math.floor(Date.now() / 1000)), key = privateKey) =>
  new Request('https://bot.example/webhooks/discord', {
    method: 'POST',
    headers: { 'x-signature-ed25519': sign(null, Buffer.from(ts + body), key).toString('hex'), 'x-signature-timestamp': ts },
    body,
  });

const env = () => makeEnv({ DISCORD_PUBLIC_KEY: publicKeyHex, DISCORD_APPLICATION_ID: 'app1' });
const user = { id: 'u1', username: 'ada', global_name: 'Ada' };

describe('discord adapter', () => {
  it('verifies Ed25519 signatures with a real key pair', async () => {
    const body = JSON.stringify({ type: 1 });
    expect(await discordAdapter.verify(signed(body), body, env())).toBe(true);
  });

  it('rejects tampered bodies, timestamps, other keys and garbage', async () => {
    const body = JSON.stringify({ type: 1 });
    const r = signed(body);
    expect(await discordAdapter.verify(r, body + ' ', env())).toBe(false);
    const ts = r.headers.get('x-signature-timestamp')!;
    const wrongTs = new Request(r.url, { method: 'POST', headers: { 'x-signature-ed25519': r.headers.get('x-signature-ed25519')!, 'x-signature-timestamp': String(Number(ts) + 1) } });
    expect(await discordAdapter.verify(wrongTs, body, env())).toBe(false);
    const other = generateKeyPairSync('ed25519').privateKey;
    expect(await discordAdapter.verify(signed(body, ts, other), body, env())).toBe(false);
    const garbage = new Request(r.url, { method: 'POST', headers: { 'x-signature-ed25519': 'zz', 'x-signature-timestamp': ts } });
    expect(await discordAdapter.verify(garbage, body, env())).toBe(false);
    expect(await discordAdapter.verify(new Request(r.url, { method: 'POST' }), body, env())).toBe(false);
  });

  it('answers PING with PONG', async () => {
    const { response, events } = discordAdapter.parse(JSON.stringify({ type: 1 }), signed('{}'), env()) as any;
    expect(await response.json()).toEqual({ type: 1 });
    expect(events).toEqual([]);
  });

  it('defers slash commands and normalizes /chat with attachment', async () => {
    const body = {
      id: 'i1', type: 2, application_id: 'app1', token: 'tok', guild_id: 'g', channel_id: 'c1', locale: 'zh-TW', member: { user },
      data: { name: 'chat', options: [{ name: 'message', type: 3, value: 'hi' }, { name: 'file', type: 11, value: 'a1' }], resolved: { attachments: { a1: { id: 'a1', filename: 'x.png', url: 'https://cdn.discordapp.com/x.png', content_type: 'image/png', size: 10 } } } },
    };
    const { response, events } = discordAdapter.parse(JSON.stringify(body), signed('{}'), env()) as any;
    expect(await response.json()).toEqual({ type: 5, data: {} });
    expect(events[0]).toMatchObject({ kind: 'message', text: 'hi', user: { id: 'u1', name: 'Ada', locale: 'zh-TW' }, chat: { id: 'c1', type: 'group' }, reply: { mode: 'original', token: 'tok' } });
    expect(events[0].media[0]).toMatchObject({ kind: 'image', url: 'https://cdn.discordapp.com/x.png' });
  });

  it('makes private commands ephemeral', async () => {
    const body = { id: 'i2', type: 2, application_id: 'app1', token: 't', user, data: { name: 'link', options: [{ name: 'code', type: 3, value: 'ABCD1234' }] } };
    const { response, events } = discordAdapter.parse(JSON.stringify(body), signed('{}'), env()) as any;
    expect(await response.json()).toEqual({ type: 5, data: { flags: 64 } });
    expect(events[0]).toMatchObject({ kind: 'command', command: { name: 'link', args: 'ABCD1234' }, chat: { type: 'dm' } });
  });

  it('acknowledges component buttons with a deferred update', async () => {
    const body = { id: 'i3', type: 3, application_id: 'app1', token: 't', user, channel_id: 'c', data: { custom_id: 'delete:yes' } };
    const { response, events } = discordAdapter.parse(JSON.stringify(body), signed('{}'), env()) as any;
    expect(await response.json()).toEqual({ type: 6 });
    expect(events[0]).toMatchObject({ kind: 'action', action: { id: 'delete', value: 'yes' }, reply: { mode: 'followup' } });
  });

  it('edits the deferred original, then posts follow-ups, with embeds and buttons', async () => {
    const f = mockFetch();
    const ev: any = { platform: 'discord', reply: { applicationId: 'app1', token: 'tok', mode: 'original' } };
    await discordAdapter.send(env(), ev, { title: 'T', text: 'hello', buttons: [[{ id: 'lang', value: 'zh-TW', label: '正體中文', style: 'primary' }]] }, f.fetch);
    await discordAdapter.send(env(), ev, { text: 'second' }, f.fetch);
    expect(f.calls[0]).toMatchObject({ method: 'PATCH', url: 'https://discord.com/api/v10/webhooks/app1/tok/messages/@original' });
    expect(f.calls[0].body.embeds[0]).toMatchObject({ title: 'T', description: 'hello' });
    expect(f.calls[0].body.components[0].components[0]).toEqual({ type: 2, style: 1, label: '正體中文', custom_id: 'lang:zh-TW' });
    expect(f.calls[0].body.allowed_mentions).toEqual({ parse: [] });
    expect(f.calls[1]).toMatchObject({ method: 'POST', url: 'https://discord.com/api/v10/webhooks/app1/tok' });
  });

  it('only downloads attachments from Discord CDN hosts', async () => {
    await expect(discordAdapter.fetchMedia!(env(), { kind: 'file', url: 'https://evil.example/x', name: 'x' }, mockFetch().fetch)).rejects.toThrow(/host/);
  });
});

describe('discord command registration script', () => {
  it('localizes descriptions from whatever locale packs exist', async () => {
    // @ts-expect-error — plain .mjs script
    const { buildCommands, toDiscordLocale } = await import('../scripts/register-discord-commands.mjs');
    const { BUNDLED_LOCALES } = await import('../src/i18n/locales.generated');
    const fr = { $meta: { code: 'fr', name: 'French', nativeName: 'Français' }, messages: { 'cmd.reset': 'Effacer la conversation' } };
    const cmds = buildCommands([...BUNDLED_LOCALES, fr], 'en');
    const reset = cmds.find((c: any) => c.name === 'reset');
    expect(reset.description).toBe('Clear the conversation');
    expect(reset.description_localizations).toEqual({ 'zh-TW': '清除對話', fr: 'Effacer la conversation' });
    expect(cmds.map((c: any) => c.name)).toEqual(['chat', 'help', 'lang', 'reset', 'link', 'usage', 'exportmydata', 'deletemydata']);
    expect(toDiscordLocale('zh-HK')).toBe('zh-TW');
    expect(toDiscordLocale('pt')).toBe('pt-BR');
    expect(toDiscordLocale('xx')).toBeNull();
  });
});
