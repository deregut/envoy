import type { Env } from '../env';
import { hmacSha256, timingSafeEqual, toHex } from '../util/crypto';
import { cleanText, escapeSlack } from '../util/sanitize';
import { json, text } from '../util/http';
import { chunkText, decodeAction, encodeAction, type MediaRef, type NormalizedEvent, type OutgoingMessage, type PlatformAdapter, type WebhookResult } from './types';
import { COMMAND_NAMES } from '../core/commands-list';

const SLACK_API = 'https://slack.com/api';
export const SLACK_MAX_SKEW_SECONDS = 60 * 5;

export async function slackSignature(secret: string, timestamp: string, body: string): Promise<string> {
  return 'v0=' + toHex(await hmacSha256(secret, `v0:${timestamp}:${body}`));
}

interface SlackFile { id: string; name?: string; mimetype?: string; size?: number; url_private_download?: string }

export const slackAdapter: PlatformAdapter = {
  name: 'slack',
  redelivers: true,

  isConfigured: (env) => !!(env.SLACK_SIGNING_SECRET && env.SLACK_BOT_TOKEN),

  async verify(req, raw, env, now = Date.now()) {
    const ts = req.headers.get('x-slack-request-timestamp');
    const sig = req.headers.get('x-slack-signature');
    if (!ts || !sig || !env.SLACK_SIGNING_SECRET || !/^\d+$/.test(ts)) return false;
    // Replay protection.
    if (Math.abs(Math.floor(now / 1000) - parseInt(ts, 10)) > SLACK_MAX_SKEW_SECONDS) return false;
    return timingSafeEqual(sig, await slackSignature(env.SLACK_SIGNING_SECRET, ts, raw));
  },

  parse(raw, req, env): WebhookResult {
    const ack = text('', 200);
    const now = Date.now();
    const ctype = req.headers.get('content-type') ?? '';

    if (ctype.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(raw);
      // Interactive components (block_actions).
      const payload = form.get('payload');
      if (payload) {
        const p = JSON.parse(payload) as {
          type: string;
          user: { id: string; name?: string };
          channel?: { id: string };
          response_url?: string;
          actions?: { action_id: string; value?: string }[];
          trigger_id?: string;
        };
        const a = p.actions?.[0];
        if (p.type !== 'block_actions' || !a) return { response: ack, events: [] };
        const decoded = decodeAction(a.action_id); // action_id is "<id>:<value>"
        return {
          response: ack,
          events: [
            {
              id: `sl:act:${p.trigger_id ?? now}`,
              platform: 'slack',
              kind: 'action',
              user: { id: p.user.id, name: p.user.name },
              chat: { id: p.channel?.id ?? p.user.id, type: p.channel?.id?.startsWith('D') ? 'dm' : 'group' },
              action: decoded,
              reply: { channel: p.channel?.id, responseUrl: p.response_url, ephemeral: true },
              receivedAt: now,
            },
          ],
        };
      }
      // Slash command: `/ask <message>` or `/ask <command> [args]`.
      if (form.get('command')) {
        const body = cleanText(form.get('text') ?? '').trim();
        const [first, ...rest] = body.split(/\s+/);
        const isCmd = !!first && COMMAND_NAMES.includes(first.toLowerCase().replace(/^\//, ''));
        const channel = form.get('channel_id') ?? '';
        const base = {
          id: `sl:cmd:${form.get('trigger_id') ?? now}`,
          platform: 'slack',
          user: { id: form.get('user_id') ?? '', name: form.get('user_name') ?? undefined },
          chat: { id: channel, type: channel.startsWith('D') ? 'dm' : 'group' } as const,
          reply: { channel, responseUrl: form.get('response_url'), ephemeral: isCmd || !body },
          receivedAt: now,
        };
        const ev: NormalizedEvent = isCmd
          ? { ...base, kind: 'command', command: { name: first.toLowerCase().replace(/^\//, ''), args: rest.join(' ') } }
          : body
            ? { ...base, kind: 'message', text: body }
            : { ...base, kind: 'command', command: { name: 'help', args: '' } };
        return { response: ack, events: [ev] };
      }
      return { response: ack, events: [] };
    }

    const body = JSON.parse(raw) as {
      type: string;
      challenge?: string;
      event_id?: string;
      event?: {
        type: string;
        subtype?: string;
        user?: string;
        bot_id?: string;
        text?: string;
        channel?: string;
        channel_type?: string;
        ts?: string;
        thread_ts?: string;
        files?: SlackFile[];
      };
    };
    if (body.type === 'url_verification') return { response: json({ challenge: body.challenge }), events: [] };
    // Slack retries if we were slow; the first delivery was already enqueued.
    if (req.headers.get('x-slack-retry-num')) return { response: ack, events: [] };
    const e = body.event;
    if (body.type !== 'event_callback' || !e || e.bot_id || !e.user) return { response: ack, events: [] };
    if (e.subtype && e.subtype !== 'file_share') return { response: ack, events: [] };
    const isDm = e.type === 'message' && e.channel_type === 'im';
    if (e.type !== 'app_mention' && !isDm) return { response: ack, events: [] };

    const msgText = cleanText((e.text ?? '').replace(/<@[A-Z0-9]+>/g, '').trim());
    const media: MediaRef[] = (e.files ?? [])
      .filter((f) => f.url_private_download)
      .map((f) => ({ kind: f.mimetype?.startsWith('image/') ? 'image' : 'file', url: f.url_private_download, name: f.name ?? f.id, mime: f.mimetype, size: f.size }));
    const base = {
      id: `sl:${body.event_id ?? e.ts}`,
      platform: 'slack',
      user: { id: e.user },
      chat: { id: e.channel ?? e.user, type: isDm ? 'dm' : 'group' } as const,
      reply: { channel: e.channel, threadTs: isDm ? undefined : (e.thread_ts ?? e.ts) },
      receivedAt: now,
    };
    // Allow "help", "lang zh-TW", … as plain-text commands in DMs and mentions.
    const [first, ...rest] = msgText.split(/\s+/);
    const cmdName = first?.replace(/^[!/]/, '').toLowerCase();
    if (cmdName && /^[!/]/.test(first) && COMMAND_NAMES.includes(cmdName)) {
      return { response: ack, events: [{ ...base, kind: 'command', command: { name: cmdName, args: rest.join(' ') } }] };
    }
    if (!msgText && !media.length) return { response: ack, events: [] };
    return { response: ack, events: [{ ...base, kind: 'message', text: msgText, media: media.length ? media : undefined }] };
  },

  async send(env, event, msg: OutgoingMessage, fetchImpl = fetch) {
    const reply = event.reply as { channel?: string; threadTs?: string; responseUrl?: string | null; ephemeral?: boolean };
    const blocks: unknown[] = [];
    if (msg.title) blocks.push({ type: 'header', text: { type: 'plain_text', text: msg.title.slice(0, 150) } });
    for (const part of chunkText(msg.text || ' ', 2900)) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: escapeSlack(part) } });
    for (const row of msg.buttons ?? []) {
      blocks.push({
        type: 'actions',
        elements: row.slice(0, 25).map((b) => ({
          type: 'button',
          text: { type: 'plain_text', text: b.label.slice(0, 75) },
          action_id: encodeAction(b.id, b.value).slice(0, 255),
          value: b.value.slice(0, 2000),
          ...(b.style === 'primary' || b.style === 'danger' ? { style: b.style } : {}),
        })),
      });
    }
    const fallback = msg.title ? `${msg.title}\n${msg.text}` : msg.text;
    if (reply.responseUrl) {
      const r = await fetchImpl(reply.responseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ response_type: reply.ephemeral || msg.ephemeral ? 'ephemeral' : 'in_channel', replace_original: false, text: fallback.slice(0, 3000), blocks: blocks.slice(0, 50) }),
      });
      if (!r.ok) throw new Error(`Slack response_url failed: ${r.status}`);
      return;
    }
    const r = await fetchImpl(`${SLACK_API}/chat.postMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
      body: JSON.stringify({ channel: reply.channel, thread_ts: reply.threadTs, text: fallback.slice(0, 3000), blocks: blocks.slice(0, 50), unfurl_links: false }),
    });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!d.ok) throw new Error(`Slack chat.postMessage failed: ${d.error ?? r.status}`);
  },

  async fetchUserLocale(env, event, fetchImpl = fetch) {
    if (!env.SLACK_BOT_TOKEN) return null;
    const r = await fetchImpl(`${SLACK_API}/users.info?include_locale=true&user=${encodeURIComponent(event.user.id)}`, {
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; user?: { locale?: string; real_name?: string } };
    return d.ok ? (d.user?.locale ?? null) : null;
  },

  async fetchMedia(env, media, fetchImpl = fetch) {
    if (!media.url?.startsWith('https://files.slack.com/')) throw new Error('unexpected file host');
    const r = await fetchImpl(media.url, { headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } });
    if (!r.ok) throw new Error(`Slack file download failed: ${r.status}`);
    return { data: await r.arrayBuffer(), contentType: media.mime ?? r.headers.get('content-type') ?? 'application/octet-stream' };
  },
};
