import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A small D1Database shim over node:sqlite running the real migrations. */
const norm = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]) {
    return new Stmt(this.db, this.sql, params.map(norm));
  }
  private prep() {
    return this.db.prepare(this.sql);
  }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const row = this.prep().get(...(this.params as any[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T = Record<string, unknown>>() {
    const rows = this.prep().all(...(this.params as any[])) as T[];
    return { results: rows.map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  async run() {
    const r = this.prep().run(...(this.params as any[]));
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async raw() {
    return (this.prep().all(...(this.params as any[])) as Record<string, unknown>[]).map((r) => Object.values(r));
  }
  _exec() {
    const s = this.prep();
    return /^\s*(select|with)/i.test(this.sql) ? { results: s.all(...(this.params as any[])), success: true, meta: {} } : (s.run(...(this.params as any[])), { results: [], success: true, meta: {} });
  }
}

export function createD1(): D1Database & { sqlite: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const dir = fileURLToPath(new URL('../../migrations', import.meta.url));
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(join(dir, f), 'utf8'));
  const api = {
    sqlite: db,
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => s._exec());
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: () => api,
  };
  return api as unknown as D1Database & { sqlite: DatabaseSync };
}
