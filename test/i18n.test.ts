import { describe, expect, it, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, cpSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { bestMatch, matchOne, negotiateLanguage, parseAcceptLanguage } from '../src/i18n/negotiate';
import { availableCodes, buildCatalog, completeness, loadCatalog, negotiate, resolvedMessages, translate, translator, validatePack } from '../src/i18n/catalog';
import { BUNDLED_LOCALES } from '../src/i18n/locales.generated';
import type { LocalePack } from '../src/i18n/types';
import { makeEnv } from './helpers/env';
// @ts-expect-error — plain .mjs build script
import { discoverLocales, generate, validateLocales } from '../scripts/gen-locales.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const pack = (code: string, messages: Record<string, string>, nativeName = code): LocalePack => ({ $meta: { code, name: code, nativeName, dir: 'ltr' }, messages });

describe('BCP 47 negotiation', () => {
  const avail = ['en', 'zh-TW'];
  it('matches exact and case-insensitive tags', () => {
    expect(matchOne('zh-TW', avail)).toBe('zh-TW');
    expect(matchOne('zh-tw', avail)).toBe('zh-TW');
    expect(matchOne('zh_TW', avail)).toBe('zh-TW');
  });
  it('maps Traditional Chinese variants to the closest available pack', () => {
    for (const tag of ['zh-Hant', 'zh-HK', 'zh-MO', 'zh-Hant-HK', 'zh-hant']) expect(matchOne(tag, avail)).toBe('zh-TW');
  });
  it('maps regional English to en', () => {
    expect(matchOne('en-GB', avail)).toBe('en');
    expect(matchOne('en-US', avail)).toBe('en');
  });
  it('prefers same-script over language-only matches', () => {
    expect(matchOne('zh-HK', ['zh-CN', 'zh-TW'])).toBe('zh-TW');
    expect(matchOne('zh-SG', ['zh-CN', 'zh-TW'])).toBe('zh-CN');
    expect(matchOne('zh', ['zh-CN', 'zh-TW'])).toBe('zh-CN'); // likely subtags: zh -> zh-Hans-CN
  });
  it('returns null for unrelated or invalid tags', () => {
    expect(matchOne('ja', avail)).toBeNull();
    expect(matchOne('!!', avail)).toBeNull();
  });
  it('parses Accept-Language by q value', () => {
    expect(parseAcceptLanguage('fr;q=0.5, zh-HK, en;q=0.8, *;q=0.1')).toEqual(['zh-HK', 'en', 'fr']);
    expect(parseAcceptLanguage('')).toEqual([]);
  });
  it('negotiates preference -> platform hint -> Accept-Language -> default', () => {
    expect(negotiateLanguage({ userPreference: 'en', platformHint: 'zh-TW' }, avail, 'en')).toBe('en');
    expect(negotiateLanguage({ userPreference: null, platformHint: 'zh-HK' }, avail, 'en')).toBe('zh-TW');
    expect(negotiateLanguage({ acceptLanguage: 'ja, zh-Hant;q=0.9' }, avail, 'en')).toBe('zh-TW');
    expect(negotiateLanguage({ platformHint: 'ko' }, avail, 'en')).toBe('en');
    expect(negotiateLanguage({}, avail, 'zh-TW')).toBe('zh-TW');
    expect(bestMatch([undefined, 'xx', 'en-AU'], avail)).toBe('en');
  });
});

describe('catalog and translation', () => {
  const c = buildCatalog(
    [
      { source: 'bundled', packs: [pack('en', { 'app.name': 'App', hi: 'Hello {name}', only_en: 'English only', title: '{appName} Dashboard' }), pack('xx', { 'app.name': 'Ex', hi: 'Yo {name}', title: '{appName} board' })] },
      { source: 'd1', packs: [pack('xx', { hi: 'Hey {name}' })] },
    ],
    'en',
  );
  it('falls back key by key to the default language', () => {
    expect(translate(c, 'xx', 'only_en')).toBe('English only');
    expect(translate(c, 'xx', 'missing.key')).toBe('missing.key');
    expect(translate(c, 'nope', 'hi', { name: 'A' })).toBe('Hello A');
  });
  it('applies later layers over earlier ones and records sources', () => {
    expect(translate(c, 'xx', 'hi', { name: 'B' })).toBe('Hey B');
    expect(c.languages.get('xx')!.sources).toEqual(['bundled', 'd1']);
  });
  it('localizes {appName} per language, overridable by APP_NAME', () => {
    expect(translate(c, 'en', 'title')).toBe('App Dashboard');
    expect(translate(c, 'xx', 'title')).toBe('Ex board');
    const o = buildCatalog([{ source: 'bundled', packs: [pack('en', { 'app.name': 'App', title: '{appName}!' })] }], 'en', { appName: 'Custom' });
    expect(translate(o, 'en', 'title')).toBe('Custom!');
  });
  it('reports completeness and resolved messages', () => {
    expect(completeness(c, 'xx').missing).toEqual(['only_en']);
    expect(resolvedMessages(c, 'xx').only_en).toBe('English only');
    expect(translator(c, 'unknown').lang).toBe('en');
  });
  it('validates uploaded packs', () => {
    expect(() => validatePack({ $meta: { code: 'fr', nativeName: 'Français' }, messages: { a: 'b' } })).not.toThrow();
    expect(() => validatePack({ $meta: { code: 'fr' }, messages: {} })).toThrow(/nativeName/);
    expect(() => validatePack({ $meta: { code: '<script>', nativeName: 'x' }, messages: {} })).toThrow(/BCP 47/);
    expect(() => validatePack({ $meta: { code: 'fr', nativeName: 'x' }, messages: { a: 1 } })).toThrow(/string/);
    expect(() => validatePack({ $meta: { code: 'fr', nativeName: 'x' }, messages: {} }, 'de')).toThrow(/must be "de"/);
  });
});

describe('shipped locale files', () => {
  const en = BUNDLED_LOCALES.find((p) => p.$meta.code === 'en')!;
  const zh = BUNDLED_LOCALES.find((p) => p.$meta.code === 'zh-TW')!;
  it('ships English and 正體中文 with identical keys', () => {
    expect(en.$meta.nativeName).toBe('English');
    expect(zh.$meta.nativeName).toBe('正體中文');
    expect(Object.keys(zh.messages).sort()).toEqual(Object.keys(en.messages).sort());
  });
  it('localizes the product name', () => {
    expect(en.messages['app.name']).toBe('Envoy');
    expect(zh.messages['app.name']).toBe('使者');
  });
  it('passes strict validation', () => {
    const { errors, warnings } = validateLocales(discoverLocales(join(ROOT, 'locales')), 'en');
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
  it('never uses the term U+7E41 U+9AD4 (use 正體中文) anywhere in the repository', () => {
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        if (['node_modules', '.git', 'dist', '.wrangler', 'public'].includes(f)) continue;
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (['.ts', '.json', '.md', '.mjs', '.html', '.css', '.sql', '.toml', '.yml'].includes(extname(p)) && readFileSync(p, 'utf8').includes('\u7e41\u9ad4')) bad.push(p);
      }
    };
    walk(ROOT);
    expect(bad).toEqual([]);
  });
});

describe('no hard-coded languages', () => {
  it('source code contains no language-code literals or language lists', () => {
    const offenders: string[] = [];
    const codes = BUNDLED_LOCALES.map((p) => p.$meta.code);
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('locales.generated.ts')) {
          const src = readFileSync(p, 'utf8');
          for (const code of codes) {
            const re = new RegExp(`['"\`]${code.replace('-', '\\-')}['"\`]`, 'i');
            // The single configurable fallback lives in src/config.ts (FALLBACK_DEFAULT_LANGUAGE).
            if (re.test(src) && !(p.endsWith(join('src', 'config.ts')) && /FALLBACK_DEFAULT_LANGUAGE = '[a-z-]+';/.test(src))) offenders.push(`${p}: ${code}`);
          }
        }
      }
    };
    walk(join(ROOT, 'src'));
    walk(join(ROOT, 'dashboard', 'src'));
    expect(offenders).toEqual([]);
  });

  it('build-time discovery picks up a newly dropped locale file (zero code changes)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locales-'));
    cpSync(join(ROOT, 'locales'), dir, { recursive: true });
    const en = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'));
    writeFileSync(join(dir, 'fr.json'), JSON.stringify({ $meta: { code: 'fr', name: 'French', nativeName: 'Français', dir: 'ltr' }, messages: { ...en.messages, 'bot.reset.done': 'Conversation effacée.' } }));
    const out = join(dir, 'manifest.ts');
    const codes = generate({ localesDir: dir, outFile: out, strict: true, defaultCode: 'en', log: { warn() {} } });
    expect(codes).toEqual(['en', 'fr', 'zh-TW']);
    expect(readFileSync(out, 'utf8')).toContain("fr.json'");
  });

  it('strict validation rejects missing keys and placeholder mismatches', () => {
    const dir = mkdtempSync(join(tmpdir(), 'locales-'));
    writeFileSync(join(dir, 'en.json'), JSON.stringify({ $meta: { code: 'en', name: 'English', nativeName: 'English' }, messages: { a: 'Hi {name}', b: 'x' } }));
    writeFileSync(join(dir, 'de.json'), JSON.stringify({ $meta: { code: 'de', name: 'German', nativeName: 'Deutsch' }, messages: { a: 'Hallo {nom}' } }));
    const r = validateLocales(discoverLocales(dir), 'en');
    expect(r.errors.join()).toMatch(/placeholders differ/);
    expect(r.warnings.join()).toMatch(/missing key "b"/);
    expect(() => generate({ localesDir: dir, outFile: join(dir, 'm.ts'), strict: true, defaultCode: 'en' })).toThrow(/Locale validation failed/);
  });

  it('runtime discovery adds languages from D1 and KV without a deploy', async () => {
    const env = makeEnv();
    await env.DB.prepare('INSERT INTO translations (lang_code, meta, messages, updated_at) VALUES (?1, ?2, ?3, ?4)')
      .bind('fr', JSON.stringify({ code: 'fr', name: 'French', nativeName: 'Français' }), JSON.stringify({ 'bot.reset.done': 'Effacé.' }), Date.now())
      .run();
    await env.KV.put('i18n:es', JSON.stringify({ $meta: { code: 'es', name: 'Spanish', nativeName: 'Español' }, messages: { 'bot.reset.done': 'Borrado.' } }));
    await env.KV.put('i18n:zh-TW', JSON.stringify({ 'bot.reset.done': '已清除（KV 覆寫）' })); // messages-only override
    await env.KV.put('i18n:qq', JSON.stringify({ x: 'orphan override is ignored' }));
    const c = await loadCatalog(env);
    expect(availableCodes(c).sort()).toEqual(['en', 'es', 'fr', 'zh-TW']);
    expect(negotiate(c, { platformHint: 'fr-CA' })).toBe('fr');
    expect(negotiate(c, { platformHint: 'es-MX' })).toBe('es');
    expect(translate(c, 'fr', 'bot.reset.done')).toBe('Effacé.');
    expect(translate(c, 'fr', 'bot.lang.prompt')).toBe(translate(c, 'en', 'bot.lang.prompt')); // key fallback
    expect(translate(c, 'zh-TW', 'bot.reset.done')).toBe('已清除（KV 覆寫）');
    expect(c.languages.get('zh-TW')!.meta.nativeName).toBe('正體中文');
  });

  it('default language comes from configuration', async () => {
    const env = makeEnv({ DEFAULT_LANGUAGE: 'zh-TW' });
    const c = await loadCatalog(env);
    expect(c.defaultCode).toBe('zh-TW');
    expect(negotiate(c, { platformHint: 'ko' })).toBe('zh-TW');
  });
});
