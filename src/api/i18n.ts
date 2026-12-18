import type { Env } from '../env';
import { completeness, loadCatalog, negotiate, resolvedMessages } from '../i18n/catalog';
import { json } from '../util/http';
import { isValidLangCode } from '../util/sanitize';

/** Public: languages the dashboard can switch between (discovered at runtime). */
export async function listLanguages(req: Request, env: Env): Promise<Response> {
  const c = await loadCatalog(env);
  const languages = [...c.languages.values()].map((l) => {
    const comp = completeness(c, l.meta.code);
    return {
      ...l.meta,
      sources: l.sources,
      isDefault: l.meta.code === c.defaultCode,
      completeness: Math.round(comp.ratio * 1000) / 10,
      missing: comp.missing.length,
    };
  });
  return json({ default: c.defaultCode, negotiated: negotiate(c, { acceptLanguage: req.headers.get('accept-language') }), languages });
}

/** Public: merged messages for a language (default-language fallback applied key by key). */
export async function getMessages(env: Env, code: string): Promise<Response> {
  if (!isValidLangCode(code)) return json({ error: 'invalid language code' }, 400);
  const c = await loadCatalog(env);
  const entry = c.languages.get(code);
  if (!entry) return json({ error: 'unknown language' }, 404);
  return json({ meta: entry.meta, messages: resolvedMessages(c, code) }, 200, { 'cache-control': 'public, max-age=60' });
}
