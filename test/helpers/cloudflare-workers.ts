/** Stand-in for the `cloudflare:workers` module when running under Node. */
export class DurableObject<E = unknown> {
  constructor(public ctx: any, public env: E) {}
}
