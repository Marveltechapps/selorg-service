/**
 * Phase 6: delivery-stall action-form copy follows the deployed brand.
 */
import fs from 'fs';
import path from 'path';
import formsJson from './data/action-forms.json';
import { BRAND_PROFILES, brandText } from '../../config/brand';

const raw = JSON.stringify(formsJson);

describe('action-forms brand copy', () => {
  it('is unchanged for Selorg', () => {
    expect(brandText(raw, BRAND_PROFILES.selorg)).toBe(raw);
  });

  it('has no Selorg wording for Sodakku and stays valid JSON', () => {
    const out = brandText(raw, BRAND_PROFILES.sodakku);
    expect(out).not.toMatch(/selorg/i);
    expect(out).toContain('Sodakku wallet');
    const forms = JSON.parse(out);
    expect(Object.keys(forms)).toEqual(Object.keys(formsJson));
  });

  it('is applied when ops-store loads the forms', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ops-store.ts'), 'utf8');
    expect(src).toMatch(/const FORMS = JSON\.parse\(brandText\(JSON\.stringify\(formsJson\)\)\)/);
  });
});
