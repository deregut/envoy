import type { Env } from '../env';

export interface JsonSchema {
  type: 'object';
  properties: Record<string, { type: string; description?: string; enum?: string[] }>;
  required?: string[];
}

export interface ToolContext {
  env: Env;
  userId: string;
  /** Negotiated language code of the user. */
  lang: string;
  fetch: typeof fetch;
  config: { webSearchProvider: string; memoryEnabled: boolean };
}

/**
 * A tool the model can call. Third-party plugins implement this interface and
 * call `registry.register(tool)` — see README → "Writing a tool plugin".
 */
export interface Tool {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** Optional runtime gate (e.g. needs an API key). */
  isAvailable?(ctx: ToolContext): boolean;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: JsonSchema };
}
