import { Banner } from '../banners/banners.model';
import { Category } from '../categories/categories.model';
import { HomeConfig, HomeSectionDefinition, HomeSection, LifestyleItem, PromoBlock } from './home.models';

// ── Home payload ──────────────────────────────────────────────────────────────

export async function getHomePayload(userId?: string) {
  const shared = await buildSharedHomePayload();
  return { ...shared, defaultAddress: null };
}

async function buildSharedHomePayload() {
  let config = (await HomeConfig.findOne({ key: 'main' }).lean()) as any;
  if (!config) {
    config = { key: 'main', searchPlaceholder: 'Search for products', deliveryTypeLabel: 'Delivery', categorySectionTitle: 'Shop by Category' };
  }

  let definitions = await HomeSectionDefinition.find().sort({ order: 1 }).lean();

  if (definitions.length === 0) {
    const banners = await Banner.find({ isActive: true }).select('_id slot').lean();
    const heroBanners = banners.filter((b) => b.slot === 'hero').map((b) => b._id);
    const midBanners = banners.filter((b) => (b.slot as string) === 'mid' || (b.slot as string) === 'banner_sub').map((b) => b._id);
    definitions = [{ key: 'categories', label: 'Shop by Category', type: 'super_category', order: 1 } as any];
    if (heroBanners.length > 0) definitions.unshift({ key: 'hero_banner', label: 'Featured Offers', type: 'banner_main', order: 0, bannerIds: heroBanners } as any);
    if (midBanners.length > 0) definitions.push({ key: 'mid_banner', label: 'Recommended for You', type: 'banner_sub', order: 2, bannerIds: midBanners } as any);
    // Product carousel fallbacks — resolved at request time via getSectionProducts
    definitions.push({ key: 'deals', label: 'Best Sellers', type: null, order: 3 } as any);
    definitions.push({ key: 'new_deals', label: 'New Arrivals', type: null, order: 4 } as any);
  }

  const topCategories = await Category.find({ isActive: true, parentId: { $in: [null, undefined] } }).sort({ order: 1 }).lean();
  const heroBanners = await Banner.find({ slot: 'hero', isActive: true }).sort({ order: 1 }).lean();
  const lifestyleItems = await LifestyleItem.find({ isActive: true }).sort({ order: 1 }).lean();
  const promoBlocks = await PromoBlock.find({ isActive: true }).sort({ order: 1 }).lean();

  const sections: Record<string, unknown> = {};
  for (const def of definitions) {
    const d = def as any;
    if (d.type === 'super_category' || d.key === 'categories') {
      sections[d.key] = topCategories;
    } else if (d.type === 'banner_main' || d.key === 'hero_banner') {
      sections[d.key] = heroBanners;
    } else if (d.type === 'lifestyle' || d.key === 'lifestyle') {
      sections[d.key] = lifestyleItems;
    } else if (d.type === 'banner_sub' || d.type === 'banner') {
      const ids = Array.isArray(d.bannerIds) && d.bannerIds.length > 0 ? d.bannerIds : (d.bannerId ? [d.bannerId] : []);
      if (ids.length > 0) {
        sections[d.key] = await Banner.find({ _id: { $in: ids }, isActive: true }).sort({ order: 1 }).lean();
      }
    }
  }

  // If no product carousel sections exist (type null or 'collections'), inject defaults
  // so the home page always shows real products even when CMS hasn't been configured yet.
  const hasProductSection = (definitions as any[]).some(
    (d) => d.type === null || d.type === 'collections',
  );
  if (!hasProductSection) {
    const maxOrder = (definitions as any[]).reduce(
      (m: number, d: any) => Math.max(m, typeof d.order === 'number' ? d.order : 0),
      definitions.length,
    );
    (definitions as any[]).push(
      { key: 'deals', label: 'Best Sellers', type: null, order: maxOrder + 1 },
      { key: 'new_deals', label: 'New Arrivals', type: null, order: maxOrder + 2 },
    );
  }

  return {
    config: {
      searchPlaceholder: config.searchPlaceholder || 'Search products',
      deliveryLabel: config.deliveryLabel || '10-min delivery',
      categorySectionTitle: config.categorySectionTitle || 'Shop by Category',
      trendingSearches: config.trendingSearches || [],
    },
    sectionDefinitions: definitions.map((d: any) => ({ key: d.key, label: d.label || d.key })),
    sections,
    promoBlocks,
  };
}

// ── Section definitions CRUD ──────────────────────────────────────────────────
export function listSectionDefinitions() {
  return HomeSectionDefinition.find().sort({ order: 1 }).lean();
}

export function getSectionDefinition(id: string) {
  return HomeSectionDefinition.findById(id).lean();
}

export async function createSectionDefinition(data: Partial<{ key: string; label: string; order: number; type: string }>) {
  return HomeSectionDefinition.create(data);
}

export async function updateSectionDefinition(id: string, data: Record<string, unknown>) {
  return HomeSectionDefinition.findByIdAndUpdate(id, data, { new: true }).lean();
}

export async function deleteSectionDefinition(id: string) {
  return HomeSectionDefinition.findByIdAndDelete(id);
}

export async function reorderSectionDefinitions(orderedIds: string[]) {
  const ops = orderedIds.map((id, index) => ({
    updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
  }));
  return HomeSectionDefinition.bulkWrite(ops as any[]);
}

// ── Home sections (product lists per section) ─────────────────────────────────
export function listHomeSections() {
  return HomeSection.find({ isActive: true }).sort({ order: 1 }).lean();
}

export function getHomeSection(id: string) {
  return HomeSection.findById(id).lean();
}

export async function createHomeSection(data: Record<string, unknown>) {
  return HomeSection.create(data);
}

export async function updateHomeSection(id: string, data: Record<string, unknown>) {
  return HomeSection.findByIdAndUpdate(id, data, { new: true }).lean();
}

export async function deleteHomeSection(id: string) {
  return HomeSection.findByIdAndDelete(id);
}

export async function reorderHomeSections(orderedIds: string[]) {
  const ops = orderedIds.map((id, index) => ({
    updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
  }));
  return HomeSection.bulkWrite(ops as any[]);
}

export async function updateSectionProducts(id: string, productIds: string[]) {
  return HomeSection.findByIdAndUpdate(id, { productIds }, { new: true }).lean();
}

// ── Home Config ───────────────────────────────────────────────────────────────
export async function getConfig() {
  const cfg = await HomeConfig.findOne({ key: 'main' }).lean();
  if (!cfg) return HomeConfig.create({ key: 'main' }).then((d) => d.toObject());
  return cfg;
}

export async function updateConfig(data: Record<string, unknown>) {
  return HomeConfig.findOneAndUpdate({ key: 'main' }, { $set: data }, { new: true, upsert: true }).lean();
}

export async function resetConfig() {
  await HomeConfig.findOneAndDelete({ key: 'main' });
  return HomeConfig.create({ key: 'main' });
}

// ── Lifestyle items ───────────────────────────────────────────────────────────
export function listLifestyleItems() {
  return LifestyleItem.find({ isActive: true }).sort({ order: 1 }).lean();
}

export async function createLifestyleItem(data: Record<string, unknown>) {
  return LifestyleItem.create(data);
}

export async function updateLifestyleItem(id: string, data: Record<string, unknown>) {
  return LifestyleItem.findByIdAndUpdate(id, data, { new: true }).lean();
}

export async function deleteLifestyleItem(id: string) {
  return LifestyleItem.findByIdAndDelete(id);
}

export async function reorderLifestyleItems(orderedIds: string[]) {
  const ops = orderedIds.map((id, index) => ({
    updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
  }));
  return LifestyleItem.bulkWrite(ops as any[]);
}

// ── Promo blocks ──────────────────────────────────────────────────────────────
export function listPromoBlocks() {
  return PromoBlock.find({ isActive: true }).sort({ order: 1 }).lean();
}

export async function createPromoBlock(data: Record<string, unknown>) {
  return PromoBlock.create(data);
}

export async function updatePromoBlock(id: string, data: Record<string, unknown>) {
  return PromoBlock.findByIdAndUpdate(id, data, { new: true }).lean();
}

export async function deletePromoBlock(id: string) {
  return PromoBlock.findByIdAndDelete(id);
}

export async function reorderPromoBlocks(orderedIds: string[]) {
  const ops = orderedIds.map((id, index) => ({
    updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
  }));
  return PromoBlock.bulkWrite(ops as any[]);
}
