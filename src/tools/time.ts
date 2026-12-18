import type { Tool } from './types';

export const currentTimeTool: Tool = {
  name: 'current_time',
  description: 'Get the current date and time, optionally in an IANA time zone such as "Asia/Taipei" or "America/New_York".',
  parameters: {
    type: 'object',
    properties: { timezone: { type: 'string', description: 'IANA time zone (default UTC)' } },
  },
  async run(args, ctx) {
    const timeZone = typeof args.timezone === 'string' && args.timezone ? args.timezone : 'UTC';
    const now = new Date();
    let formatted: string;
    try {
      formatted = new Intl.DateTimeFormat(ctx.lang, { dateStyle: 'full', timeStyle: 'long', timeZone }).format(now);
    } catch {
      throw new Error(`invalid time zone: ${timeZone}`);
    }
    return { iso: now.toISOString(), timezone: timeZone, formatted };
  },
};
