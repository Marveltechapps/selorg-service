/**
 * Places SKUs that the exact "Products" name match on the Categories tab could not link.
 * Pure functions only: the controller owns every database read and write.
 */

/** A product line read from the Categories tab, with the category documents it sits under. */
export interface CategorySheetLine {
  row: number;
  productName: string;
  hierarchyCode: string;
  topId: string;
  topName: string;
  subId: string | null;
  subName: string;
}

export interface UnlinkedSku {
  id: string;
  name: string;
  /** SKU Master "Hierarchy Code", a path such as "Groceries and Kitchen|Honey|Regular Honey". */
  hierarchyPath: string;
}

export interface SkuPlacement {
  skuId: string;
  topId: string;
  subId: string | null;
  /** The Categories line this SKU belongs to, when one could be identified. */
  line: CategorySheetLine | null;
}

const CATEGORY_STOPWORDS = new Set(['and', 'the', 'of', 'a', 'category', 'mandi']);
const PRODUCT_STOPWORDS = new Set(['and', 'the', 'of', 'a']);

function tokens(name: string, stopwords: Set<string>): string[] {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !stopwords.has(t))
    .map((t) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t));
}

/** Order- and plural-insensitive key: "Millets Mandi" and "Millet Mandi" share one. */
export function normalizeCategoryKey(name: string): string {
  return tokens(name, CATEGORY_STOPWORDS).sort().join('');
}

function productTokens(name: string): string[] {
  return tokens(name.replace(/\s+[-–—]\s+\d.*$/, ''), PRODUCT_STOPWORDS);
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** Allows one typo in longer words only ("Biscuit" / "Buiscuit"); short words must be identical. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  return Math.min(a.length, b.length) >= 4 && Math.max(a.length, b.length) >= 5 && withinOneEdit(a, b);
}

/**
 * 0 when some word of the sheet line is absent from the SKU name, otherwise the share of the
 * SKU name the line covers. 1 means every word matched.
 */
function lineCoverage(line: string[], sku: string[]): number {
  if (!line.length || line.length > sku.length) return 0;
  const remaining = [...sku];
  for (const word of line) {
    const at = remaining.findIndex((candidate) => sameWord(word, candidate));
    if (at < 0) return 0;
    remaining.splice(at, 1);
  }
  return line.length / sku.length;
}

/** Best line for a SKU, or null when nothing matches or two different lines tie. */
function bestLine(sku: UnlinkedSku, lines: CategorySheetLine[], minCoverage: number): CategorySheetLine | null {
  const skuTokens = productTokens(sku.name);
  let best: CategorySheetLine | null = null;
  let bestScore = 0;
  let tied = false;
  for (const line of lines) {
    const score = lineCoverage(productTokens(line.productName), skuTokens);
    if (score === 0 || score < minCoverage) continue;
    if (score > bestScore) {
      best = line;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }
  return tied ? null : best;
}

/** Lines under the category named by the SKU path. The last segment is the product itself. */
function linesForPath(path: string, lines: CategorySheetLine[]): { scoped: CategorySheetLine[]; subKnown: boolean } {
  const keys = path.split('|').map((part) => part.trim()).filter(Boolean).slice(0, -1).map(normalizeCategoryKey);
  const inTop = lines.filter((line) => keys.includes(normalizeCategoryKey(line.topName)));
  const pool = inTop.length ? inTop : lines;
  const inSub = pool.filter((line) => line.subId && keys.includes(normalizeCategoryKey(line.subName)));
  if (new Set(inSub.map((line) => line.subId)).size === 1) return { scoped: inSub, subKnown: true };
  return { scoped: inTop, subKnown: false };
}

/**
 * The SKU path decides the category. A SKU without a path is placed only when its whole name
 * matches one sheet line, so an unknown product is left unlinked instead of being guessed.
 */
export function placeUnlinkedSkus(skus: UnlinkedSku[], lines: CategorySheetLine[]): SkuPlacement[] {
  const placements: SkuPlacement[] = [];
  for (const sku of skus) {
    if (sku.hierarchyPath.includes('|')) {
      const { scoped, subKnown } = linesForPath(sku.hierarchyPath, lines);
      const first = scoped[0];
      if (first) {
        const line = bestLine(sku, scoped, 0);
        placements.push({
          skuId: sku.id,
          topId: first.topId,
          subId: subKnown ? first.subId : (line?.subId ?? null),
          line,
        });
        continue;
      }
    }
    const line = bestLine(sku, lines, 1);
    if (line) placements.push({ skuId: sku.id, topId: line.topId, subId: line.subId, line });
  }
  return placements;
}

/**
 * Category slugs are unique across levels. A subcategory named like a main category needs its
 * own slug, or both rows resolve to one document that ends up as its own parent.
 */
export function subcategorySlug(baseSlug: string, slugBelongsToMainCategory: boolean): string {
  return slugBelongsToMainCategory ? `${baseSlug}-sub` : baseSlug;
}
