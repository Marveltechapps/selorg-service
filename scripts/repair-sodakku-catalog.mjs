/**
 * One-shot local repair for the Sodakku catalog.
 * Loads .env.sodakku and does not print connection strings.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const runner = path.join(root, 'scripts', 'repair-sodakku-catalog-run.ts');
const result = spawnSync(process.execPath, [tsx, '-r', 'tsconfig-paths/register', runner], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
process.exit(result.status ?? 1);
