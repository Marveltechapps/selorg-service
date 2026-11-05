import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  assertOffRepoBackupDir,
  decryptBackup,
  encryptBackup,
  requireBackupKey,
  writeVerifiedEncryptedBackup,
} from './lib/backup-crypto.mjs';

const KEY = 'test-only-backup-key-not-a-secret-0123456789';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('requireBackupKey fails closed when the key is missing or short', () => {
  assert.throws(() => requireBackupKey({}), /SELORG_BACKUP_KEY is required/);
  assert.throws(() => requireBackupKey({ SELORG_BACKUP_KEY: 'short' }), /at least 32 characters/);
});

test('refuses a backup directory inside the repository and accepts one outside it', () => {
  assert.throws(() => assertOffRepoBackupDir(join(repoRoot, 'backups'), repoRoot), /outside the git repository/);
  assert.throws(() => assertOffRepoBackupDir('', repoRoot), /SELORG_BACKUP_DIR is required/);
  const outside = mkdtempSync(join(tmpdir(), 'selorg-backup-dir-'));
  try {
    assert.equal(assertOffRepoBackupDir(outside, repoRoot), resolve(outside));
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('encrypts and restores a cleanup payload, and rejects the wrong key or a tampered file', () => {
  const payload = JSON.stringify({
    deleted: { picker_users: [{ _id: '1', sessionToken: 'fixture-session-value' }] },
    modified: {},
  });
  const blob = encryptBackup(payload, KEY);
  assert.equal(decryptBackup(blob, KEY).toString('utf8'), payload);
  assert.equal(blob.includes(Buffer.from('fixture-session-value')), false);
  assert.throws(() => decryptBackup(blob, `${KEY}-other-key-padding-0000`), /unable to authenticate|Unsupported state/);
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptBackup(tampered, KEY));
});

test('writes an encrypted off-repo backup and verifies the restored document count', () => {
  const outside = mkdtempSync(join(tmpdir(), 'selorg-backup-write-'));
  const plaintext = JSON.stringify({
    deleted: {
      hhd_refresh_tokens: [{ _id: 'a', tokenHash: 'fixture-hash' }],
      useremailverifications: [{ _id: 'b', otpHash: 'fixture-otp' }],
    },
    modified: { picker_users: [{ _id: 'c', sessionToken: 'fixture-session' }] },
  });
  try {
    const file = writeVerifiedEncryptedBackup({
      repoRoot,
      directory: outside,
      passphrase: KEY,
      plaintext,
      verify(restored) {
        const parsed = JSON.parse(restored);
        const count = Object.values(parsed.deleted).reduce((sum, list) => sum + list.length, 0);
        assert.equal(count, 2);
      },
    });
    assert.match(file, /\.selorgbak$/);
    assert.equal(readdirSync(outside).some((name) => name.endsWith('.json')), false);
    const restored = JSON.parse(decryptBackup(readFileSync(file), KEY).toString('utf8'));
    assert.equal(restored.deleted.hhd_refresh_tokens[0].tokenHash, 'fixture-hash');
    assert.equal(restored.deleted.useremailverifications[0].otpHash, 'fixture-otp');
    assert.throws(() => writeVerifiedEncryptedBackup({
      repoRoot,
      directory: join(repoRoot, 'backups'),
      passphrase: KEY,
      plaintext,
    }), /outside the git repository/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
