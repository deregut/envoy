/** Dashboard i18n: the language list and messages come from the server at runtime. */
export interface Language {
  code: string;
  name: string;
  nativeName: string;
  dir?: 'ltr' | 'rtl';
  sources: string[];
  isDefault: boolean;
  completeness: number;
  missing: number;
}

const STORAGE_KEY = 'ui-language';
let messages: Record<string, string> = {};
export let languages: Language[] = [];
export let current = '';
export let defaultCode = '';

export function t(key: string, vars: Record<string, unknown> = {}): string {
  const all: Record<string, unknown> = { appName: messages['app.name'] ?? '', ...vars };
  return (messages[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (all[k] === undefined ? m : String(all[k])));
}

export async function loadLanguages(): Promise<void> {
  const r = await fetch('/api/i18n/languages');
  const d = (await r.json()) as { default: string; negotiated: string; languages: Language[] };
  languages = d.languages;
  defaultCode = d.default;
  const saved = localStorage.getItem(STORAGE_KEY);
  const pick = saved && languages.some((l) => l.code === saved) ? saved : d.negotiated;
  await setLanguage(pick, false);
}

export async function setLanguage(code: string, persist = true): Promise<void> {
  const r = await fetch(`/api/i18n/${encodeURIComponent(code)}`);
  if (!r.ok) throw new Error(`language ${code} unavailable`);
  const d = (await r.json()) as { meta: { code: string; dir?: string }; messages: Record<string, string> };
  messages = d.messages;
  current = d.meta.code;
  document.documentElement.lang = current;
  document.documentElement.dir = d.meta.dir === 'rtl' ? 'rtl' : 'ltr';
  document.title = t('dash.title');
  if (persist) localStorage.setItem(STORAGE_KEY, current);
}
