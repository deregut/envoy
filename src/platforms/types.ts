import type { Env } from '../env';

export interface MediaRef {
  kind: 'image' | 'file' | 'audio' | 'video';
  /** Platform file id (Telegram) or a direct URL (Discord/Slack). */
  fileId?: string;
  url?: string;
  name: string;
  mime?: string;
  size?: number;
}

/** A platform-independent inbound event. */
export interface NormalizedEvent {
  id: string;
  platform: string;
  kind: 'message' | 'command' | 'action';
  user: { id: string; name?: string; locale?: string };
  chat: { id: string; type: 'dm' | 'group' };
  text?: string;
  command?: { name: string; args: string };
  action?: { id: string; value: string };
  media?: MediaRef[];
  /** Adapter-specific data needed to reply (chat id, interaction token, response_url…). */
  reply: Record<string, unknown>;
  receivedAt: number;
  /** Public origin of the Worker that received the webhook (for links). */
  origin?: string;
}

export interface Button {
  /** Action id, e.g. "lang" or "delete". */
  id: string;
  value: string;
  label: string;
  style?: 'primary' | 'danger' | 'secondary';
}

export interface OutgoingMessage {
  text: string;
  title?: string;
  /** Rows of buttons. */
  buttons?: Button[][];
  /** Only visible to the requesting user where the platform supports it. */
  ephemeral?: boolean;
}

export interface WebhookResult {
  /** Returned to the platform immediately (fast ack). */
  response: Response;
  events: NormalizedEvent[];
}

export interface FetchedMedia {
  data: ArrayBuffer;
  contentType: string;
}

/** Unified adapter interface implemented by every chat platform. */
export interface PlatformAdapter {
  readonly name: string;
  /** Platform re-delivers webhooks on slow/failed acks, so events must be de-duplicated. */
  readonly redelivers: boolean;
  isConfigured(env: Env): boolean;
  /** Authenticate the webhook request (signature / secret). `rawBody` is the exact body text. */
  verify(req: Request, rawBody: string, env: Env, now?: number): Promise<boolean>;
  /** Parse a verified webhook into normalized events and the immediate HTTP response. */
  parse(rawBody: string, req: Request, env: Env): WebhookResult | Promise<WebhookResult>;
  /** Deliver a reply (text, title, buttons). */
  send(env: Env, event: NormalizedEvent, msg: OutgoingMessage, fetchImpl?: typeof fetch): Promise<void>;
  /** Download an attachment so it can be persisted to storage. */
  fetchMedia?(env: Env, media: MediaRef, fetchImpl?: typeof fetch): Promise<FetchedMedia>;
  /** Look up the user's locale when it is not in the event (Slack). */
  fetchUserLocale?(env: Env, event: NormalizedEvent, fetchImpl?: typeof fetch): Promise<string | null>;
}

export const encodeAction = (id: string, value: string) => `${id}:${value}`;
export function decodeAction(s: string): { id: string; value: string } {
  const i = s.indexOf(':');
  return i < 0 ? { id: s, value: '' } : { id: s.slice(0, i), value: s.slice(i + 1) };
}

/** Split long text into platform-sized chunks, preferring line breaks. */
export function chunkText(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}
