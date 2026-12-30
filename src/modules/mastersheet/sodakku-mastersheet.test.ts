import {
  adaptSodakkuMastersheet,
  findSodakkuSelorgReferences,
  isSodakkuBannerCode,
  isSodakkuSkuCode,
  repairSodakkuSkuNames,
  synthesizeSodakkuHomeBannerRows,
  synthesizeSodakkuSubcategories,
} from './sodakku-mastersheet';

describe('Sodakku master sheet adaptation', () => {
  it('accepts Sodakku and Ban banner codes', () => {
    expect(isSodakkuBannerCode('SOD-BAN-01')).toBe(true);
    expect(isSodakkuBannerCode('BAN-131')).toBe(true);
    expect(isSodakkuBannerCode('Fruits')).toBe(false);
  });

  it('accepts every SKU prefix used in the sheet, but not banner codes or names', () => {
    for (const code of ['S524', 'K17506', 'S3397-1', 'SKU-12']) expect(isSodakkuSkuCode(code)).toBe(true);
    for (const other of ['BAN-131', 'Fruits', '']) expect(isSodakkuSkuCode(other)).toBe(false);
  });

  it('builds Subcategories from Banner Details subcategory artwork', () => {
    const sheets = new Map<string, Record<string, unknown>[]>([
      [
        'Banner Details',
        [
          {
            'Banner ID': 'BAN-123',
            'Banner URL': 'https://cdn.example.test/banner_images/subcategory/05-mango-varieties.webp',
            'Banner Name': 'mango-varieties',
          },
          {
            'Banner ID': 'BAN-131',
            'Banner URL': 'https://cdn.example.test/banner_images/home/01-first-order.webp',
            'Banner Name': 'first-order',
          },
        ],
      ],
    ]);
    expect(synthesizeSodakkuSubcategories(sheets)).toEqual([
      {
        'Banner ID': 'BAN-123',
        'Sub-Category Banner URL': 'https://cdn.example.test/banner_images/subcategory/05-mango-varieties.webp',
        'Sub-Category Banner Name': 'mango varieties',
      },
    ]);
  });

  it('adds unused home banners to Home Page Content', () => {
    const sheets = new Map<string, Record<string, unknown>[]>([
      ['Home Page Content', [{ 'Section Type': 'Categories', 'Section Name': 'Categories', 'Required Details': 'Fruits' }]],
      [
        'Banner Details',
        [
          {
            'Banner ID': 'BAN-131',
            'Banner URL': 'https://cdn.example.test/banner_images/home/01-first-order.webp',
            'Banner Name': 'first-order',
          },
        ],
      ],
    ]);
    expect(synthesizeSodakkuHomeBannerRows(sheets)).toEqual([
      {
        'Section Type': 'Banner',
        'Section Name': 'first-order',
        'Required Details': 'BAN-131',
        'video link': '',
      },
    ]);
  });

  it('rejects Selorg hosts in a Sodakku workbook', () => {
    const sheets = new Map<string, Record<string, unknown>[]>([
      ['SKU Master', [{ 'SKU Code': 'S1', 'SKU Name': 'Papaya', SKUimgURL: 'https://cdn.selorg.com/img.webp' }]],
    ]);
    expect(findSodakkuSelorgReferences(sheets).join('\n')).toMatch(/selorg\.com/);
  });

  it('fills a blank SKU Name from the hierarchy leaf', () => {
    const sheets = new Map<string, Record<string, unknown>[]>([
      [
        'SKU Master',
        [
          { 'SKU Code': 'S3453', 'SKU Name': ' ', 'Hierarchy Code': 'Fruits|Berries|Acai Berries', Size: '' },
          { 'SKU Code': 'S3824', 'SKU Name': ' ', 'Hierarchy Code': '' },
        ],
      ],
    ]);
    expect(repairSodakkuSkuNames(sheets)).toEqual(['S3453 → Acai Berries']);
    expect(sheets.get('SKU Master')?.[0]?.['SKU Name']).toBe('Acai Berries');
    expect(String(sheets.get('SKU Master')?.[1]?.['SKU Name'] ?? '').trim()).toBe('');
  });

  it('adapts a workbook that has no Subcategories tab', () => {
    const sheets = new Map<string, Record<string, unknown>[]>([
      ['Home Page Content', [{ 'Section Type': 'hero section banner', 'Required Details': 'SOD-BAN-01' }]],
      [
        'Banner Details',
        [
          {
            'Banner ID': 'BAN-123',
            'Banner URL': 'https://cdn.example.test/banner_images/subcategory/05-mango-varieties.webp',
            'Banner Name': 'mango-varieties',
          },
        ],
      ],
    ]);
    const headers = new Map<string, string[]>();
    const notes = adaptSodakkuMastersheet(sheets, headers);
    expect(notes[0]).toMatch(/Subcategories/);
    expect(sheets.get('Subcategories')).toHaveLength(1);
  });
});
