#!/usr/bin/env node
/**
 * Registers the bot's global slash commands with Discord. Descriptions are
 * localized from every locales/*.json file that exists — add a language file
 * and re-run; no code changes.
 *
 *   DISCORD_APPLICATION_ID=... DISCORD_BOT_TOKEN=... node scripts/register-discord-commands.mjs [--dry-run] [--guild <id>]
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverLocales, resolveDefaultLanguage } from './gen-locales.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DISCORD_LOCALES = JSON.parse(readFileSync(join(ROOT, 'scripts/discord-locales.json'), 'utf8')).locales;

const STRING = 3;
const ATTACHMENT = 11;
// name -> options; descriptions come from cmd.<name> / cmd.<name>.<option>
const COMMANDS = [
  ['chat', [['message', STRING, true], ['file', ATTACHMENT, false]]],
  ['help', []],
  ['lang', [['code', STRING, false]]],
  ['reset', []],
  ['link', [['code', STRING, false]]],
  ['usage', []],
  ['exportmydata', []],
  ['deletemydata', []],
];

/** Closest Discord locale for one of our language codes (same CLDR matching idea as the Worker). */
export function toDiscordLocale(code) {
  const parse = (t) => {
    try {
      const m = new Intl.Locale(t).maximize();
      return { tag: t.toLowerCase(), language: m.language, script: m.script, region: m.region };
    } catch {
      return null;
    }
  };
  const want = parse(code);
  if (!want) return null;
  let best = null;
  let bestScore = 0;
  for (const d of DISCORD_LOCALES) {
    const a = parse(d);
    if (!a || a.language !== want.language) continue;
    const s = a.tag === want.tag ? 100 : a.script === want.script && a.region === want.region ? 90 : a.script === want.script ? 50 : 10;
    if (s > bestScore) [best, bestScore] = [d, s];
  }
  return best;
}

export function buildCommands(packs, defaultCode) {
  const def = packs.find((p) => p.$meta.code === defaultCode);
  if (!def) throw new Error(`no locale file for default language ${defaultCode}`);
  const describe = (key) => {
    const localizations = {};
    for (const p of packs) {
      const loc = toDiscordLocale(p.$meta.code);
      const text = p.messages[key];
      if (loc && text && p !== def) localizations[loc] = text.slice(0, 100);
    }
    return { description: (def.messages[key] ?? key).slice(0, 100), description_localizations: localizations };
  };
  return COMMANDS.map(([name, options]) => ({
    name,
    type: 1,
    dm_permission: true,
    ...describe(`cmd.${name}`),
    options: options.map(([opt, type, required]) => ({ name: opt, type, required, ...describe(`cmd.${name}.${opt}`) })),
  }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packs = discoverLocales(join(ROOT, 'locales')).map((e) => e.pack);
  const commands = buildCommands(packs, resolveDefaultLanguage());
  if (process.argv.includes('--dry-run')) {
    console.log(JSON.stringify(commands, null, 2));
    process.exit(0);
  }
  const app = process.env.DISCORD_APPLICATION_ID;
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!app || !token) {
    console.error('Set DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN');
    process.exit(1);
  }
  const gi = process.argv.indexOf('--guild');
  const url = gi > 0 ? `https://discord.com/api/v10/applications/${app}/guilds/${process.argv[gi + 1]}/commands` : `https://discord.com/api/v10/applications/${app}/commands`;
  const r = await fetch(url, { method: 'PUT', headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(commands) });
  if (!r.ok) {
    console.error(`Discord API ${r.status}: ${await r.text()}`);
    process.exit(1);
  }
  console.log(`Registered ${commands.length} commands (${gi > 0 ? 'guild' : 'global'}).`);
}
