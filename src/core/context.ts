import type { Env } from '../env';
import type { AppConfig } from '../config';
import type { UserRow } from '../db/users';
import type { Catalog, Translator } from '../i18n/catalog';
import type { NormalizedEvent, OutgoingMessage, PlatformAdapter } from '../platforms/types';
import type { StorageProvider } from '../storage';
import type { AIProvider } from '../ai/types';
import type { ToolRegistry } from '../tools/registry';
import type { StoredMessage } from '../db/messages';

/** Injectable dependencies (tests replace fetch / AI provider). */
export interface Deps {
  fetch: typeof fetch;
  registry: ToolRegistry;
  createProvider: (env: Env, cfg: AppConfig) => Promise<AIProvider>;
  storage: (env: Env) => StorageProvider;
  /** Called for every message stored (Durable Object broadcasts it to live viewers). */
  onStored?: (m: StoredMessage) => void;
}

/** Everything a command/action/chat handler needs for one inbound event. */
export interface Turn {
  env: Env;
  deps: Deps;
  event: NormalizedEvent;
  adapter: PlatformAdapter;
  cfg: AppConfig;
  catalog: Catalog;
  user: UserRow;
  t: Translator;
  chatKey: string;
  send(msg: OutgoingMessage): Promise<void>;
}
