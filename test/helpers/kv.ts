/** In-memory KVNamespace shim. */
export class MemoryKV {
  store = new Map<string, { value: string; expires?: number }>();
  async get(key: string, type?: 'text' | 'json' | { type: 'text' | 'json' }) {
    const e = this.store.get(key);
    if (!e) return null;
    if (e.expires && e.expires < Date.now()) {
      this.store.delete(key);
      return null;
    }
    const t = typeof type === 'object' ? type.type : type;
    return t === 'json' ? JSON.parse(e.value) : e.value;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }) {
    if (opts?.expirationTtl !== undefined && opts.expirationTtl < 60) throw new Error('KV expirationTtl must be >= 60');
    this.store.set(key, { value, expires: opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : undefined });
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts: { prefix?: string } = {}) {
    const keys = [...this.store.keys()].filter((k) => !opts.prefix || k.startsWith(opts.prefix)).sort().map((name) => ({ name }));
    return { keys, list_complete: true, cacheStatus: null };
  }
}
