/**
 * AES-256-GCM backups for cleanup snapshots.
 * The passphrase comes from the caller. This module has no default key and no default directory.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const BACKUP_MAGIC = Buffer.from('SELORGBAK1');

export function requireBackupKey(env = process.env) {
  const raw = env.SELORG_BACKUP_KEY;
  if (typeof raw !== 'string' || raw.trim().length < 32) {
    const error = new Error(
      'SELORG_BACKUP_KEY is required and must be at least 32 characters. Refusing to write a backup.',
    );
    error.code = 'BACKUP_KEY_MISSING';
    throw error;
  }
  return raw.trim();
}

export function assertOffRepoBackupDir(directory, repoRoot) {
  if (typeof directory !== 'string' || directory.trim() === '') {
    const error = new Error('SELORG_BACKUP_DIR is required and must be outside the git repository.');
    error.code = 'BACKUP_DIR_MISSING';
    throw error;
  }
  const dest = resolve(directory);
  const root = resolve(repoRoot);
  const rel = relative(root, dest);
  const inside = rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  if (inside) {
    const error = new Error('Backup directory must be outside the git repository. Refusing to write.');
    error.code = 'BACKUP_DIR_INSIDE_REPO';
    throw error;
  }
  return dest;
}

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, 32);
}

export function encryptBackup(plaintext, passphrase) {
  const body = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BACKUP_MAGIC, salt, iv, tag, ciphertext]);
}

export function decryptBackup(blob, passphrase) {
  const data = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const header = BACKUP_MAGIC.length + 16 + 12 + 16;
  if (data.length < header || !data.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
    const error = new Error('Backup file is not an encrypted Selorg backup.');
    error.code = 'BACKUP_FORMAT';
    throw error;
  }
  let offset = BACKUP_MAGIC.length;
  const salt = data.subarray(offset, offset + 16);
  offset += 16;
  const iv = data.subarray(offset, offset + 12);
  offset += 12;
  const tag = data.subarray(offset, offset + 16);
  offset += 16;
  const ciphertext = data.subarray(offset);
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Writes an encrypted backup outside the repository and reads it back before returning.
 * Deletes the file if the decrypted bytes do not match the plaintext.
 */
export function writeVerifiedEncryptedBackup({ repoRoot, directory, passphrase, plaintext, verify }) {
  const key = requireBackupKey({ SELORG_BACKUP_KEY: passphrase });
  const dir = assertOffRepoBackupDir(directory, repoRoot);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(dir, `data-cleanup-${stamp}.selorgbak`);
  writeFileSync(file, encryptBackup(Buffer.from(plaintext, 'utf8'), key), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows may ignore POSIX modes. The directory is still outside the repository.
  }
  let restored;
  try {
    restored = decryptBackup(readFileSync(file), key).toString('utf8');
  } catch (error) {
    try { unlinkSync(file); } catch { /* ignore */ }
    throw error;
  }
  if (restored !== plaintext) {
    try { unlinkSync(file); } catch { /* ignore */ }
    throw new Error('Encrypted backup did not restore to the original payload. Refusing to continue.');
  }
  if (typeof verify === 'function') verify(restored);
  return file;
}
