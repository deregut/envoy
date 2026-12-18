import type { Env } from '../env';
import { appNameOverride, defaultLanguage } from '../config';
import { BUNDLED_LOCALES } from './locales.generated';
import type { LanguageEntry, LocaleMeta, LocalePack, LocaleSource } from './types';
import { negotiateLanguage, type NegotiationInput } from './negotiate';
import { isValidLangCode } from '../util/sanitize';

export const KV_I18N_PREFIX = 'i18n:';

export interface Catalog {
  defaultCode: string;
  languages: Map<string, LanguageEntry>;
  /** Global interpolation values available to every message (e.g. {appName}). */
  globals: Record<string, string>;
}

/** Validate an uploaded/stored pack. Throws with a readable message. */
export function validatePack(input: unknown, expectedCode?: string): LocalePack {
  const p = input as LocalePack;
  if (!p || typeof p !== 'object') throw new Error('pack must be an object');
  if (!p.$meta || typeof p.$meta !== 'object') throw new Error('$meta is required');
  const { code, name, nativeName, dir } = p.$meta;
  if (!isValidLangCode(code)) throw new Error('$meta.code must be a BCP 47 language tag');
  if (expectedCode && code !== expectedCode) throw new Error(`$meta.code must be "${expectedCode}"`);
  if (typeof nativeName !== 'string' || !nativeName.trim()) throw new Error('$meta.nativeName is required');
  if (dir && dir !== 'ltr' && dir !== 'rtl') throw new Error('$meta.dir must be ltr or rtl');
  if (!p.messages || typeof p.messages !== 'object' || Array.isArray(p.messages)) throw new Error('messages must be an object');
  const messages: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.messages)) {
    if (typeof v !== 'string') throw new Error(`message "${k}" must be a string`);
    if (k.length > 200 || v.length > 10_000) throw new Error(`message "${k}" is too long`);
    messages[k] = v;
  }
  return { $meta: { code, name: typeof name === 'string' && name ? name : nativeName, nativeName, dir: dir ?? 'ltr' }, messages };
}

/** Merge packs by code; later layers override earlier ones key by key. */
export function buildCatalog(
  layers: { source: LocaleSource; packs: LocalePack[] }[],
  defaultCode: string,
  globals: Record<string, string> = {},
): Catalog {
  const languages = new Map<string, LanguageEntry>();
  for (const { source, packs } of layers) {
    for (const pack of packs) {
      const code = pack.$meta.code;
      const cur = languages.get(code);
      if (!cur) {
        languages.set(code, { meta: { ...pack.$meta }, messages: { ...pack.messages }, sources: [source] });
      } else {
        cur.meta = { ...cur.meta, ...pack.$meta } as LocaleMeta;
        Object.assign(cur.messages, pack.messages);
        if (!cur.sources.includes(source)) cur.sources.push(source);
      }
    }
  }
  return { defaultCode, languages, globals };
}

export function availableCodes(c: Catalog): string[] {
  return [...c.languages.keys()];
}

function interpolate(s: string, vars: Record<string, unknown>): string {
  return s.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])));
}

/** Translate with key-by-key fallback to the default language, then the key itself. */
export function translate(c: Catalog, lang: string, key: string, vars: Record<string, unknown> = {}): string {
  const lookup = (k: string) => c.languages.get(lang)?.messages[k] ?? c.languages.get(c.defaultCode)?.messages[k];
  const msg = lookup(key) ?? key;
  // {appName} resolves to the APP_NAME override, else the localized "app.name" message.
  const appName = c.globals.appName ?? lookup('app.name') ?? '';
  return interpolate(msg, { appName, ...c.globals, ...vars });
}

export type Translator = ((key: string, vars?: Record<string, unknown>) => string) & { lang: string; meta: LocaleMeta };

export function translator(c: Catalog, lang: string): Translator {
  const code = c.languages.has(lang) ? lang : c.defaultCode;
  const fn = ((key: string, vars?: Record<string, unknown>) => translate(c, code, key, vars)) as Translator;
  fn.lang = code;
  fn.meta = c.languages.get(code)?.meta ?? { code, name: code, nativeName: code };
  return fn;
}

/** Fully merged messages (default-language fallback applied) for a client. */
export function resolvedMessages(c: Catalog, lang: string): Record<string, string> {
  return { ...(c.languages.get(c.defaultCode)?.messages ?? {}), ...(c.languages.get(lang)?.messages ?? {}) };
}

export function completeness(c: Catalog, lang: string): { ratio: number; missing: string[] } {
  const def = Object.keys(c.languages.get(c.defaultCode)?.messages ?? {});
  const mine = c.languages.get(lang)?.messages ?? {};
  const missing = def.filter((k) => !(k in mine));
  return { ratio: def.length ? (def.length - missing.length) / def.length : 1, missing };
}

export function negotiate(c: Catalog, input: NegotiationInput): string {
  return negotiateLanguage(input, availableCodes(c), c.defaultCode);
}

// ---------------------------------------------------------------------------
// Runtime loading: bundled files <- D1 translations <- KV i18n:{code}
// ---------------------------------------------------------------------------
let memo: { at: number; key: string; catalog: Promise<Catalog> } | null = null;
const TTL_MS = 60_000;

export function invalidateCatalog(): void {
  memo = null;
}

async function loadD1Packs(env: Env): Promise<LocalePack[]> {
  try {
    const { results } = await env.DB.prepare('SELECT lang_code, meta, messages FROM translations').all<{
      lang_code: string;
      meta: string;
      messages: string;
    }>();
    const out: LocalePack[] = [];
    for (const r of results ?? []) {
      try {
        out.push(validatePack({ $meta: JSON.parse(r.meta), messages: JSON.parse(r.messages) }, r.lang_code));
      } catch (e) {
        console.warn(`ignoring invalid D1 translation ${r.lang_code}: ${(e as Error).message}`);
      }
    }
    return out;
  } catch (e) {
    console.warn('translations table unavailable', (e as Error).message);
    return [];
  }
}

interface KvEntry {
  code: string;
  meta: LocaleMeta | null; // null when the KV value is a messages-only override
  messages: Record<string, string>;
}

async function loadKvEntries(env: Env): Promise<KvEntry[]> {
  try {
    const list = await env.KV.list({ prefix: KV_I18N_PREFIX });
    const entries = await Promise.all(
      list.keys.map(async (k): Promise<KvEntry | null> => {
        const code = k.name.slice(KV_I18N_PREFIX.length);
        const raw = (await env.KV.get(k.name, 'json')) as Partial<LocalePack> | Record<string, string> | null;
        if (!raw) return null;
        try {
          if ('$meta' in raw && raw.$meta) {
            const pack = validatePack(raw, code);
            return { code, meta: pack.$meta, messages: pack.messages };
          }
          const pack = validatePack({ $meta: { code, nativeName: code }, messages: raw }, code);
          return { code, meta: null, messages: pack.messages };
        } catch (e) {
          console.warn(`ignoring invalid KV translation ${code}: ${(e as Error).message}`);
          return null;
        }
      }),
    );
    return entries.filter((e): e is KvEntry => !!e);
  } catch {
    return [];
  }
}

/** Turn KV entries into packs. A messages-only entry only overrides a language known elsewhere. */
export function kvEntriesToPacks(entries: KvEntry[], basePacks: LocalePack[]): LocalePack[] {
  const out: LocalePack[] = [];
  for (const e of entries) {
    if (e.meta) out.push({ $meta: e.meta, messages: e.messages });
    else {
      const base = [...basePacks].reverse().find((p) => p.$meta.code === e.code);
      if (base) out.push({ $meta: base.$meta, messages: e.messages });
    }
  }
  return out;
}

export async function loadCatalog(env: Env): Promise<Catalog> {
  const override = appNameOverride(env);
  const key = `${defaultLanguage(env)}|${override ?? ''}`;
  if (memo && memo.key === key && Date.now() - memo.at < TTL_MS) return memo.catalog;
  const catalog = (async () => {
    const [d1, kv] = await Promise.all([loadD1Packs(env), loadKvEntries(env)]);
    return buildCatalog(
      [
        { source: 'bundled', packs: BUNDLED_LOCALES },
        { source: 'd1', packs: d1 },
        { source: 'kv', packs: kvEntriesToPacks(kv, [...BUNDLED_LOCALES, ...d1]) },
      ],
      defaultLanguage(env),
      override ? { appName: override } : {},
    );
  })();
  memo = { at: Date.now(), key, catalog };
  catalog.catch(() => (memo = null));
  return catalog;
}
