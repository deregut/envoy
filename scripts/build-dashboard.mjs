#!/usr/bin/env node
// Bundles the dashboard SPA (vanilla TS, no framework) into ./public for Workers Static Assets / Pages.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public');
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [join(root, 'dashboard/src/main.ts')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  sourcemap: true,
  outfile: join(out, 'app.js'),
  logLevel: 'info',
});
copyFileSync(join(root, 'dashboard/index.html'), join(out, 'index.html'));
copyFileSync(join(root, 'dashboard/styles.css'), join(out, 'app.css'));
console.log('dashboard built -> public/');
