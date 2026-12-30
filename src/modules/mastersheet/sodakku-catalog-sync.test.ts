import { coversLiveCatalog, sheetCategoryKeys, sheetSkuCodes, unpricedSkuCodes } from './sodakku-catalog-sync';

describe('Sodakku catalog sync', () => {
  it('reads SKU codes and ignores the template rows', () => {
    const rows = [
      { 'SKU Code': 'Mandatory' },
      { 'SKU Code': 'Not Null, Unique' },
      { 'SKU Code': ' S3397 ' },
      { 'SKU Code': 'K17506' },
      { 'SKU Code': 'K17506' },
      { 'SKU Code': '' },
    ];
    expect(sheetSkuCodes(rows)).toEqual(['S3397', 'K17506']);
  });

  it('finds rows without a usable sale price', () => {
    const rows = [
      { 'SKU Code': 'Mandatory', 'Sale Price': 'Number' },
      { 'SKU Code': 'S1', 'Sale Price': '39' },
      { 'SKU Code': 'S2', 'Sale Price': 4.45 },
      { 'SKU Code': 'K1', 'Sale Price': '' },
      { 'SKU Code': 'K2', 'Sale Price': 0 },
      { 'SKU Code': 'K3' },
    ];
    expect(unpricedSkuCodes(rows)).toEqual(['K1', 'K2', 'K3']);
  });

  it('collects categories and subcategories by a punctuation-insensitive key', () => {
    const keys = sheetCategoryKeys([{ Category: 'Tea & Breakfast' }, { 'Sub Category': 'Salt, Sugar & Jaggery' }, { Products: 'Papaya' }]);
    expect([...keys]).toEqual(['tea-breakfast', 'salt-sugar-jaggery']);
  });

  it('refuses to treat a partial sheet as the full catalog', () => {
    const live = ['S1', 'S2', 'S3', 'S4'];
    expect(coversLiveCatalog(live, ['S1', 'S2', 'S3'])).toBe(true);
    expect(coversLiveCatalog(live, ['S1'])).toBe(false);
    expect(coversLiveCatalog(live, ['S8', 'S9', 'S10', 'S11'])).toBe(false);
    expect(coversLiveCatalog(live, [])).toBe(false);
    expect(coversLiveCatalog([], ['S1'])).toBe(true);
  });
});
