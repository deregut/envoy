import type { Env } from '../env';
import type { NormalizedEvent } from '../platforms/types';
import { chatKeyOf, processEvent } from './processor';

/** Send the event to its conversation's Durable Object (serialized), or process directly. */
export async function routeEvent(env: Env, event: NormalizedEvent): Promise<void> {
  if (env.CONVERSATIONS) {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(chatKeyOf(event)));
    const r = await stub.fetch('https://conversation/process', { method: 'POST', body: JSON.stringify(event), headers: { 'content-type': 'application/json' } });
    if (!r.ok) throw new Error(`conversation DO failed: ${r.status}`);
    return;
  }
  await processEvent(env, event);
}
