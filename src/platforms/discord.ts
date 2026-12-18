import type { Env } from '../env';
import { verifyEd25519 } from '../util/crypto';
import { cleanText } from '../util/sanitize';
import { json } from '../util/http';
import { chunkText, decodeAction, encodeAction, type MediaRef, type NormalizedEvent, type OutgoingMessage, type PlatformAdapter, type WebhookResult } from './types';

export const DISCORD_API = 'https://discord.com/api/v10';

/** Interaction / response type constants from the Discord API. */
export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3 } as const;
export const ResponseType = { PONG: 1, DEFERRED_CHANNEL_MESSAGE: 5, DEFERRED_UPDATE_MESSAGE: 6 } as const;
const EPHEMERAL = 1 << 6;

/** Commands whose replies should only be visible to the invoking user. */
const PRIVATE_COMMANDS = new Set(['link', 'usage', 'exportmydata', 'deletemydata', 'lang']);

interface DiscordUser { id: string; username: string; global_name?: string | null }
interface Interaction {
  id: string;
  type: number;
  application_id: string;
  token: string;
  guild_id?: string;
  channel_id?: string;
  locale?: string;
  guild_locale?: string;
  member?: { user: DiscordUser };
  user?: DiscordUser;
  data?: {
    name?: string;
    custom_id?: string;
    options?: { name: string; type: number; value?: string | number | boolean }[];
    resolved?: { attachments?: Record<string, { id: string; filename: string; url: string; content_type?: string; size: number }> };
  };
}

export const discordAdapter: PlatformAdapter = {
  name: 'discord',
  redelivers: false,

  isConfigured: (env) => !!(env.DISCORD_PUBLIC_KEY && env.DISCORD_APPLICATION_ID),

  async verify(req, raw, env) {
    const sig = req.headers.get('x-signature-ed25519');
    const ts = req.headers.get('x-signature-timestamp');
    if (!sig || !ts || !env.DISCORD_PUBLIC_KEY) return false;
    return verifyEd25519(env.DISCORD_PUBLIC_KEY, sig, ts + raw);
  },

  parse(raw): WebhookResult {
    const i = JSON.parse(raw) as Interaction;
    if (i.type === InteractionType.PING) return { response: json({ type: ResponseType.PONG }), events: [] };

    const user = i.member?.user ?? i.user;
    if (!user) return { response: json({ error: 'no user' }, 400), events: [] };
    const base = {
      id: `dc:${i.id}`,
      platform: 'discord',
      user: { id: user.id, name: user.global_name || user.username, locale: i.locale ?? i.guild_locale },
      chat: { id: i.channel_id ?? user.id, type: i.guild_id ? 'group' : 'dm' } as const,
      receivedAt: Date.now(),
    };

    if (i.type === InteractionType.MESSAGE_COMPONENT && i.data?.custom_id) {
      const ev: NormalizedEvent = {
        ...base,
        kind: 'action',
        action: decodeAction(i.data.custom_id),
        reply: { applicationId: i.application_id, token: i.token, mode: 'followup', ephemeral: true },
      };
      // Acknowledge now; the queue consumer sends the result as a follow-up message.
      return { response: json({ type: ResponseType.DEFERRED_UPDATE_MESSAGE }), events: [ev] };
    }

    if (i.type === InteractionType.APPLICATION_COMMAND && i.data?.name) {
      const name = i.data.name.toLowerCase();
      const opts = Object.fromEntries((i.data.options ?? []).map((o) => [o.name, o.value]));
      const ephemeral = PRIVATE_COMMANDS.has(name);
      const reply = { applicationId: i.application_id, token: i.token, mode: 'original', ephemeral };
      let ev: NormalizedEvent;
      if (name === 'chat') {
        const media: MediaRef[] = [];
        const attId = opts.file as string | undefined;
        const att = attId ? i.data.resolved?.attachments?.[attId] : undefined;
        if (att) media.push({ kind: att.content_type?.startsWith('image/') ? 'image' : 'file', url: att.url, name: att.filename, mime: att.content_type, size: att.size });
        ev = { ...base, kind: 'message', text: cleanText(String(opts.message ?? '')), media: media.length ? media : undefined, reply };
      } else {
        const args = String(opts.code ?? opts.text ?? '').trim();
        ev = { ...base, kind: 'command', command: { name, args }, reply };
      }
      return {
        response: json({ type: ResponseType.DEFERRED_CHANNEL_MESSAGE, data: ephemeral ? { flags: EPHEMERAL } : {} }),
        events: [ev],
      };
    }
    return { response: json({ error: 'unsupported interaction' }, 400), events: [] };
  },

  async send(env, event, msg: OutgoingMessage, fetchImpl = fetch) {
    const reply = event.reply as { applicationId: string; token: string; mode: 'original' | 'followup'; ephemeral?: boolean };
    const chunks = chunkText(msg.text || ' ', 4000);
    for (let n = 0; n < chunks.length; n++) {
      const last = n === chunks.length - 1;
      const body = {
        embeds: [{ ...(msg.title && n === 0 ? { title: msg.title.slice(0, 256) } : {}), description: chunks[n], color: 0x5865f2 }],
        components:
          last && msg.buttons?.length
            ? msg.buttons.slice(0, 5).map((row) => ({
                type: 1,
                components: row.slice(0, 5).map((b) => ({
                  type: 2,
                  style: b.style === 'danger' ? 4 : b.style === 'primary' ? 1 : 2,
                  label: b.label.slice(0, 80),
                  custom_id: encodeAction(b.id, b.value).slice(0, 100),
                })),
              }))
            : [],
        allowed_mentions: { parse: [] },
        ...(reply.ephemeral || msg.ephemeral ? { flags: EPHEMERAL } : {}),
      };
      const base = `${DISCORD_API}/webhooks/${reply.applicationId}/${reply.token}`;
      const url = reply.mode === 'original' ? `${base}/messages/@original` : base;
      const r = await fetchImpl(url, {
        method: reply.mode === 'original' ? 'PATCH' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error(`Discord reply failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
      reply.mode = 'followup';
    }
  },

  async fetchMedia(_env, media, fetchImpl = fetch) {
    if (!media.url?.startsWith('https://cdn.discordapp.com/') && !media.url?.startsWith('https://media.discordapp.net/'))
      throw new Error('unexpected attachment host');
    const r = await fetchImpl(media.url);
    if (!r.ok) throw new Error(`Discord attachment download failed: ${r.status}`);
    return { data: await r.arrayBuffer(), contentType: media.mime ?? r.headers.get('content-type') ?? 'application/octet-stream' };
  },
};
