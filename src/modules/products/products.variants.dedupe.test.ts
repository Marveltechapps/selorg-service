import { dedupeCatalogPacks, dedupeVariantRows, mapEmbeddedVariants } from './products.variants';

describe('variant size dedupe', () => {
  it('collapses Style and Variant copies of the same pack and keeps each price', () => {
    const packs = dedupeCatalogPacks(
      [
        { _id: 's100', name: 'Coconut Oil - 100ml', classification: 'Style', size: '100ml', price: 29 },
        { _id: 's200', name: 'Coconut Oil - 200ml', classification: 'Style', size: '200 ml', price: 79 },
        { _id: 's500', name: 'Coconut Oil - 500ml', classification: 'Style', size: '500ml', price: 159 },
        { _id: 's1', name: 'Coconut Oil - 1L', classification: 'Style', size: '1 L', price: 319 },
        { _id: 'v200', name: 'Coconut Oil - 200ml', classification: 'Variant', size: '200ml', price: 79 },
        { _id: 'v500', name: 'Coconut Oil - 500ml', classification: 'Variant', size: '500 ml', price: 159 },
        { _id: 'v1', name: 'Coconut Oil - 1L', classification: 'Variant', size: '1 litre', price: 319 },
      ],
      's100',
    );

    expect(packs.map(p => [String(p._id), p.price])).toEqual([
      ['s100', 29],
      ['s200', 79],
      ['s500', 159],
      ['s1', 319],
    ]);
  });

  it('prefers a priced Style row over an unpriced Variant with the same size', () => {
    const packs = dedupeCatalogPacks([
      { _id: 'v', classification: 'Variant', size: '500g', price: 0 },
      { _id: 's', classification: 'Style', size: '500 g', price: 99 },
    ]);
    expect(String(packs[0]._id)).toBe('s');
    expect(packs[0].price).toBe(99);
  });

  it('dedupes embedded variant rows without dropping distinct sizes', () => {
    const rows = mapEmbeddedVariants({
      _id: 'parent',
      name: 'Toor Dal',
      price: 40,
      mrp: 50,
      variants: [
        { _id: 'a', size: '500g', price: 40, originalPrice: 50 },
        { _id: 'b', size: '1 kg', price: 75, originalPrice: 90 },
        { _id: 'a2', size: '500 g', price: 40, originalPrice: 50 },
        { size: '2 pcs', price: 30, originalPrice: 30 },
      ],
    });

    expect(rows.map(r => [r.size, r.price])).toEqual([
      ['500g', 40],
      ['1 kg', 75],
      ['2 pcs', 30],
    ]);
  });

  it('keeps the opened container when pouch and bottle share a volume and a price', () => {
    const packs = [
      { _id: 'p100', size: '100ml Pouch', price: 29, classification: 'Style' },
      { _id: 'p250', size: '250ml Pouch', price: 79, classification: 'Style' },
      { _id: 'p500', size: '500ml Pouch', price: 159, classification: 'Style' },
      { _id: 'p1', size: '1 Ltr Pouch', price: 319, classification: 'Style' },
      { _id: 'b250', size: '250ml Bottle', price: 79, classification: 'Style' },
      { _id: 'b500', size: '500ml Bottle', price: 159, classification: 'Style' },
      { _id: 'b1', size: '1 Ltr Bottle', price: 319, classification: 'Style' },
    ];
    expect(dedupeCatalogPacks(packs, 'p100').map((p) => String(p._id))).toEqual(['p100', 'p250', 'p500', 'p1']);
    expect(dedupeCatalogPacks(packs, 'b500').map((p) => [String(p._id), p.price])).toEqual([
      ['p100', 29],
      ['b250', 79],
      ['b500', 159],
      ['b1', 319],
    ]);
  });

  it('keeps the opened variant id when two API rows share a size', () => {
    const rows = dedupeVariantRows(
      [
        { id: 'other', productId: 'other', size: '1 L', price: 10, originalPrice: 12 },
        { id: 'opened', productId: 'opened', size: '1L', price: 319, originalPrice: 349 },
      ],
      'opened',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('opened');
    expect(rows[0].price).toBe(319);
  });
});
