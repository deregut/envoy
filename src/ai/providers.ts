import type { Env } from '../env';
import type { AppConfig } from '../config';
import { decryptString } from '../util/crypto';
import { OpenAICompatibleProvider } from './openai';
import { WorkersAIProvider } from './workers-ai';
import type { AIProvider } from './types';

/** Known OpenAI-compatible base URLs. `openai-compatible` uses AI_BASE_URL. */
const BASE_URLS: Record<string, string> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
};

export const PROVIDER_NAMES = ['workers-ai', 'openai', 'groq', 'openai-compatible'] as const;

export async function resolveApiKey(env: Env, cfg: AppConfig): Promise<string | undefined> {
  if (cfg.ai.apiKeyEncrypted) {
    try {
      return await decryptString(env.ENCRYPTION_KEY ?? '', cfg.ai.apiKeyEncrypted);
    } catch (e) {
      console.error('cannot decrypt stored AI key', (e as Error).message);
    }
  }
  return env.AI_API_KEY || undefined;
}

export async function createProvider(env: Env, cfg: AppConfig, fetchImpl: typeof fetch = fetch): Promise<AIProvider> {
  const name = cfg.ai.provider;
  if (name === 'workers-ai') {
    if (!env.AI) throw new Error('AI_PROVIDER=workers-ai requires the [ai] binding');
    return new WorkersAIProvider(env.AI as unknown as { run(m: string, i: Record<string, unknown>): Promise<unknown> });
  }
  const base = name === 'openai-compatible' ? cfg.ai.baseUrl : cfg.ai.baseUrl || BASE_URLS[name];
  if (!base) throw new Error(`AI provider "${name}" needs AI_BASE_URL`);
  return new OpenAICompatibleProvider(name, base, await resolveApiKey(env, cfg), fetchImpl);
}
