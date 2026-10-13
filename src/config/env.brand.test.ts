import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * validateEnvironment() for a process started with a brand env file (DOTENV_PATH).
 * Each case loads env.ts fresh against temp files, so the real .env is never read.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'env-brand-test-'));
const SELORG_SECRET = 'selorg-secret-that-is-at-least-32-characters';
const SELORG_URI = 'mongodb+srv://s:p@selorg.example/selorg';
const KEYS = ['DOTENV_PATH', 'BRAND_KEY', 'MONGO_URI', 'MONGODB_URI', 'JWT_SECRET', 'NODE_ENV'];
const saved: Record<string, string | undefined> = {};

function validateWith(fileBody: string): () => void {
  const file = path.join(tmp, `env-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(file, fileBody);
  for (const k of KEYS) delete process.env[k];
  process.env.DOTENV_PATH = file;
  let validate!: () => void;
  jest.isolateModules(() => {
    jest.doMock('./brands', () => {
      const actual = jest.requireActual('./brands');
      return { ...actual, readSelorgEnvFile: () => ({ JWT_SECRET: SELORG_SECRET, MONGO_URI: SELORG_URI }) };
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    validate = require('./env').validateEnvironment;
  });
  return validate;
}

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('validateEnvironment brand guard', () => {
  it('is unchanged for selorg (no BRAND_KEY)', () => {
    expect(validateWith(`MONGO_URI=${SELORG_URI}\nJWT_SECRET=${SELORG_SECRET}\n`)).not.toThrow();
  });

  it('refuses sodakku sharing selorg JWT_SECRET and MONGO_URI', () => {
    const run = validateWith(`BRAND_KEY=sodakku\nMONGO_URI=${SELORG_URI}\nJWT_SECRET=${SELORG_SECRET}\n`);
    expect(run).toThrow(/\[sodakku\] JWT_SECRET is shared with Selorg/);
    expect(run).toThrow(/\[sodakku\] MONGO_URI is shared with Selorg/);
  });

  it('refuses sodakku with no database name', () => {
    const run = validateWith(
      'BRAND_KEY=sodakku\nMONGO_URI=mongodb+srv://k:p@sodakku.example/?retryWrites=true\nJWT_SECRET=sodakku-secret-that-is-at-least-32-chars\n',
    );
    expect(run).toThrow(/no database name/);
  });

  it('accepts sodakku with its own secret and database', () => {
    const run = validateWith(
      'BRAND_KEY=sodakku\nMONGO_URI=mongodb+srv://k:p@sodakku.example/sodakku\nJWT_SECRET=sodakku-secret-that-is-at-least-32-chars\n',
    );
    expect(run).not.toThrow();
  });

  it('rejects an unknown BRAND_KEY', () => {
    expect(validateWith(`BRAND_KEY=acme\nMONGO_URI=${SELORG_URI}\nJWT_SECRET=${SELORG_SECRET}\n`)).toThrow(/not a known brand/);
  });

  it('never puts secret values in the error', () => {
    try {
      validateWith(`BRAND_KEY=sodakku\nMONGO_URI=${SELORG_URI}\nJWT_SECRET=${SELORG_SECRET}\n`)();
    } catch (e) {
      expect(String(e)).not.toContain(SELORG_SECRET);
      expect(String(e)).not.toContain('selorg.example');
    }
  });
});
