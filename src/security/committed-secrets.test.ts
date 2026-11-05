import { readFileSync, existsSync, readdirSync } from 'fs';
import { resolve } from 'path';

const root = resolve(__dirname, '../..');

describe('committed secret and export guard', () => {
  const scripts = [
    'scripts/force-push-order.mjs',
    'scripts/check-riders.mjs',
    'scripts/push-order-now.mjs',
  ];

  it('reads MongoDB only from MONGODB_URI and embeds no password', () => {
    const credentialed = /mongodb(?:\+srv)?:\/\/[^:\s'"<>]+:[^@\s'"<>]+@/i;
    for (const file of scripts) {
      const text = readFileSync(resolve(root, file), 'utf8');
      expect(text).toContain('requireMongoUri');
      expect(text).not.toMatch(credentialed);
      expect(text).not.toMatch(/MONGO_URI\s*=\s*['"]mongodb/);
    }
  });

  it('does not keep a database export in the working tree and ignores backups/', () => {
    const backups = resolve(root, 'backups');
    const json = existsSync(backups)
      ? readdirSync(backups).filter((name) => name.endsWith('.json') || name.endsWith('.selorgbak'))
      : [];
    expect(json).toEqual([]);
    const ignore = readFileSync(resolve(root, '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^backups\/$/m);
    expect(ignore).toContain('data-cleanup-*.json');
    expect(ignore).toContain('*.mongoexport.json');
    expect(ignore).toContain('*.selorgbak');
    const cleanup = readFileSync(resolve(root, 'scripts/cleanup-seed-data.js'), 'utf8');
    expect(cleanup).toContain('requireMongoUri');
    expect(cleanup).toContain('SELORG_BACKUP_DIR');
    expect(cleanup).toContain('SELORG_BACKUP_KEY');
    expect(cleanup).toContain('writeVerifiedEncryptedBackup');
    expect(cleanup).not.toContain('writeFileSync');
    expect(cleanup).not.toMatch(/mongodb(?:\+srv)?:\/\/[^:\s'"<>]+:[^@\s'"<>]+@/i);
  });
});
