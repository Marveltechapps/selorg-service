import type { NextFunction, Request, Response } from 'express';
import { processSheetByJob } from './mastersheet.controller';

type Doc = Record<string, any>;

const mockDb: { categories: Doc[]; products: Doc[]; job: Doc | null } = { categories: [], products: [], job: null };

function mockQuery<T>(value: T) {
  const query = { select: () => query, lean: async () => value };
  return query;
}

function mockMatches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, want]) => {
    if (key === '$or') return (want as Doc[]).some((part) => mockMatches(doc, part));
    if (want instanceof RegExp) return want.test(String(doc[key] ?? ''));
    return String(doc[key] ?? null) === String(want);
  });
}

function mockUpdate(doc: Doc | undefined, update: Doc): void {
  if (!doc) return;
  Object.assign(doc, update.$set);
  for (const [key, value] of Object.entries(update.$addToSet ?? {})) {
    doc[key] = [...new Set([...(doc[key] ?? []), value])];
  }
}

jest.mock('../categories/categories.model', () => ({
  Category: {
    findOne: (filter: Doc) => mockQuery(mockDb.categories.find((c) => mockMatches(c, filter)) ?? null),
    updateOne: async (filter: Doc, update: Doc) => mockUpdate(mockDb.categories.find((c) => mockMatches(c, filter)), update),
    countDocuments: async (filter: Doc) => mockDb.categories.filter((c) => mockMatches(c, filter)).length,
    create: async (doc: Doc) => {
      if (mockDb.categories.some((c) => c.slug === doc.slug)) throw new Error(`duplicate slug ${doc.slug}`);
      const created = { _id: `new-${doc.slug}`, ...doc };
      mockDb.categories.push(created);
      return created;
    },
  },
}));

jest.mock('../products/products.model', () => ({
  Product: {
    find: (filter: Doc) => mockQuery(mockDb.products.filter((p) => mockMatches(p, filter))),
    updateOne: async (filter: Doc, update: Doc) => mockUpdate(mockDb.products.find((p) => mockMatches(p, filter)), update),
    updateMany: async (filter: Doc, update: Doc) => {
      const hits = mockDb.products.filter((p) => mockMatches(p, filter));
      hits.forEach((p) => mockUpdate(p, update));
      return { matchedCount: hits.length };
    },
  },
}));

jest.mock('./mastersheet-job.model', () => ({
  MastersheetJob: { findOne: () => ({ lean: async () => mockDb.job }), findOneAndUpdate: async () => undefined },
}));

jest.mock('./mastersheet-version.model', () => ({ MastersheetVersion: { updateOne: async () => undefined } }));

jest.mock('./sodakku-mastersheet', () => ({
  ...jest.requireActual('./sodakku-mastersheet'),
  isSodakkuMastersheet: () => true,
}));

const row = (values: Doc): Doc => ({ Category: '', 'Sub Category': '', Products: '', 'Hierarchy Code': '', ...values });

async function importCategories(jobId: string, rows: Doc[]): Promise<Doc> {
  const sheetOutcomes: Doc = { 'sku-master': { ok: true } };
  mockDb.job = {
    jobId, versionId: 'v1', fileName: 'sheet.xlsx', sheets: { Categories: rows }, headers: {}, sheetOutcomes, status: 'ready',
  };
  const res = { status: () => res, json: () => res } as unknown as Response;
  let failure: unknown;
  const next: NextFunction = (err) => { failure = err; };
  await processSheetByJob({ params: { sheet: 'categories' }, query: { jobId } } as unknown as Request, res, next);
  if (failure) throw failure;
  return sheetOutcomes.categories.result;
}

describe('Categories import (Sodakku)', () => {
  beforeEach(() => {
    mockDb.categories = [
      { _id: 'soft', name: 'Soft Drinks', slug: 'soft-drinks', level: 2, parentId: 'soft', isActive: true },
    ];
    mockDb.products = [
      { _id: 'p1', name: 'Fanta - 1L', hierarchyCode: '', categoryId: 'soft', subcategoryId: 'soft', isActive: true },
      { _id: 'p2', name: 'Mustard Seeds', hierarchyCode: 'Groceries and Kitchen|Whole Spices|Mustard Seeds', categoryId: null, isActive: true },
    ];
  });

  const rows = [
    row({ Category: 'Soft Drinks', __excelRow: 565 }),
    row({ 'Sub Category': 'Soft Drinks', __excelRow: 566 }),
    row({ Products: 'Fanta', 'Hierarchy Code': 'A1', __excelRow: 567 }),
    row({ Products: 'Frooti Mango Drink', 'Hierarchy Code': 'A2', __excelRow: 573 }),
    row({ Category: 'Groceries & Kitchen', __excelRow: 600 }),
    row({ 'Sub Category': 'Whole Spices', __excelRow: 601 }),
    row({ Products: 'Mustard', 'Hierarchy Code': 'A3', __excelRow: 602 }),
  ];

  it('restores a main category that had become its own parent, and stays stable on re-import', async () => {
    for (const jobId of ['first', 'second']) {
      const result = await importCategories(jobId, rows);
      expect(result.errors).toEqual([]);
      expect(mockDb.categories).toHaveLength(4);
      expect(mockDb.categories.find((c) => c._id === 'soft')).toMatchObject({ level: 1, parentId: null });
      expect(mockDb.categories.find((c) => c.slug === 'soft-drinks-sub')).toMatchObject({ level: 2, parentId: 'soft' });
      expect(mockDb.products[0]).toMatchObject({ categoryId: 'soft', subcategoryId: 'new-soft-drinks-sub' });
    }
  });

  it('saves the sheet order, and a partial sheet leaves it alone', async () => {
    const orderOf = (slug: string) => mockDb.categories.find((c) => c.slug === slug)?.order;
    await importCategories('order', [
      row({ Category: 'Fruits' }),
      row({ 'Sub Category': 'Berries' }),
      row({ 'Sub Category': 'Bananas' }),
      row({ Category: 'Soft Drinks' }),
      row({ Category: 'Water' }),
    ]);
    expect(['fruits', 'soft-drinks', 'water'].map(orderOf)).toEqual([1, 2, 3]);
    expect(['berries', 'bananas'].map(orderOf)).toEqual([1, 2]);

    await importCategories('partial', [row({ Category: 'Water' })]);
    expect(orderOf('water')).toBe(3);
  });

  it('links a differently named SKU and reports only the line with no SKU', async () => {
    const result = await importCategories('third', rows);
    expect(mockDb.products[1]).toMatchObject({
      categoryId: 'new-groceries-kitchen', subcategoryId: 'new-whole-spices', hierarchyCode: 'A3',
    });
    expect(result.skippedRows).toEqual([
      expect.objectContaining({ row: 573, ref: 'Frooti Mango Drink', reason: expect.stringContaining('No SKU in SKU Master') }),
    ]);
  });
});
