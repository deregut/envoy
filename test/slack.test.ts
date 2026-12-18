import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { slackAdapter, slackSignature } from '../src/platforms/slack';
import { makeEnv, mockFetch } from './helpers/env';

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
const env = makeEnv({ SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: 'xoxb-test' });
const nowSec = () => Math.floor(Date.now() / 1000);
const reference = (ts: string, body: string) => 'v0=' + createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex');

function req(body: string, opts: { ts?: number; sig?: string; ctype?: string; headers?: Record<string, string> } = {}) {
  const ts = String(opts.ts ?? nowSec());
  return new Request('https://bot.example/webhooks/slack', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': opts.sig ?? reference(ts, body), 'content-type': opts.ctype ?? 'application/json', ...opts.headers },
    body,
  });
}

describe('slack signing (v0 HMAC-SHA256)', () => {
  it('matches the example from the Slack documentation', async () => {
    const body =
      'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
    expect(await slackSignature(SECRET, '1531420618', body)).toBe('v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503');
    // and verify() accepts it when "now" is the documented timestamp
    const r = req(body, { ts: 1531420618, sig: 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503' });
    expect(await slackAdapter.verify(r, body, env, 1531420618 * 1000)).toBe(true);
  });

  it('accepts a fresh valid signature and rejects tampering', async () => {
    const body = '{"type":"event_callback"}';
    expect(await slackAdapter.verify(req(body), body, env)).toBe(true);
    expect(await slackAdapter.verify(req(body), body + 'x', env)).toBe(false);
    expect(await slackAdapter.verify(req(body, { sig: 'v0=deadbeef' }), body, env)).toBe(false);
    expect(await slackAdapter.verify(req(body), body, makeEnv({ SLACK_SIGNING_SECRET: 'other' }))).toBe(false);
  });

  it('rejects replayed (stale or future) timestamps', async () => {
    const body = '{}';
    expect(await slackAdapter.verify(req(body, { ts: nowSec() - 301 }), body, env)).toBe(false);
    expect(await slackAdapter.verify(req(body, { ts: nowSec() + 301 }), body, env)).toBe(false);
    expect(await slackAdapter.verify(req(body, { ts: nowSec() - 299 }), body, env)).toBe(true);
  });
});

describe('slack parsing', () => {
  const parse = (body: string, r = req(body)) => slackAdapter.parse(body, r, env) as any;

  it('answers url_verification challenges', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc' });
    expect(await parse(body).response.json()).toEqual({ challenge: 'abc' });
  });

  it('normalizes app mentions (strips the mention, replies in thread)', () => {
    const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev1', event: { type: 'app_mention', user: 'U1', text: '<@UBOT> what is 2+2?', channel: 'C1', ts: '1.1' } });
    const [ev] = parse(body).events;
    expect(ev).toMatchObject({ id: 'sl:Ev1', kind: 'message', text: 'what is 2+2?', chat: { id: 'C1', type: 'group' }, reply: { channel: 'C1', threadTs: '1.1' } });
  });

  it('handles DMs, plain-text commands and file shares; ignores bots and retries', () => {
    const dm = (event: object, headers?: Record<string, string>) => {
      const body = JSON.stringify({ type: 'event_callback', event_id: 'Ev2', event: { type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '2.2', ...event } });
      return parse(body, req(body, { headers })).events;
    };
    expect(dm({ text: 'hi' })[0]).toMatchObject({ kind: 'message', chat: { type: 'dm' } });
    expect(dm({ text: '!lang zh-TW' })[0]).toMatchObject({ kind: 'command', command: { name: 'lang', args: 'zh-TW' } });
    expect(dm({ subtype: 'file_share', text: '', files: [{ id: 'F1', name: 'a.png', mimetype: 'image/png', url_private_download: 'https://files.slack.com/a.png' }] })[0].media[0]).toMatchObject({ kind: 'image', name: 'a.png' });
    expect(dm({ text: 'x', bot_id: 'B1' })).toHaveLength(0);
    expect(dm({ text: 'x', subtype: 'message_changed' })).toHaveLength(0);
    expect(dm({ text: 'x' }, { 'x-slack-retry-num': '1' })).toHaveLength(0);
  });

  it('parses slash commands as chat or sub-commands', () => {
    const form = (text: string) => new URLSearchParams({ command: '/ask', text, user_id: 'U1', user_name: 'ada', channel_id: 'C9', response_url: 'https://hooks.slack.com/x', trigger_id: 't1' }).toString();
    const p = (text: string) => parse(form(text), req(form(text), { ctype: 'application/x-www-form-urlencoded' })).events[0];
    expect(p('tell me a joke')).toMatchObject({ kind: 'message', text: 'tell me a joke', reply: { responseUrl: 'https://hooks.slack.com/x', ephemeral: false } });
    expect(p('usage')).toMatchObject({ kind: 'command', command: { name: 'usage' }, reply: { ephemeral: true } });
    expect(p('')).toMatchObject({ kind: 'command', command: { name: 'help' } });
  });

  it('parses interactive block_actions', () => {
    const payload = JSON.stringify({ type: 'block_actions', user: { id: 'U1' }, channel: { id: 'D1' }, response_url: 'https://hooks.slack.com/r', trigger_id: 't2', actions: [{ action_id: 'delete:yes', value: 'yes' }] });
    const body = new URLSearchParams({ payload }).toString();
    const [ev] = parse(body, req(body, { ctype: 'application/x-www-form-urlencoded' })).events;
    expect(ev).toMatchObject({ kind: 'action', action: { id: 'delete', value: 'yes' }, chat: { type: 'dm' }, reply: { responseUrl: 'https://hooks.slack.com/r' } });
  });
});

describe('slack sending', () => {
  it('posts Block Kit with escaped mrkdwn and buttons', async () => {
    const f = mockFetch();
    await slackAdapter.send(env, { reply: { channel: 'C1', threadTs: '1.1' } } as any, { text: '<b>&', buttons: [[{ id: 'delete', value: 'yes', label: 'Yes', style: 'danger' }]] }, f.fetch);
    const c = f.calls[0];
    expect(c.url).toBe('https://slack.com/api/chat.postMessage');
    expect(c.headers.authorization).toBe('Bearer xoxb-test');
    expect(c.body.thread_ts).toBe('1.1');
    expect(c.body.blocks[0].text.text).toBe('&lt;b&gt;&amp;');
    expect(c.body.blocks[1].elements[0]).toMatchObject({ type: 'button', action_id: 'delete:yes', value: 'yes', style: 'danger' });
  });

  it('uses response_url for slash commands and interactions', async () => {
    const f = mockFetch();
    await slackAdapter.send(env, { reply: { responseUrl: 'https://hooks.slack.com/r', ephemeral: true } } as any, { text: 'ok' }, f.fetch);
    expect(f.calls[0]).toMatchObject({ url: 'https://hooks.slack.com/r', body: { response_type: 'ephemeral', replace_original: false } });
  });

  it('looks up the user locale', async () => {
    const f = mockFetch(() => Response.json({ ok: true, user: { locale: 'zh-TW' } }));
    expect(await slackAdapter.fetchUserLocale!(env, { user: { id: 'U1' } } as any, f.fetch)).toBe('zh-TW');
    expect(f.calls[0].url).toContain('users.info?include_locale=true&user=U1');
  });
});
