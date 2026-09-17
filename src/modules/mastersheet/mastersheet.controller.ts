import { randomUUID } from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { AppError } from '../../utils/AppError';
import { isMetaRow, normalizeRow } from '../products/products.admin.controller';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
export const uploadMiddleware = upload.single('file');

export type SkippedRow = { row: number; ref: string; reason: string };
export type ErrorRow = { row: number; ref: string; error: string };

export type SheetResult = {
  totalRows: number;
  created: number;
  updated: number;
  skipped: number;
  skippedRows: SkippedRow[];
  errors: ErrorRow[];
};

export type SheetKey =
  | 'sku-master'
  | 'categories'
  | 'category-display-image'
  | 'banner-details'
  | 'home-page-content'
  | 'subcategories';

/* ── In-memory job store (buffer survives across /process-sheet calls) ── */
type Job = { sheets: Map<string, Record<string, unknown>[]>; createdAt: number };
const jobStore = new Map<string, Job>();

// Clean up jobs older than 15 min
setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, job] of jobStore) {
    if (job.createdAt < cutoff) jobStore.delete(id);
  }
}, 5 * 60 * 1000);

/* ── Helpers ─────────────────────────────────────────────────────────── */

function emptyResult(totalRows = 0): SheetResult {
  return { totalRows, created: 0, updated: 0, skipped: 0, skippedRows: [], errors: [] };
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function str(v: unknown): string {
  return v !== undefined && v !== null && v !== '' ? String(v).trim() : '';
}

function skip(result: SheetResult, row: number, ref: string, reason: string) {
  result.skipped++;
  result.skippedRows.push({ row, ref, reason });
}

/** Parse ALL sheets from an XLSX buffer → map of sheetName → rows */
async function parseAllSheets(buffer: Buffer): Promise<Map<string, Record<string, unknown>[]>> {
  const XLSX = await import('xlsx');
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const map = new Map<string, Record<string, unknown>[]>();
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name]!;
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
    const isBlankCell = (c: unknown) => c == null || String(c).trim() === '';
    const isBlankRow = (r: unknown[]) => (r ?? []).every(isBlankCell);
    const nonBlankCount = (r: unknown[]) => (r ?? []).filter((c) => !isBlankCell(c)).length;
    let headerIdx = 0;
    while (headerIdx < aoa.length && nonBlankCount(aoa[headerIdx] ?? []) < 2) {
      headerIdx++;
    }
    const headers = (aoa[headerIdx] ?? []).map((h) => String(h ?? '').trim());
    const rows: Record<string, unknown>[] = [];
    for (let r = headerIdx + 1; r < aoa.length; r++) {
      const rowArr = aoa[r] ?? [];
      if (isBlankRow(rowArr)) continue;
      const obj: Record<string, unknown> = {};
      headers.forEach((h, i) => { if (h) obj[h] = rowArr[i] ?? ''; });
      rows.push(obj);
    }
    map.set(name, rows);
  }
  return map;
}

/* ══════════════════════════════════════════════════════════════════════
   SHEET PROCESSORS
══════════════════════════════════════════════════════════════════════ */

async function processSkuMaster(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { Product } = await import('../products/products.model');
  const { WarehouseInventory } = await import('../products/store-inventory.model');
  const { WarehouseLocation } = await import('../warehouse/warehouse.models');
  const result = emptyResult(rows.length);

  const warehouseCache = new Map<string, string | null>();
  async function resolveWarehouseId(code: string): Promise<string | null> {
    const key = code.toUpperCase();
    if (warehouseCache.has(key)) return warehouseCache.get(key)!;
    const wh = await WarehouseLocation.findOne({ code: key }).select('_id').lean();
    const id = wh ? String(wh._id) : null;
    warehouseCache.set(key, id);
    return id;
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const sku = String(row['SKU Code'] ?? row.sku ?? row.SKU ?? '').trim();

    if (isMetaRow(sku)) {
      skip(result, i + 2, sku || '(empty)', `Metadata/header row — value: "${sku}"`);
      continue;
    }

    const name = String(row['SKU Name'] ?? row.name ?? row.Name ?? '').trim();
    if (!sku) {
      skip(result, i + 2, '(blank)', 'SKU Code is empty');
      continue;
    }
    if (!name) {
      result.errors.push({ row: i + 2, ref: sku, error: 'Missing SKU Name' });
      continue;
    }

    try {
      const payload = normalizeRow(row);
      if (payload.price === undefined || payload.price === null) payload.price = 0;

      let productId: string;
      const existing = await Product.findOne({ sku });
      if (existing) {
        await Product.updateOne({ sku }, { $set: payload });
        productId = String(existing._id);
        result.updated++;
      } else {
        const created = await Product.create({ ...payload, sku, name, status: 'active' });
        productId = String(created._id);
        result.created++;
      }

      const whCode = String(row['Warehouse Code'] ?? row.warehouse_code ?? '').trim();
      if (whCode) {
        const warehouseId = await resolveWarehouseId(whCode);
        if (warehouseId) {
          await WarehouseInventory.updateOne(
            { warehouseId, productId },
            { $setOnInsert: { warehouseId, productId, quantity: 0, reservedQty: 0, isAvailable: true, lowStockThreshold: 5 } },
            { upsert: true },
          );
        }
      }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: sku, error: (err as Error).message });
    }
  }
  return result;
}

async function processCategories(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { Category } = await import('../categories/categories.model');
  const { Product } = await import('../products/products.model');
  const result = emptyResult(rows.length);
  let currentL1Id: string | null = null;
  let currentL2Id: string | null = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const catName = str(row['Category']);
    const subCatName = str(row['Sub Category']);
    const productName = str(row['Products']);
    const hierarchyCode = str(row['Hierarchy Code']);

    // Header rows
    if (catName.toLowerCase() === 'category') {
      skip(result, i + 2, catName, 'Header row');
      continue;
    }

    if (!catName && !subCatName && !productName) continue;

    try {
      if (catName) {
        const slug = slugify(catName);
        const existing = await Category.findOne({ slug }).lean();
        if (existing) {
          await Category.updateOne({ slug }, { $set: { name: catName, level: 1, isActive: true } });
          currentL1Id = String(existing._id);
          result.updated++;
        } else {
          const created = await Category.create({ name: catName, slug, level: 1, parentId: null, isActive: true });
          currentL1Id = String(created._id);
          result.created++;
        }
        currentL2Id = null;
      } else if (subCatName) {
        if (!currentL1Id) {
          skip(result, i + 2, subCatName, 'Sub-category row but no parent category found above it');
          continue;
        }
        const slug = slugify(subCatName);
        const existing = await Category.findOne({ slug }).lean();
        if (existing) {
          await Category.updateOne({ slug }, { $set: { name: subCatName, level: 2, parentId: currentL1Id, isActive: true } });
          currentL2Id = String(existing._id);
          result.updated++;
        } else {
          const created = await Category.create({ name: subCatName, slug, level: 2, parentId: currentL1Id, isActive: true });
          currentL2Id = String(created._id);
          result.created++;
        }
      } else if (productName && hierarchyCode) {
        const escaped = productName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const setPayload: Record<string, unknown> = { hierarchyCode };
        if (currentL2Id) setPayload['subcategoryId'] = currentL2Id;
        if (currentL1Id) setPayload['categoryId'] = currentL1Id;
        const res = await Product.updateMany(
          { name: new RegExp(`^${escaped}(\\s|-|$)`, 'i') },
          { $set: setPayload },
        );
        if (res.matchedCount > 0) result.updated += res.matchedCount;
        else skip(result, i + 2, productName, `Product "${productName}" not found in DB — hierarchy code not applied`);
      } else if (productName && !hierarchyCode) {
        skip(result, i + 2, productName, 'Row has product name but missing Hierarchy Code');
      }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: catName || subCatName || productName, error: (err as Error).message });
    }
  }
  return result;
}

function normalizeCategoryTokens(name: string): string[] {
  const STOP = new Set(['and', 'the', 'of', 'a', 'category', 'mandi']);
  return name.toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOP.has(t))
    .map((t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t))
    .sort();
}

function normalizeCategoryKey(name: string): string {
  return normalizeCategoryTokens(name).join('');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp: number[] = Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = a[i - 1] === b[j - 1] ? prev : Math.min(prev, dp[j]!, dp[j - 1]!) + 1;
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

async function processCategoryDisplayImage(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { Category } = await import('../categories/categories.model');
  const result = emptyResult(rows.length);

  const catsByLevel = new Map<number, { _id: unknown; name: string; slug: string; key: string; tokens: Set<string> }[]>();
  async function candidates(level: number) {
    if (catsByLevel.has(level)) return catsByLevel.get(level)!;
    const list = await Category.find({ level }).select('_id name slug').lean();
    const mapped = list.map((c) => ({
      _id: c._id, name: c.name, slug: c.slug,
      key: normalizeCategoryKey(c.name),
      tokens: new Set(normalizeCategoryTokens(c.name)),
    }));
    catsByLevel.set(level, mapped);
    return mapped;
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const categoryName = str(row['Category Name']);
    const imageUrl = str(row['Display Image URL']);
    const levelStr = str(row['Category Level']);

    if (levelStr.toLowerCase() === 'category level') {
      skip(result, i + 2, categoryName || '(empty)', 'Header row');
      continue;
    }
    if (!categoryName && !imageUrl && !levelStr) continue;
    if (!categoryName) {
      skip(result, i + 2, '(blank)', 'Missing Category Name');
      continue;
    }
    if (!imageUrl) {
      skip(result, i + 2, categoryName, 'Missing Display Image URL');
      continue;
    }

    try {
      const level = levelStr.toLowerCase().includes('sub') ? 2 : 1;
      const targetTokens = normalizeCategoryTokens(categoryName);
      const targetKey = targetTokens.join('');
      const targetSet = new Set(targetTokens);
      const pool = await candidates(level);

      let match = pool.find((c) => c.key === targetKey) ?? null;
      if (!match && targetSet.size > 0) {
        let best: { c: typeof pool[number]; score: number } | null = null;
        for (const c of pool) {
          const inter = [...targetSet].filter((t) => c.tokens.has(t)).length;
          if (inter === 0) continue;
          const subsetTarget = inter === targetSet.size;
          const subsetCand = inter === c.tokens.size;
          if (subsetTarget || subsetCand) {
            const score = inter / Math.max(targetSet.size, c.tokens.size);
            if (!best || score > best.score) best = { c, score };
          }
        }
        if (best && best.score >= 0.5) match = best.c;
      }
      if (!match) {
        const maxDist = Math.max(3, Math.floor(targetKey.length / 6));
        let best: { c: typeof pool[number]; d: number } | null = null;
        for (const c of pool) {
          const d = levenshtein(targetKey, c.key);
          if (d <= maxDist && (!best || d < best.d)) best = { c, d };
        }
        match = best?.c ?? null;
      }

      if (match) {
        await Category.updateOne({ _id: match._id }, { $set: { imageUrl, cardImageUrl: imageUrl, thumbnailUrl: imageUrl } });
        result.updated++;
      } else {
        skip(result, i + 2, categoryName, `No level-${level} category matching "${categoryName}" found in DB`);
      }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: categoryName, error: (err as Error).message });
    }
  }
  return result;
}

async function processBannerDetails(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { Banner } = await import('../banners/banners.model');
  const result = emptyResult(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const bannerId = str(row['Banner ID']);
    const bannerUrl = str(row['Banner URL']);

    if (!bannerId || bannerId.toLowerCase() === 'banner id') {
      skip(result, i + 2, bannerId || '(blank)', bannerId.toLowerCase() === 'banner id' ? 'Header row' : 'Missing Banner ID');
      continue;
    }
    if (!bannerUrl) {
      skip(result, i + 2, bannerId, 'Missing Banner URL');
      continue;
    }

    const bannerType = str(row['Banner Type']).replace(/\s+/g, '').toLowerCase();
    const bannerName = str(row['Banner Name']);
    const bannerSize = str(row['Banner Size']);
    const extraName = str(row['Name']);
    const sections: { key: string; value: string }[] = [];
    for (let s = 1; s <= 8; s++) {
      const v = str(row[`Section ${s}`]);
      if (v) sections.push({ key: `section${s}`, value: v });
    }
    if (bannerSize) sections.push({ key: 'size', value: bannerSize });
    if (extraName) sections.push({ key: 'name', value: extraName });

    try {
      const payload = {
        bannerId, bannerImageUrl: bannerUrl, imageUrl: bannerUrl,
        bannerType: bannerType || 'clickable', title: bannerName,
        slot: 'mid' as const, presentationMode: 'single' as const,
        isNavigable: bannerType !== 'static', isActive: true,
        inputKeyValuePairs: sections,
      };
      const existing = await Banner.findOne({ bannerId }).lean();
      if (existing) { await Banner.updateOne({ bannerId }, { $set: payload }); result.updated++; }
      else { await Banner.create(payload); result.created++; }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: bannerId, error: (err as Error).message });
    }
  }
  return result;
}

async function processHomePageContent(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { HomeSection } = await import('../home/home.models');
  const { Banner } = await import('../banners/banners.model');
  const { Product } = await import('../products/products.model');
  const result = emptyResult(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const sectionType = str(row['Section Type']);
    const sectionName = str(row['Section Name']);

    if (!sectionType || sectionType.toLowerCase() === 'section type' || sectionType.toLowerCase() === 'homepage') {
      skip(result, i + 2, sectionType || '(blank)', sectionType.toLowerCase() === 'section type' ? 'Header row' : sectionType.toLowerCase() === 'homepage' ? 'Sheet title row — not a data row' : 'Missing Section Type');
      continue;
    }
    if (!sectionName) {
      skip(result, i + 2, sectionType, 'Missing Section Name');
      continue;
    }

    const requiredDetails = str(row['Required Details']);
    const videoLink = str(row['video link']);

    const sectionTypeLower = sectionType.toLowerCase();
    const isHeroSection = sectionTypeLower.includes('hero');

    try {
      const bannerIds: unknown[] = [];
      const importedBannerCodes: string[] = [];
      if (requiredDetails) {
        for (const ref of requiredDetails.split(/[,\n\r]+/).map((r) => r.trim()).filter(Boolean)) {
          if (/^Ban-/i.test(ref)) {
            const normRef = ref.replace(/^Ban-0*/i, 'Ban-').replace(/^Ban-(\d)$/, 'Ban-00$1').replace(/^Ban-(\d\d)$/, 'Ban-0$1');
            const candidates = [ref, normRef];
            importedBannerCodes.push(ref);
            const banner = await Banner.findOne({ bannerId: { $in: candidates } }).select('_id').lean();
            if (banner) {
              bannerIds.push(banner._id);
              if (isHeroSection) {
                await Banner.updateOne({ _id: banner._id }, { $set: { slot: 'hero' } });
              }
            }
          }
        }
      }

      if (isHeroSection && sectionName && /^https?:\/\//i.test(sectionName)) {
        const heroBannerId = `Ban-hero-${slugify(sectionType).slice(0, 20)}`;
        const existing = await Banner.findOne({ bannerId: heroBannerId }).lean();
        const heroPayload = {
          bannerId: heroBannerId, bannerImageUrl: sectionName, imageUrl: sectionName,
          bannerType: 'clickable', title: sectionType,
          slot: 'hero' as const, presentationMode: 'single' as const,
          isNavigable: true, isActive: true,
        };
        if (existing) await Banner.updateOne({ bannerId: heroBannerId }, { $set: heroPayload });
        else {
          const created = await Banner.create(heroPayload);
          bannerIds.push(created._id);
        }
      }

      const productIds: unknown[] = [];
      const importedSkus: string[] = [];
      if (requiredDetails) {
        const skuRefs = requiredDetails.split(/[,\n\r]+/).map((r) => r.trim()).filter((r) => /^S\d+$/i.test(r));
        if (skuRefs.length > 0) {
          importedSkus.push(...skuRefs);
          const products = await Product.find({ sku: { $in: skuRefs } }).select('_id sku').lean();
          const bySku = new Map(products.map((p) => [String(p.sku), p._id]));
          for (const sku of skuRefs) {
            const id = bySku.get(sku);
            if (id) productIds.push(id);
          }
        }
      }

      const sectionKey = `${slugify(sectionType)}_${slugify(sectionName || 'section')}`.replace(/_{2,}/g, '_');
      const payload = {
        sectionKey, title: sectionName || sectionType,
        sectionType: sectionType.toLowerCase().replace(/\s+/g, '_'),
        isActive: true, videoUrl: videoLink || '', bannerIds, productIds,
        importedBannerCodes, importedSkus, rawDetail: requiredDetails || null,
      };
      const existing = await HomeSection.findOne({ sectionKey }).lean();
      if (existing) { await HomeSection.updateOne({ sectionKey }, { $set: payload }); result.updated++; }
      else { await HomeSection.create(payload); result.created++; }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: sectionType || sectionName, error: (err as Error).message });
    }
  }
  return result;
}

async function processSubcategories(rows: Record<string, unknown>[]): Promise<SheetResult> {
  const { Banner } = await import('../banners/banners.model');
  const { Category } = await import('../categories/categories.model');
  const result = emptyResult(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const bannerId = str(row['Banner ID']);

    if (!bannerId || bannerId.toLowerCase() === 'banner id') {
      skip(result, i + 2, bannerId || '(blank)', bannerId.toLowerCase() === 'banner id' ? 'Header row' : 'Missing Banner ID');
      continue;
    }

    const bannerUrl = str(row['Sub-Category Banner URL']);
    const bannerName = str(row['Sub-Category Banner Name']);

    if (!bannerUrl) {
      skip(result, i + 2, bannerId, 'Missing Sub-Category Banner URL');
      continue;
    }

    const videoUrl = str(row[' video'] ?? row['video'] ?? '');
    const youtubeUrl = str(row[' youtube video link'] ?? row['youtube video link'] ?? '');
    const sections: { key: string; value: string }[] = [];
    for (let s = 2; s <= 8; s++) {
      const v = str(row[`Section ${s}`]);
      if (v) sections.push({ key: `section${s}`, value: v });
    }

    try {
      const bannerPayload = {
        bannerId, bannerImageUrl: bannerUrl, imageUrl: bannerUrl, title: bannerName,
        videoUrl: videoUrl || undefined, slot: 'category' as const,
        presentationMode: 'single' as const, isNavigable: true, isActive: true,
        inputKeyValuePairs: sections,
      };
      const existingBanner = await Banner.findOne({ bannerId }).lean();
      if (existingBanner) await Banner.updateOne({ bannerId }, { $set: bannerPayload });
      else await Banner.create(bannerPayload);

      if (bannerName) {
        const safeName = bannerName.replace(/\s*\(.*?\)/g, '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const catRes = await Category.updateOne(
          { name: new RegExp(`^${safeName}`, 'i'), level: 2 },
          { $set: { bannerImage: bannerUrl || undefined, bannerVideo: videoUrl || undefined, youtubeUrl: youtubeUrl || undefined } },
        );
        if (catRes.matchedCount > 0) result.updated++;
        else {
          result.created++;
        }
      } else {
        result.created++;
      }
    } catch (err) {
      result.errors.push({ row: i + 2, ref: bannerId, error: (err as Error).message });
    }
  }
  return result;
}

/* ══════════════════════════════════════════════════════════════════════
   STEP 1: PREPARE UPLOAD — upload file once, store parsed sheets
══════════════════════════════════════════════════════════════════════ */

export async function prepareUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.file) throw AppError.badRequest('No file uploaded');
    const ext = req.file.originalname.split('.').pop()?.toLowerCase();
    if (!['xlsx', 'xls'].includes(ext ?? '')) throw AppError.badRequest('Only .xlsx and .xls files are supported');

    const sheets = await parseAllSheets(req.file.buffer);
    const jobId = randomUUID();
    jobStore.set(jobId, { sheets, createdAt: Date.now() });

    const sheetsFound = [...sheets.keys()];
    const sheetRowCounts: Record<string, number> = {};
    for (const [name, rows] of sheets) {
      sheetRowCounts[name] = rows.length;
    }

    res.status(200).json({ success: true, data: { jobId, sheetsFound, sheetRowCounts } });
  } catch (err) { next(err); }
}

/* ══════════════════════════════════════════════════════════════════════
   STEP 2: PROCESS ONE SHEET — called once per sheet from the frontend
══════════════════════════════════════════════════════════════════════ */

const SHEET_NAME_MAP: Record<SheetKey, string> = {
  'sku-master': 'SKU Master',
  'categories': 'Categories',
  'category-display-image': 'Category Display Image',
  'banner-details': 'Banner Details',
  'home-page-content': 'Home Page Content',
  'subcategories': 'Subcategories',
};

export async function processSheetByJob(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { jobId } = req.query as { jobId: string };
    const sheetKey = req.params['sheet'] as SheetKey;

    if (!jobId) throw AppError.badRequest('Missing jobId query parameter');
    const job = jobStore.get(jobId);
    if (!job) throw AppError.badRequest('Job not found or expired — please re-upload the file');

    const sheetName = SHEET_NAME_MAP[sheetKey];
    if (!sheetName) throw AppError.badRequest(`Unknown sheet key: ${sheetKey}`);

    const rows = job.sheets.get(sheetName) ?? [];

    let result: SheetResult;
    switch (sheetKey) {
      case 'sku-master':            result = await processSkuMaster(rows); break;
      case 'categories':            result = await processCategories(rows); break;
      case 'category-display-image': result = await processCategoryDisplayImage(rows); break;
      case 'banner-details':        result = await processBannerDetails(rows); break;
      case 'home-page-content':     result = await processHomePageContent(rows); break;
      case 'subcategories':         result = await processSubcategories(rows); break;
      default: throw AppError.badRequest(`Unknown sheet: ${sheetKey}`);
    }

    res.status(200).json({ success: true, data: result });
  } catch (err) { next(err); }
}

/* ══════════════════════════════════════════════════════════════════════
   TEMPLATE DOWNLOAD — single file with all sheets
══════════════════════════════════════════════════════════════════════ */

export async function downloadAllTemplate(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ExcelJS = await import('exceljs');
    const wb = new ExcelJS.Workbook();

    function addSheet(name: string, headers: string[], hints: string[], sample: (string | number)[]) {
      const ws = wb.addWorksheet(name);
      headers.forEach((h, idx) => { ws.getColumn(idx + 1).width = Math.max(h.length + 4, 18); });
      const hRow = ws.addRow(headers);
      hRow.height = 22;
      hRow.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
        cell.alignment = { vertical: 'middle' };
      });
      const hintRow = ws.addRow(hints);
      hintRow.height = 16;
      hintRow.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
        cell.font = { color: { argb: 'FF6B7280' }, size: 9, italic: true };
        cell.alignment = { vertical: 'middle' };
      });
      const sRow = ws.addRow(sample);
      sRow.height = 18;
      sRow.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEFCE8' } };
        cell.font = { color: { argb: 'FF374151' }, size: 10 };
      });
      ws.views = [{ state: 'frozen', ySplit: 2 }];
    }

    const SKU_HEADERS = [
      'SKU Code','SKU Name','Priority','SKU Classification','SKU Sub-Classification',
      'SKU Source','Similar Products','Primary Vendor','Brand Code','Mfg SKU Code',
      'Size','SKU UOM','Colour','Material','Weight(kg)','Height(cm)','Length(cm)',
      'Width(cm)','Cube','Primary UPC/EAN','Country Of Origin','Hierarchy Code',
      'MSRP/MRP','Sale Price','Base Cost','HSN Code','Tax %','SGST %','CGST %',
      'IGST %','Cess %','SGST Amount (₹)','CGST Amount (₹)','IGST Amount (₹)',
      'Cess Amount (₹)','Price incl. GST (₹)','About','Nutrition','Origin of Place',
      'Health Benefits','Shipping & Returns','SKU Rotation','Rotate By',
      'Receiving Validation Code','Picking Instructions','Shipping Instructions',
      'Threshold Alert Required','Threshold Qty','Shipping Charges','Handling Charges',
      'Is ARS Applicable?','Follow Style','ARS Calculation Method','Fixed Stock',
      'Model Stock','SKUimgURL','Image URL 2','Image URL 3','Image URL 4','Image URL 5',
      'Search Keywords','Order Limit Type','Min Qty Per Order','Max Qty Per Order',
      'Max Weight Per Order','Cart Limit Per Order','Max Order Value','Max Cart Qty',
      'Max Cart Weight','Allow Mixed Pack','Restriction Type','Warehouse Code',
    ];
    const SKU_HINTS = SKU_HEADERS.map((h) =>
      ['SKU Code','SKU Name','Brand Code','SKU UOM','Country Of Origin','Hierarchy Code','MSRP/MRP','Sale Price','Base Cost','HSN Code','Tax %'].includes(h)
        ? 'Mandatory' : 'Optional',
    );
    const SKU_SAMPLE: (string | number)[] = [
      'S10','Papaya - 5 pcs',1,'Style','Organic','','','','Selorg','',
      '5 pcs','EACH','','',0,0,0,0,0,'','India','A01',
      59,49,34.5,'08072000',5,'','','','','','','','','',
      'Soft tropical fruit rich in digestive enzymes','High in vitamin C','Procured from India','Improves digestion','',
      '','','','','','No',0,0,0,'No','','',0,0,
      'https://cdn.selorg.com/img.webp','','','','',
      'papaya,fruit,fresh','Quantity',1,4,'N/A','Yes','N/A',4,'N/A','Yes','Qty','',
    ];
    addSheet('SKU Master', SKU_HEADERS, SKU_HINTS, SKU_SAMPLE);

    addSheet(
      'Categories',
      ['Category','Sub Category','Products','Hierarchy Code'],
      ['Top-level category','Sub-category name','Product name in this sub-category','e.g. A01'],
      ['Fruits','','',''],
    );

    addSheet(
      'Category Display Image',
      ['Category Level','Category Name','Display Image URL','Hierarchy Code Ref'],
      ['Category / Sub Category','e.g. Fruits','https://cdn…/image.webp','Optional ref'],
      ['Category','Fruits','https://cdn.selorg.com/fruits.webp',''],
    );

    addSheet(
      'Banner Details',
      ['Banner ID','Banner URL','Banner Type','Banner Name','Banner Size','Name','Section 1','Section 2','Section 3','Section 4','Section 5','Section 6','Section 7','Section 8'],
      ['e.g. Ban-001','https://cdn…/img.webp','clickable / static','Display name','198 H-355 w (Medium)','Optional','Ref','','','','','','',''],
      ['Ban-001','https://cdn.selorg.com/banner.webp','clickable','Native Fruits Promo','198 H-355 w (Medium)','','Ban-002','','','','','','',''],
    );

    addSheet(
      'Home Page Content',
      ['Section Type','Section Name','Required Details','video link'],
      ['e.g. Hero Video','Label or URL','Banner ID or link','https://youtube.com/…'],
      ['hero section banner','https://cdn.selorg.com/hero.webp','Ban-051',''],
    );

    addSheet(
      'Subcategories',
      ['Banner ID','Sub-Category Banner URL','Sub-Category Banner Name',' video',' youtube video link','Section 2','Section 3','Section 4','Section 5','Section 6','Section 7','Section 8'],
      ['e.g. Ban-001','https://cdn…/img.webp','Sub-category name','https://cdn…/video.mp4','https://youtube.com/…','','','','','','',''],
      ['Ban-001','https://cdn.selorg.com/native-fruits.webp','Native Fruits','https://cdn.selorg.com/native.mp4','https://youtube.com/shorts/xxx','','','','','','',''],
    );

    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="selorg_mastersheet_template.xlsx"');
    res.send(buf);
  } catch (err) { next(err); }
}

/* ══════════════════════════════════════════════════════════════════════
   HISTORY — save after all sheets done, fetch for the history panel
══════════════════════════════════════════════════════════════════════ */

const SHEET_LABELS: Record<SheetKey, string> = {
  'sku-master': 'SKU Master',
  'categories': 'Categories',
  'category-display-image': 'Category Display Image',
  'banner-details': 'Banner Details',
  'home-page-content': 'Home Page Content',
  'subcategories': 'Subcategories',
};

interface SaveHistoryBody {
  fileName: string;
  sheets: {
    sheetKey: SheetKey;
    totalRows: number;
    created: number;
    updated: number;
    skipped: number;
    errorCount: number;
  }[];
}

export async function saveHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { MastersheetHistory } = await import('./mastersheet-history.model');
    const body = req.body as SaveHistoryBody;

    const totalCreated  = body.sheets.reduce((s, r) => s + (r.created  ?? 0), 0);
    const totalUpdated  = body.sheets.reduce((s, r) => s + (r.updated  ?? 0), 0);
    const totalSkipped  = body.sheets.reduce((s, r) => s + (r.skipped  ?? 0), 0);
    const totalErrors   = body.sheets.reduce((s, r) => s + (r.errorCount ?? 0), 0);

    await MastersheetHistory.create({
      uploadedAt: new Date(),
      uploadedById:    req.user?.userId   ?? '',
      uploadedByName:  req.user?.name     ?? 'Admin',
      uploadedByEmail: req.user?.email    ?? '',
      fileName: body.fileName ?? 'mastersheet.xlsx',
      sheetsProcessed: body.sheets.length,
      totalCreated, totalUpdated, totalSkipped, totalErrors,
      sheets: body.sheets.map((s) => ({
        sheetKey:   s.sheetKey,
        label:      SHEET_LABELS[s.sheetKey] ?? s.sheetKey,
        totalRows:  s.totalRows,
        created:    s.created,
        updated:    s.updated,
        skipped:    s.skipped,
        errorCount: s.errorCount,
      })),
    });

    res.status(201).json({ success: true, data: { saved: true } });
  } catch (err) { next(err); }
}

export async function getHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { MastersheetHistory } = await import('./mastersheet-history.model');
    const limit = Math.min(Number(req.query['limit'] ?? 20), 50);

    const records = await MastersheetHistory.find()
      .sort({ uploadedAt: -1 })
      .limit(limit)
      .lean();

    res.status(200).json({ success: true, data: records });
  } catch (err) { next(err); }
}
