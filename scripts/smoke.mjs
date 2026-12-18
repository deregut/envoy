#!/usr/bin/env node
/**
 * Post-deploy smoke test.  node scripts/smoke.mjs https://envoy.<subdomain>.workers.dev
 * Checks /health, the public i18n endpoint, and that every webhook / admin
 * endpoint rejects unauthenticated requests (401, or 503 when not configured).
 */
const base = (process.argv[2] || process.env.SMOKE_URL || '').replace(/\/+$/, '');
if (!base) {
  console.error('usage: node scripts/smoke.mjs <base-url>');
  process.exit(1);
}

const checks = [
  ['GET /health', () => fetch(`${base}/health`), async (r) => r.status === 200 && (await r.json()).status === 'ok'],
  ['GET /api/i18n/languages', () => fetch(`${base}/api/i18n/languages`), async (r) => r.status === 200 && (await r.json()).languages.length > 0],
  ['POST /webhooks/telegram (no secret)', () => fetch(`${base}/webhooks/telegram`, { method: 'POST', body: '{}' }), (r) => [401, 503].includes(r.status)],
  ['POST /webhooks/discord (bad signature)', () => fetch(`${base}/webhooks/discord`, { method: 'POST', body: '{"type":1}', headers: { 'x-signature-ed25519': '00', 'x-signature-timestamp': '0' } }), (r) => [401, 503].includes(r.status)],
  ['POST /webhooks/slack (bad signature)', () => fetch(`${base}/webhooks/slack`, { method: 'POST', body: '{}', headers: { 'x-slack-signature': 'v0=00', 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)) } }), (r) => [401, 503].includes(r.status)],
  ['GET /api/admin/stats (no token)', () => fetch(`${base}/api/admin/stats`), (r) => [401, 503].includes(r.status)],
];

let failed = 0;
for (const [name, run, ok] of checks) {
  let pass = false;
  let status = '';
  for (let attempt = 0; attempt < 5 && !pass; attempt++) {
    try {
      const r = await run();
      status = r.status;
      pass = await ok(r);
    } catch (e) {
      status = e.message;
    }
    if (!pass) await new Promise((res) => setTimeout(res, 3000));
  }
  console.log(`${pass ? '✔' : '✘'} ${name} (${status})`);
  if (!pass) failed++;
}
process.exit(failed ? 1 : 0);
