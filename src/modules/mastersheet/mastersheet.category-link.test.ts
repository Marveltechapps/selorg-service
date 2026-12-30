import {
  normalizeCategoryKey,
  placeUnlinkedSkus,
  subcategorySlug,
  type CategorySheetLine,
} from './mastersheet.category-link';

function line(row: number, topName: string, subName: string, productName: string): CategorySheetLine {
  return { row, productName, hierarchyCode: `A${row}`, topId: `top:${topName}`, topName, subId: `sub:${subName}`, subName };
}

const lines = [
  line(1, 'Groceries & Kitchen', 'Whole Spices', 'Mustard'),
  line(2, 'Groceries & Kitchen', 'Whole Spices', 'Corriander Seeds'),
  line(3, 'Groceries & Kitchen', 'Dals & Pulses', 'Black Channa'),
  line(4, 'Tea & Breakfast', 'Egg', 'White Egg'),
  line(5, 'Dairy Products', 'Milk Products', 'Milk'),
  line(6, 'Dairy Products', 'Value-Added Dairy & Protein Products', 'Cheese'),
  line(7, 'Dairy Products', 'Value-Added Dairy & Protein Products', 'Cheese Slice'),
  line(8, 'Milk Drink Mix', 'Milk Drink Mix', 'Boost (Jar)'),
  line(9, 'Milk Drink Mix', 'Milk Drink Mix', 'Boost (Pouch)'),
  line(10, 'Biscuits & Cookies', 'Biscuits & Cookies', '50-50 Biscuit'),
  line(11, 'Biscuits & Cookies', 'Biscuits & Cookies', '20-20 Biscuit'),
  line(12, 'Millet Mandi', 'Raw Millets', 'Pearl Millet / Kambu'),
];

function place(name: string, hierarchyPath = '') {
  const [placement] = placeUnlinkedSkus([{ id: 'sku', name, hierarchyPath }], lines);
  return placement && { top: placement.topId, sub: placement.subId, row: placement.line?.row ?? null };
}

describe('placeUnlinkedSkus', () => {
  it('uses the SKU Master path despite "&"/"and" and plural differences', () => {
    expect(place('Mustard Seeds', 'Groceries and Kitchen|Whole Spices|Mustard Seeds')).toEqual({
      top: 'top:Groceries & Kitchen', sub: 'sub:Whole Spices', row: 1,
    });
    expect(place('White Eggs', 'Tea and Breakfast|Eggs|White Eggs')).toEqual({
      top: 'top:Tea & Breakfast', sub: 'sub:Egg', row: 4,
    });
    expect(place('Pearl Millet (Kambu)', 'Millets Mandi|Raw Millets|Pearl Millet (Kambu)')).toEqual({
      top: 'top:Millet Mandi', sub: 'sub:Raw Millets', row: 12,
    });
  });

  it('still places a SKU whose sheet line cannot be identified', () => {
    expect(place('Gingelly Oil', 'Groceries and Kitchen|Whole Spices|Gingelly Oil')).toEqual({
      top: 'top:Groceries & Kitchen', sub: 'sub:Whole Spices', row: null,
    });
  });

  it('takes the subcategory from the best line when the path names only the main category', () => {
    const sub = 'sub:Value-Added Dairy & Protein Products';
    expect(place('Cheese Slices', 'Dairy Products|Cheese Slices')).toEqual({ top: 'top:Dairy Products', sub, row: 7 });
    expect(place('Cheese (Block)', 'Dairy Products|Cheese (Block)')).toEqual({ top: 'top:Dairy Products', sub, row: 6 });
  });

  it('matches a SKU without a path only on its whole name', () => {
    expect(place('Boost(pouch)')?.row).toBe(9);
    expect(place('50-50 Buiscuit')?.row).toBe(10);
    expect(place('20-20 Buiscuit')?.row).toBe(11);
    expect(place('Cheese Popcorn')).toBeUndefined();
    expect(place('Unknown Gadget')).toBeUndefined();
  });
});

describe('category keys and slugs', () => {
  it('ignores "&", plurals and word order', () => {
    expect(normalizeCategoryKey('Herbs Mix')).toBe(normalizeCategoryKey('Herb Mix'));
    expect(normalizeCategoryKey('Salt, Sugar & Jaggery')).toBe(normalizeCategoryKey('Salt Sugar and Jaggery'));
  });

  it('gives a subcategory its own slug when a main category owns the name', () => {
    expect(subcategorySlug('soft-drinks', true)).toBe('soft-drinks-sub');
    expect(subcategorySlug('honey', false)).toBe('honey');
  });
});
