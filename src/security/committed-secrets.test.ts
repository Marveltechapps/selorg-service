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
      ? readdirSync(backups).filter((name) => name.endsWith('.json'))
      : [];
    expect(json).toEqual([]);
    const ignore = readFileSync(resolve(root, '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^backups\/$/m);
    expect(ignore).toContain('data-cleanup-*.json');
  });
});
