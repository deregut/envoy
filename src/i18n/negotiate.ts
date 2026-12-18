/**
 * BCP 47 language negotiation. Works on whatever codes are available — no
 * language is special-cased. Matching uses CLDR likely-subtags via
 * Intl.Locale#maximize, so zh-HK / zh-Hant / zh-MO resolve to an available
 * zh-TW pack (same script), en-GB resolves to en, etc.
 */

interface Parsed {
  tag: string;
  language: string;
  script?: string;
  region?: string;
}

function parse(tag: string): Parsed | null {
  try {
    const loc = new Intl.Locale(tag.replace(/_/g, '-'));
    const max = loc.maximize();
    return { tag: loc.toString().toLowerCase(), language: max.language, script: max.script, region: max.region };
  } catch {
    return null;
  }
}

function score(req: Parsed, avail: Parsed): number {
  if (req.tag === avail.tag) return 100;
  if (req.language !== avail.language) return 0;
  const sameScript = req.script && avail.script && req.script === avail.script;
  const sameRegion = req.region && avail.region && req.region === avail.region;
  if (sameScript && sameRegion) return 90;
  if (sameScript) return 50;
  if (!req.script || !avail.script) return 20;
  return 10; // same language, different script — still the closest available
}

/** Best available code for a single requested tag, or null. */
export function matchOne(requested: string, available: readonly string[]): string | null {
  const req = parse(requested);
  if (!req) return null;
  let best: string | null = null;
  let bestScore = 0;
  for (const code of available) {
    const a = parse(code);
    if (!a) continue;
    const s = score(req, a);
    if (s > bestScore) {
      bestScore = s;
      best = code;
    }
  }
  return best;
}

/** First requested tag (in priority order) that matches anything available. */
export function bestMatch(requested: readonly (string | null | undefined)[], available: readonly string[]): string | null {
  for (const r of requested) {
    if (!r) continue;
    const m = matchOne(r, available);
    if (m) return m;
  }
  return null;
}

/** Parse an Accept-Language header into tags sorted by q (desc). */
export function parseAcceptLanguage(header: string | null | undefined): string[] {
  if (!header) return [];
  return header
    .split(',')
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(';');
      const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      return { tag: tag.trim(), q: q ? parseFloat(q.slice(2)) : 1, i };
    })
    .filter((x) => x.tag && x.tag !== '*' && x.q > 0 && !Number.isNaN(x.q))
    .sort((a, b) => b.q - a.q || a.i - b.i)
    .map((x) => x.tag);
}

export interface NegotiationInput {
  /** Explicit preference stored in D1 (users.language). */
  userPreference?: string | null;
  /** Platform locale hint: Telegram language_code, Discord locale, Slack user locale. */
  platformHint?: string | null;
  /** Dashboard requests. */
  acceptLanguage?: string | null;
}

/** user preference -> platform hint -> Accept-Language -> default. */
export function negotiateLanguage(input: NegotiationInput, available: readonly string[], defaultCode: string): string {
  return (
    bestMatch([input.userPreference, input.platformHint, ...parseAcceptLanguage(input.acceptLanguage)], available) ??
    (available.includes(defaultCode) ? defaultCode : available[0] ?? defaultCode)
  );
}
