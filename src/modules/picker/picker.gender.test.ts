import { normalizePickerGender, PICKER_GENDERS } from './picker.gender';

describe('normalizePickerGender', () => {
  it('maps title-case UI values to the stored enum', () => {
    expect(normalizePickerGender('Male')).toBe('male');
    expect(normalizePickerGender('Female')).toBe('female');
    expect(normalizePickerGender('Other')).toBe('other');
  });

  it('keeps already-canonical values', () => {
    expect(normalizePickerGender('male')).toBe('male');
    expect(normalizePickerGender('female')).toBe('female');
    expect(normalizePickerGender('other')).toBe('other');
  });

  it('trims whitespace and ignores unknown values', () => {
    expect(normalizePickerGender('  Male  ')).toBe('male');
    expect(normalizePickerGender('')).toBeUndefined();
    expect(normalizePickerGender(null)).toBeUndefined();
    expect(normalizePickerGender('unknown')).toBeUndefined();
  });

  it('exports the schema enum', () => {
    expect([...PICKER_GENDERS]).toEqual(['male', 'female', 'other']);
  });
});
