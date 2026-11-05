import { readFileSync } from 'fs';
import { resolve } from 'path';

describe('secret-scan workflow', () => {
  const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/secret-scan.yml'), 'utf8');

  it('runs Gitleaks with the repo config and then the working-tree export scan', () => {
    expect(workflow).toContain('gitleaks/gitleaks-action@v2');
    expect(workflow).toContain('fetch-depth: 0');
    expect(workflow).toContain('GITLEAKS_CONFIG: .gitleaks.toml');
    expect(workflow).toContain('node scripts/scan-secrets.mjs');
    expect(workflow).not.toContain('allowlist');
  });
});
