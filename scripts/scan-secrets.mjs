/**
 * Working-tree scan for credentialed MongoDB URIs and database exports.
 * Prints file paths and rule names only — never the matched secret.
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', 'logs', 'uploads']);
const PLACEHOLDER_PASSWORDS = new Set([
  'password',
  '<password>',
  'secret',
  'pass',
  'p',
  'example',
  'changeme',
  'redacted',
  'xxx',
  'xxxx',
]);

const MONGO_URI = /mongodb(?:\+srv)?:\/\/([^:\s'"<>]+):([^@\s'"<>]+)@/gi;

export function credentialedMongoUriCount(text) {
  let count = 0;
  MONGO_URI.lastIndex = 0;
  let match = MONGO_URI.exec(text);
  while (match) {
    const password = String(match[2] || '');
    if (!PLACEHOLDER_PASSWORDS.has(password.toLowerCase())) count += 1;
    match = MONGO_URI.exec(text);
  }
  return count;
}

function isExportPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/');
  return (
    normalized === 'backups' ||
    normalized.startsWith('backups/') ||
    /(^|\/)data-cleanup-.*\.json$/i.test(normalized) ||
    /\.mongoexport\.json$/i.test(normalized) ||
    /\.selorgbak$/i.test(normalized)
  );
}

function walk(dir, findings) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const rel = relative(ROOT, full);
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      if (isExportPath(rel) && existsSync(full)) {
        const json = readdirSync(full).filter((file) => file.endsWith('.json'));
        if (json.length) findings.push(`${rel}: database export directory is not empty`);
      }
      walk(full, findings);
      continue;
    }
    if (isExportPath(rel)) findings.push(`${rel.replace(/\\/g, '/')}: database export must not be committed`);
    if (name === '.env' || name.startsWith('.env.') || name === '.gitleaks.toml') continue;
    if (!/\.(mjs|cjs|js|ts|tsx|json|yml|yaml|env|local|sh|ps1|toml)$/i.test(name)) continue;
    let text = '';
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (credentialedMongoUriCount(text) > 0) {
      findings.push(`${rel.replace(/\\/g, '/')}: credentialed MongoDB connection string`);
    }
  }
}

export function scanWorkingTree(root = ROOT) {
  const findings = [];
  walk(root, findings);
  try {
    const tracked = execSync('git ls-files', { cwd: root, encoding: 'utf8' });
    for (const line of tracked.split(/\r?\n/)) {
      if (!line) continue;
      if (line === '.env' || (line.startsWith('.env.') && !line.endsWith('.example'))) {
        findings.push(`${line}: environment file is tracked`);
      }
    }
  } catch {
    // Not a git checkout. The working-tree walk still applies.
  }
  return findings;
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const findings = scanWorkingTree();
  if (findings.length) {
    console.error('Secret / export scan failed:');
    for (const finding of findings) console.error(`- ${finding}`);
    process.exit(1);
  }
  console.log('Secret / export scan passed.');
}
