import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import type { NormalizedEvent } from '../platforms/types';
import { defaultDeps, processEvent } from '../core/processor';

/**
 * One instance per chat (platform:chat_id). Serializes event processing so
 * replies stay in order and context is consistent, and fans out stored
 * messages to dashboard viewers over (hibernatable) WebSockets.
 */
export class ConversationSession extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/process' && req.method === 'POST') {
      const event = (await req.json()) as NormalizedEvent;
      const run = this.chain.then(() =>
        processEvent(this.env, event, { ...defaultDeps(), onStored: (m) => this.broadcast({ type: 'message', message: m }) }),
      );
      this.chain = run.catch(() => undefined);
      await run;
      return new Response('ok');
    }
    if (url.pathname === '/live' && req.headers.get('upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response('not found', { status: 404 });
  }

  private broadcast(data: unknown): void {
    const msg = JSON.stringify(data);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        /* closed */
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === 'ping') ws.send('pong');
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, 'closing');
    } catch {
      /* already closed */
    }
  }
}
