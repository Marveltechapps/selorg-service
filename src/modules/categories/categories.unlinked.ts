import mongoose from 'mongoose';
import { Category } from './categories.model';
import { Product } from '../products/products.model';

/**
 * Products imported without a stored `subcategoryId` are placed by `hierarchyCode`.
 * Hierarchy codes are NOT unique across the catalog (the same code can sit on a vegetable
 * and a dry-fruit subcategory), so a plain `hierarchyCode $in` match listed such products
 * under every category sharing the code. This resolver gives each of them exactly one home.
 */

type Oid = mongoose.Types.ObjectId;

interface CategoryRow {
  _id: Oid;
  level?: number;
  parentId?: Oid | null;
  hierarchyCodes?: string[];
}

interface ProductRow {
  _id: Oid;
  name?: string;
  hierarchyCode?: string;
  categoryId?: Oid | null;
  subcategoryId?: Oid | null;
}

export interface UnlinkedPlacement {
  /** L2 subcategory id → unlinked product ids it owns. */
  bySubcategory: Map<string, Oid[]>;
  /** L1 category id → unlinked product ids owned at category level only (code sits on the L1 doc). */
  byTopCategory: Map<string, Oid[]>;
}

const CACHE_TTL_MS = 60_000;
let cache: { at: number; value: Promise<UnlinkedPlacement> } | null = null;

const NAME_STOPWORDS = new Set(['pcs', 'pc', 'kg', 'gm', 'gms', 'ml', 'ltr', 'pack', 'multipack', 'approx', 'each', 'bundle', 'pouch']);

function nameTokens(name: string | undefined): Set<string> {
  const words = String(name || '').toLowerCase().match(/[a-z]{3,}/g) || [];
  return new Set(words.filter((w) => !NAME_STOPWORDS.has(w)));
}

function push(map: Map<string, Oid[]>, key: string, id: Oid) {
  const list = map.get(key);
  if (list) list.push(id);
  else map.set(key, [id]);
}

async function compute(): Promise<UnlinkedPlacement> {
  const categories = (await Category.find({ isActive: true }).select('_id level parentId hierarchyCodes').lean()) as CategoryRow[];
  const byId = new Map(categories.map((c) => [String(c._id), c]));

  // code → owning L2 ids (L3 leaves roll up to their L2) and → owning L1 ids.
  const subOwners = new Map<string, Set<string>>();
  const topOwners = new Map<string, Set<string>>();
  for (const c of categories) {
    let l2: CategoryRow | undefined;
    if (c.level === 2) l2 = c;
    else if (c.level === 3 && c.parentId) l2 = byId.get(String(c.parentId));
    for (const raw of c.hierarchyCodes || []) {
      const code = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
      if (!code) continue;
      if (l2?.level === 2) {
        if (!subOwners.has(code)) subOwners.set(code, new Set());
        subOwners.get(code)!.add(String(l2._id));
      } else if (c.level === 1 || !c.parentId) {
        if (!topOwners.has(code)) topOwners.set(code, new Set());
        topOwners.get(code)!.add(String(c._id));
      }
    }
  }

  const missingSub = { $or: [{ subcategoryId: null }, { subcategoryId: { $exists: false } }] };
  const unlinked = (await Product.find({ classification: 'Style', isActive: true, hierarchyCode: { $nin: [null, ''] }, ...missingSub })
    .select('_id name hierarchyCode categoryId')
    .lean()) as ProductRow[];

  const ambiguousCodes = [...new Set(unlinked.map((p) => String(p.hierarchyCode).trim().toUpperCase().replace(/\s+/g, '')))].filter((code) => (subOwners.get(code)?.size || 0) > 1);
  const siblings = ambiguousCodes.length
    ? ((await Product.find({ classification: 'Style', isActive: true, hierarchyCode: { $in: ambiguousCodes }, subcategoryId: { $ne: null } })
      .select('name hierarchyCode subcategoryId')
      .lean()) as ProductRow[])
    : [];
  const siblingsByCode = new Map<string, ProductRow[]>();
  for (const s of siblings) {
    const code = String(s.hierarchyCode).trim().toUpperCase().replace(/\s+/g, "");
    const list = siblingsByCode.get(code);
    if (list) list.push(s);
    else siblingsByCode.set(code, [s]);
  }

  const bySubcategory = new Map<string, Oid[]>();
  const byTopCategory = new Map<string, Oid[]>();

  for (const p of unlinked) {
    const code = String(p.hierarchyCode).trim().toUpperCase().replace(/\s+/g, "");
    let candidates = [...(subOwners.get(code) || [])];
    // A stored categoryId is never overridden: only its own subcategories may claim the product.
    if (p.categoryId) {
      candidates = candidates.filter((id) => String(byId.get(id)?.parentId) === String(p.categoryId));
    }

    if (candidates.length === 0) {
      if (p.categoryId) continue;
      const tops = [...(topOwners.get(code) || [])].sort();
      if (tops.length > 0) push(byTopCategory, tops[0]!, p._id);
      continue;
    }

    let owner = candidates[0]!;
    if (candidates.length > 1) {
      const tokens = nameTokens(p.name);
      const scored = candidates.map((id) => {
        const linked = (siblingsByCode.get(code) || []).filter((s) => String(s.subcategoryId) === id);
        const nameHits = linked.filter((s) => [...nameTokens(s.name)].some((t) => tokens.has(t))).length;
        return { id, linked: linked.length, nameHits };
      });
      // Where most same-code products already live wins; a tie goes to the one sharing the name.
      scored.sort((a, b) => b.linked - a.linked || b.nameHits - a.nameHits || a.id.localeCompare(b.id));
      owner = scored[0]!.id;
    }
    push(bySubcategory, owner, p._id);
  }

  return { bySubcategory, byTopCategory };
}

export function resolveUnlinkedPlacement(): Promise<UnlinkedPlacement> {
  const now = Date.now();
  if (!cache || now - cache.at > CACHE_TTL_MS) {
    const value = compute();
    cache = { at: now, value };
    value.catch(() => {
      if (cache?.value === value) cache = null;
    });
  }
  return cache.value;
}

export async function unlinkedIdsForSubcategories(subIds: unknown[]): Promise<Oid[]> {
  const { bySubcategory } = await resolveUnlinkedPlacement();
  return subIds.flatMap((id) => bySubcategory.get(String(id)) || []);
}

export async function unlinkedIdsForTopCategories(topIds: unknown[]): Promise<Oid[]> {
  const { byTopCategory } = await resolveUnlinkedPlacement();
  return topIds.flatMap((id) => byTopCategory.get(String(id)) || []);
}
