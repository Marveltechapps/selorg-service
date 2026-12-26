#!/usr/bin/env node
/**
 * Starts the Sodakku backend only after the Sodakku preflight passes.
 *
 *   node scripts/sodakku-start.mjs --env .env.sodakku
 *   node scripts/sodakku-start.mjs --env .env.sodakku.production
 *
 * The shared server entry is started unchanged; this wrapper only refuses to
 * start when the Sodakku environment is incomplete or reuses Selorg values.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkSodakkuReadiness, loadEnvFile } from './sodakku-preflight.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--env');
const envFile = path.resolve(root, i >= 0 ? process.argv[i + 1] : '.env.sodakku');
if (!/^\.env\.sodakku(\.production)?$/.test(path.basename(envFile))) {
  console.error('Sodakku start only loads .env.sodakku or .env.sodakku.production.');
  process.exit(2);
}
if (!fs.existsSync(envFile)) {
  console.error(`Env file not found: ${path.basename(envFile)}`);
  process.exit(2);
}
const env = loadEnvFile(envFile);
const result = checkSodakkuReadiness(env);
for (const w of result.warnings) console.warn(`[sodakku-preflight] WARN ${w}`);
if (result.errors.length) {
  for (const e of result.errors) console.error(`[sodakku-preflight] ERROR ${e}`);
  console.error('[sodakku-preflight] Sodakku backend not started.');
  process.exit(1);
}

const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const child = spawn(process.execPath, [tsx, '-r', 'tsconfig-paths/register', 'src/server.ts'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ...env, APP_BRAND: 'sodakku', DOTENV_PATH: envFile },
});
child.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
