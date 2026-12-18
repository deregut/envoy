import type { Env } from '../env';
import { discordAdapter } from './discord';
import { slackAdapter } from './slack';
import { telegramAdapter } from './telegram';
import type { PlatformAdapter } from './types';

export const adapters: Record<string, PlatformAdapter> = {
  telegram: telegramAdapter,
  discord: discordAdapter,
  slack: slackAdapter,
};

export function getAdapter(name: string): PlatformAdapter | undefined {
  return Object.prototype.hasOwnProperty.call(adapters, name) ? adapters[name] : undefined;
}

export function platformStatus(env: Env) {
  return Object.values(adapters).map((a) => ({ name: a.name, configured: a.isConfigured(env) }));
}
