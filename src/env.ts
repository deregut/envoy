/** Worker bindings and configuration. Every binding except DB/KV is optional. */
export interface Env {
  // Bindings
  DB: D1Database;
  KV: KVNamespace;
  AI?: Ai;
  BUCKET?: R2Bucket;
  QUEUE?: Queue<QueueMessage>;
  CONVERSATIONS?: DurableObjectNamespace;
  ASSETS?: Fetcher;

  // Vars
  APP_NAME?: string;
  DEFAULT_LANGUAGE?: string;
  PUBLIC_URL?: string;
  AI_PROVIDER?: string;
  AI_MODEL?: string;
  AI_BASE_URL?: string;
  HISTORY_WINDOW?: string;
  MAX_TOOL_ITERATIONS?: string;
  ENABLED_TOOLS?: string;
  WEB_SEARCH_PROVIDER?: string;
  WEB_SEARCH_ENDPOINT?: string;
  MEMORY_ENABLED?: string;
  MEMORY_BACKUP?: string;
  ENCRYPT_MESSAGES?: string;
  STORAGE_PROVIDER?: string;
  STORAGE_ENDPOINT?: string;
  STORAGE_BUCKET?: string;
  STORAGE_REGION?: string;
  STORAGE_FORCE_PATH_STYLE?: string;
  RATE_LIMIT_PER_MINUTE?: string;
  PLATFORM_RATE_LIMIT_PER_MINUTE?: string;
  NEW_USER_ROLE?: string;

  // Secrets
  ADMIN_TOKEN?: string;
  ENCRYPTION_KEY?: string;
  AI_API_KEY?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  DISCORD_APPLICATION_ID?: string;
  DISCORD_PUBLIC_KEY?: string;
  DISCORD_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  SLACK_BOT_TOKEN?: string;
  WEB_SEARCH_API_KEY?: string;
  STORAGE_ACCESS_KEY_ID?: string;
  STORAGE_SECRET_ACCESS_KEY?: string;
}

import type { NormalizedEvent } from './platforms/types';

export interface QueueMessage {
  type: 'event';
  event: NormalizedEvent;
}
