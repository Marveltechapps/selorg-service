import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const credentialed = /mongodb(?:\+srv)?:\/\/[^:\s'"<>]+:[^@\s'"<>]+@/i;

function run(script, args, extraEnv) {
  return spawnSync(process.execPath, [resolve(root, 'scripts', script), ...args], {
    cwd: root,
    env: { ...process.env, MONGODB_URI: '', MONGO_URI: '', ...extraEnv },
    encoding: 'utf8',
  });
}

for (const script of ['check-riders.mjs', 'force-push-order.mjs', 'push-order-now.mjs']) {
  test(`${script} refuses to connect when MONGODB_URI is missing and does not print a URI`, () => {
    const result = run(script, []);
    assert.equal(result.status, 1);
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /MONGODB_URI is required/);
    assert.equal(credentialed.test(output), false);
  });
}

test('cleanup rejects a plaintext backup path before connecting', () => {
  const result = run('cleanup-seed-data.js', ['backups/data-cleanup-test.json', '--apply'], {
    MONGODB_URI: 'mongodb://127.0.0.1:27017/selorg_unit_test',
  });
  assert.equal(result.status, 1);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /Plaintext backup paths are not accepted/);
  assert.equal(output.includes('Database connection failed'), false);
  assert.equal(credentialed.test(output), false);
});

test('cleanup refuses to connect when MONGODB_URI is missing', () => {
  const result = run('cleanup-seed-data.js', ['.']);
  assert.equal(result.status, 1);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /MONGODB_URI is required/);
  assert.equal(credentialed.test(output), false);
});
