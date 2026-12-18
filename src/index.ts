import type { Env, QueueMessage } from './env';
import { handleWebhook } from './core/ingest';
import { routeEvent } from './core/route';
import { exportUserData } from './core/gdpr';
import { handleAdmin } from './api/admin';
import { checkAdmin, signingSecret } from './api/auth';
import { getMessages, listLanguages } from './api/i18n';
import { loadCatalog, negotiate, translator } from './i18n/catalog';
import { verifyToken } from './util/crypto';
import { json, SECURITY_HEADERS } from './util/http';
import { escapeHtml } from './util/sanitize';

export { ConversationSession } from './do/conversation';

const VERSION = '0.1.0';

function withHeaders(res: Response): Response {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

async function route(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === '/health') return json({ status: 'ok', version: VERSION });

  const hook = /^\/webhooks\/([a-z0-9_-]+)\/?$/.exec(path);
  if (hook) return handleWebhook(req, env, ctx, hook[1]);

  if (path === '/api/i18n/languages' && req.method === 'GET') return listLanguages(req, env);
  const msgs = /^\/api\/i18n\/([A-Za-z0-9-]+)$/.exec(path);
  if (msgs && req.method === 'GET') return getMessages(env, msgs[1]);

  if (path === '/api/live' && req.headers.get('upgrade') === 'websocket') {
    const data = await verifyToken<{ ck: string; p: string }>(signingSecret(env), url.searchParams.get('ticket') ?? '');
    if (!data || data.p !== 'live' || !env.CONVERSATIONS) return json({ error: 'unauthorized' }, 401);
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(data.ck));
    return stub.fetch('https://conversation/live', req);
  }

  if (path.startsWith('/api/admin/')) {
    const auth = checkAdmin(req, env);
    if (auth === 'unconfigured') return json({ error: 'ADMIN_TOKEN is not configured' }, 503);
    if (auth !== 'ok') return json({ error: 'unauthorized' }, 401);
    return handleAdmin(req, env, url);
  }

  if (path === '/gdpr/export' && req.method === 'GET') {
    const data = await verifyToken<{ uid: string; p: string }>(signingSecret(env), url.searchParams.get('token') ?? '');
    const payload = data?.p === 'export' ? await exportUserData(env, data.uid) : null;
    if (!payload) {
      const c = await loadCatalog(env);
      const t = translator(c, negotiate(c, { acceptLanguage: req.headers.get('accept-language') }));
      return new Response(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(t('app.name'))}</title><p>${escapeHtml(t('gdpr.export_expired'))}</p>`, {
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return json(payload, 200, { 'content-disposition': `attachment; filename="my-data-${data!.uid}.json"` });
  }

  if (path.startsWith('/api/')) return json({ error: 'not found' }, 404);
  if (env.ASSETS) return env.ASSETS.fetch(req);
  return json({ error: 'not found' }, 404);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return withHeaders(await route(req, env, ctx));
    } catch (e) {
      console.error('unhandled', e);
      return withHeaders(json({ error: 'internal error' }, 500));
    }
  },

  /** Queue consumer: run the AI and reply for each normalized event. */
  async queue(batch: MessageBatch<QueueMessage>, env: Env, _ctx: ExecutionContext): Promise<void> {
    for (const msg of batch.messages) {
      try {
        if (msg.body?.type === 'event') await routeEvent(env, msg.body.event);
        msg.ack();
      } catch (e) {
        console.error('queue message failed', e);
        msg.retry();
      }
    }
  },
} satisfies ExportedHandler<Env, QueueMessage>;
