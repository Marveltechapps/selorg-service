/**
 * Sodakku-only master sheet adaptation.
 * Selorg uploads never call these helpers.
 */
import { getBrand } from '../../config/brand';

export function isSodakkuMastersheet(): boolean {
  return getBrand().id === 'sodakku';
}

export function normalizeSheetKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '');
}

export function hasSheet(
  sheets: Map<string, Record<string, unknown>[]>,
  expectedName: string,
): boolean {
  const want = normalizeSheetKey(expectedName);
  for (const name of sheets.keys()) {
    if (normalizeSheetKey(name) === want) return true;
  }
  return false;
}

function cell(row: Record<string, unknown>, ...names: string[]): string {
  const keys = Object.keys(row);
  for (const name of names) {
    const want = name.trim().toLowerCase();
    const found = keys.find((k) => k.trim().toLowerCase() === want);
    if (found !== undefined) {
      const value = row[found];
      return value !== undefined && value !== null ? String(value).trim() : '';
    }
  }
  return '';
}

function sheetRows(
  sheets: Map<string, Record<string, unknown>[]>,
  expectedName: string,
): Record<string, unknown>[] {
  const want = normalizeSheetKey(expectedName);
  for (const [name, rows] of sheets) {
    if (normalizeSheetKey(name) === want) return rows;
  }
  return [];
}

const SELORG_HOST = /(^|\.)selorg\.com$/i;

export function findSodakkuSelorgReferences(
  sheets: Map<string, Record<string, unknown>[]>,
): string[] {
  const hits: string[] = [];
  for (const [sheetName, rows] of sheets) {
    for (let i = 0; i < rows.length; i++) {
      for (const value of Object.values(rows[i] ?? {})) {
        const text = String(value ?? '').trim();
        if (!text) continue;
        if (/selorg\.com/i.test(text) || /\bselorg\b/i.test(text)) {
          hits.push(`${sheetName} row ${i + 2}: ${text.slice(0, 80)}`);
          if (hits.length >= 8) return hits;
          continue;
        }
        try {
          if (/^https?:\/\//i.test(text) && SELORG_HOST.test(new URL(text).hostname)) {
            hits.push(`${sheetName} row ${i + 2}: ${text.slice(0, 80)}`);
            if (hits.length >= 8) return hits;
          }
        } catch {
          /* not a URL */
        }
      }
    }
  }
  return hits;
}

/** Build the missing Subcategories tab from Banner Details subcategory artwork. */
export function synthesizeSodakkuSubcategories(
  sheets: Map<string, Record<string, unknown>[]>,
): Record<string, unknown>[] {
  const banners = sheetRows(sheets, 'Banner Details');
  const rows: Record<string, unknown>[] = [];
  for (const row of banners) {
    const bannerId = cell(row, 'Banner ID', 'Banner Id');
    const bannerUrl = cell(row, 'Banner URL', 'Banner Url', 'Image URL');
    const bannerName = cell(row, 'Banner Name', 'Name');
    if (!bannerId || !/^https?:\/\//i.test(bannerUrl)) continue;
    if (!/\/subcategory\//i.test(bannerUrl) && !/sub.?categor/i.test(bannerName)) continue;
    rows.push({
      'Banner ID': bannerId,
      'Sub-Category Banner URL': bannerUrl,
      'Sub-Category Banner Name': bannerName.replace(/[-_]+/g, ' ').trim() || bannerId,
    });
  }
  return rows;
}

/** Add home promo rows when the Sodakku home sheet does not already reference those banners. */
export function synthesizeSodakkuHomeBannerRows(
  sheets: Map<string, Record<string, unknown>[]>,
): Record<string, unknown>[] {
  const home = sheetRows(sheets, 'Home Page Content');
  const mentioned = new Set<string>();
  for (const row of home) {
    const text = `${cell(row, 'Required Details')} ${cell(row, 'Section Name')} ${cell(row, 'Banner ID')}`;
    for (const match of text.matchAll(/\b(?:SOD-)?BAN-?\d+\b/gi)) {
      mentioned.add(match[0].toUpperCase());
    }
  }
  const rows: Record<string, unknown>[] = [];
  for (const row of sheetRows(sheets, 'Banner Details')) {
    const bannerId = cell(row, 'Banner ID', 'Banner Id');
    const bannerUrl = cell(row, 'Banner URL', 'Banner Url');
    const bannerName = cell(row, 'Banner Name', 'Name');
    if (!bannerId || !/\/banner_images\/home\//i.test(bannerUrl)) continue;
    if (mentioned.has(bannerId.toUpperCase())) continue;
    rows.push({
      'Section Type': 'Banner',
      'Section Name': bannerName || bannerId,
      'Required Details': bannerId,
      'video link': '',
    });
  }
  return rows;
}

function setCell(row: Record<string, unknown>, name: string, value: string): void {
  const keys = Object.keys(row);
  const want = name.trim().toLowerCase();
  const found = keys.find((k) => k.trim().toLowerCase() === want);
  row[found ?? name] = value;
}

/**
 * Fill a blank SKU Name from Hierarchy Code / Size when the rest of the row is present.
 * Whitespace-only names (common in exported workbooks) are treated as blank.
 */
export function repairSodakkuSkuNames(
  sheets: Map<string, Record<string, unknown>[]>,
): string[] {
  const notes: string[] = [];
  const rows = sheetRows(sheets, 'SKU Master');
  for (const row of rows) {
    const sku = cell(row, 'SKU Code', 'sku', 'SKU');
    const name = cell(row, 'SKU Name', 'name', 'Name');
    if (!sku || name) continue;
    const hierarchy = cell(row, 'Hierarchy Code', 'hierarchyCode');
    const leaf = hierarchy.split('|').map((part) => part.trim()).filter(Boolean).pop() ?? '';
    if (!leaf) continue;
    const size = cell(row, 'Size', 'size');
    const repaired = size && !leaf.toLowerCase().includes(size.toLowerCase()) ? `${leaf} - ${size}` : leaf;
    setCell(row, 'SKU Name', repaired);
    notes.push(`${sku} → ${repaired}`);
  }
  return notes;
}

export function adaptSodakkuMastersheet(
  sheets: Map<string, Record<string, unknown>[]>,
  headers: Map<string, string[]>,
): string[] {
  const notes: string[] = [];
  const repaired = repairSodakkuSkuNames(sheets);
  if (repaired.length) {
    notes.push(`Filled blank SKU Name from hierarchy (${repaired.length}): ${repaired.slice(0, 8).join(', ')}`);
  }
  if (!hasSheet(sheets, 'Subcategories')) {
    const rows = synthesizeSodakkuSubcategories(sheets);
    sheets.set('Subcategories', rows);
    headers.set('Subcategories', [
      'Banner ID',
      'Sub-Category Banner URL',
      'Sub-Category Banner Name',
    ]);
    notes.push(`Added Subcategories from Banner Details (${rows.length} rows)`);
  }

  const extraHome = synthesizeSodakkuHomeBannerRows(sheets);
  if (extraHome.length) {
    const homeName =
      [...sheets.keys()].find((name) => normalizeSheetKey(name) === 'homepagecontent') ||
      'Home Page Content';
    sheets.set(homeName, [...(sheets.get(homeName) ?? []), ...extraHome]);
    notes.push(`Added Home Page Content rows for unused home banners (${extraHome.length})`);
  }
  return notes;
}

/** Sodakku SKU codes use more than one prefix: "S524", "K17506", "S3397-1". */
export function isSodakkuSkuCode(value: string): boolean {
  return /^(?:[A-Z]|SKU[-_]?)\d+(?:-\d+)?$/i.test(value.trim());
}

export function isSodakkuBannerCode(value: string): boolean {
  return /^(?:SOD-)?BAN-?\s*\d+/i.test(value.trim());
}
