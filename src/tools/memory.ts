import { addMemory, listMemories } from '../db/memories';
import { backupMemories } from '../core/memory';
import type { Tool } from './types';

export const saveMemoryTool: Tool = {
  name: 'save_memory',
  description: 'Save a durable fact about the user (preferences, names, ongoing projects) to long-term memory. Only save what the user would want remembered.',
  parameters: { type: 'object', properties: { fact: { type: 'string', description: 'One short fact' } }, required: ['fact'] },
  isAvailable: (ctx) => ctx.config.memoryEnabled,
  async run(args, ctx) {
    const fact = String(args.fact ?? '').trim();
    if (!fact) throw new Error('fact is required');
    const existing = await listMemories(ctx.env, ctx.userId, 200);
    if (existing.some((m) => m.content.toLowerCase() === fact.toLowerCase())) return { saved: false, reason: 'already known' };
    await addMemory(ctx.env, ctx.userId, 'fact', fact);
    await backupMemories(ctx.env, ctx.userId);
    return { saved: true };
  },
};
