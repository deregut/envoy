/** Strip control characters (keeps \n and \t) and clamp length. */
export function cleanText(input: unknown, max = 8000): string {
  const s = typeof input === 'string' ? input : '';
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').slice(0, max);
}

/** Escape for HTML contexts (used for server-rendered pages and Slack mrkdwn needs its own). */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Slack mrkdwn requires &, <, > escaped. */
export const escapeSlack = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Safe filename for object keys. */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() || 'file';
  return base.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 120) || 'file';
}

/** Language codes are BCP 47-ish: letters, digits, hyphen. */
export function isValidLangCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(code) && code.length <= 35;
}
