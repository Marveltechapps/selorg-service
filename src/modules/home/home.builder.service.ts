import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { uploadBufferToS3 } from '../../services/s3.service';
import { Banner } from '../banners/banners.model';
import { HomeSection, HomeSectionDefinition } from './home.models';
import { bannerImageFingerprint, isTestBanner } from '../../utils/testBanner';
import { brandBucketFallback } from '../../config/brand';
import { allowLocalUploadFallback, hasS3Credentials } from '../../config/s3-credentials';

const IMAGE_COMPONENTS = new Set(['Hero banner', 'Strip banner', 'Scroll banner', 'Promotional card', 'Content block', 'Image']);
const PURE_BANNER_COMPONENTS = new Set(['Hero banner', 'Strip banner', 'Scroll banner', 'Promotional card', 'Image']);
const LAYOUTS = new Set(['hero', 'strip', 'scroll', 'grid']);
const TEXT_COMPONENTS = new Set(['Announcement', 'Text']);

export interface BuilderSlide {
  id: string;
  title: string;
  imageUrl: string;
  link?: string;
}

export interface BuilderItem {
  id: string;
  title: string;
  imageUrl?: string;
  price?: number;
  mrp?: number;
}

export interface BuilderSection {
  id: string;
  key: string;
  section: string;
  component: string;
  boundContent: string;
  surface: 'Customer app + Web';
  author: string;
  order: number;
  updated: string;
  status: { label: string; tone: 'green' | 'grey' };
  imageUrl?: string;
  text?: string;
  link?: string;
  layout?: string;
  slides: BuilderSlide[];
  items: BuilderItem[];
  itemCount: number;
}

export interface BuilderInput {
  component: string;
  title?: string;
  imageUrl?: string;
  imageUrls?: string[];
  layout?: string;
  link?: string;
  text?: string;
  collectionId?: string;
  author?: string;
}

export interface BuilderCollectionOption {
  id: string;
  name: string;
}

function inferComponent(def: { component?: string; key?: string; type?: string | null }): string {
  if (def.component) return def.component;
  const key = String(def.key || '');
  if (key === 'hero_banner' || def.type === 'banner_main') return 'Hero banner';
  if (key.startsWith('scroll_') || /scroll/i.test(key)) return 'Scroll banner';
  if (key.startsWith('strip_')) return 'Strip banner';
  if (key.startsWith('promo_')) return 'Promotional card';
  if (key.startsWith('content_')) return 'Content block';
  if (key.startsWith('image_')) return 'Image';
  if (key.startsWith('announce_')) return 'Announcement';
  if (def.type === 'super_category') return 'Category carousel';
  if (def.type === 'tagline') return 'Text';
  if (def.type === 'collections') return 'Collection';
  if (def.type === 'lifestyle') return 'Content block';
  if (def.type === 'banner_sub' || def.type === 'banner') return 'Strip banner';
  return 'Product carousel';
}

function formatUpdated(value?: Date | string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function bannerImage(banner: { imageUrl?: string; bannerImageUrl?: string; thumbnailUrl?: string }): string {
  return String(banner.imageUrl || banner.bannerImageUrl || banner.thumbnailUrl || '').trim();
}

function uniqueKey(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
}

function imageList(input: BuilderInput): string[] {
  const many = Array.isArray(input.imageUrls) ? input.imageUrls : [];
  const single = input.imageUrl ? [input.imageUrl] : [];
  const urls = [...many, ...single].map((url) => String(url || '').trim()).filter(Boolean);
  return urls.filter((url, index) => urls.indexOf(url) === index);
}

function normalizeLayout(value: unknown, component: string): 'hero' | 'strip' | 'scroll' | 'grid' {
  const raw = String(value || '').trim();
  if (LAYOUTS.has(raw)) return raw as 'hero' | 'strip' | 'scroll' | 'grid';
  if (component === 'Hero banner') return 'hero';
  if (component === 'Scroll banner') return 'scroll';
  if (component === 'Promotional card') return 'grid';
  return 'strip';
}

async function createBanners(urls: string[], input: {
  title: string;
  link?: string;
  slot: 'hero' | 'small' | 'mid' | 'large' | 'info';
  presentationMode: 'single' | 'carousel';
  sectionCode: string;
}) {
  const created = [];
  for (let index = 0; index < urls.length; index += 1) {
    created.push(await createBanner({
      ...input,
      title: urls.length > 1 ? `${input.title} ${index + 1}` : input.title,
      imageUrl: urls[index]!,
    }));
  }
  return created;
}

async function nextOrder(): Promise<number> {
  const last = await HomeSectionDefinition.findOne().sort({ order: -1 }).select('order').lean();
  return (typeof last?.order === 'number' ? last.order : 0) + 1;
}

function specFor(component: string): {
  slot: 'hero' | 'small' | 'mid' | 'large' | 'info';
  presentationMode: 'single' | 'carousel';
  type: 'banner_main' | 'banner_sub';
  sharedKey?: string;
  keyPrefix?: string;
  defaultLabel: string;
} | null {
  switch (component) {
    case 'Hero banner':
      return { slot: 'hero', presentationMode: 'carousel', type: 'banner_main', sharedKey: 'hero_banner', defaultLabel: 'Featured Offers' };
    case 'Strip banner':
      return { slot: 'mid', presentationMode: 'single', type: 'banner_sub', keyPrefix: 'strip', defaultLabel: 'Strip banner' };
    case 'Scroll banner':
      return { slot: 'large', presentationMode: 'single', type: 'banner_sub', keyPrefix: 'scroll', defaultLabel: 'Scroll banner' };
    case 'Promotional card':
      return { slot: 'large', presentationMode: 'single', type: 'banner_sub', keyPrefix: 'promo', defaultLabel: 'Promotional card' };
    case 'Content block':
      return { slot: 'info', presentationMode: 'single', type: 'banner_sub', keyPrefix: 'content', defaultLabel: 'Content block' };
    case 'Image':
      return { slot: 'small', presentationMode: 'single', type: 'banner_sub', keyPrefix: 'image', defaultLabel: 'Image' };
    default:
      return null;
  }
}

async function loadBannerMap(definitions: Array<{ bannerIds?: unknown[]; bannerId?: unknown }>) {
  const ids = definitions.flatMap((def) => {
    const many = Array.isArray(def.bannerIds) ? def.bannerIds : [];
    return def.bannerId ? [...many, def.bannerId] : many;
  });
  if (!ids.length) return new Map<string, { _id: unknown; title?: string; imageUrl?: string; bannerImageUrl?: string; thumbnailUrl?: string; link?: string; isActive?: boolean }>();
  const banners = await Banner.find({ _id: { $in: ids } }).lean();
  return new Map(banners.map((banner) => [String(banner._id), banner]));
}

function toSection(
  def: {
    _id: unknown;
    key: string;
    label?: string;
    type?: string | null;
    order?: number;
    component?: string;
    author?: string;
    taglineText?: string;
    link?: string;
    layout?: string;
    isActive?: boolean;
    bannerIds?: unknown[];
    bannerId?: unknown;
    updatedAt?: Date;
  },
  banners: Map<string, { _id: unknown; title?: string; imageUrl?: string; bannerImageUrl?: string; thumbnailUrl?: string; link?: string; isActive?: boolean }>,
): BuilderSection {
  const component = inferComponent(def);
  const idList = [
    ...(Array.isArray(def.bannerIds) ? def.bannerIds : []),
    ...(def.bannerId ? [def.bannerId] : []),
  ].map(String);
  const seen = new Set<string>();
  const slides: BuilderSlide[] = [];
  for (const id of idList) {
    if (seen.has(id)) continue;
    seen.add(id);
    const banner = banners.get(id);
    if (!banner || banner.isActive === false) continue;
    const imageUrl = bannerImage(banner);
    if (!imageUrl && component !== 'Hero banner') continue;
    slides.push({
      id,
      title: banner.title || def.label || component,
      imageUrl,
      link: banner.link || '',
    });
  }

  const text = String(def.taglineText || '').trim();
  let boundContent = text || def.link || '';
  if (slides.length > 0) {
    boundContent = slides.length === 1 ? slides[0]!.title || '1 banner' : `${slides.length} banners`;
  } else if (component === 'Category carousel') {
    boundContent = boundContent || 'Live categories';
  } else if (component === 'Product carousel' || component === 'Collection') {
    boundContent = boundContent || def.label || component;
  } else if (!boundContent) {
    boundContent = 'Not bound yet';
  }

  const enabled = def.isActive !== false;
  return {
    id: String(def._id),
    key: def.key,
    section: def.label || component,
    component,
    boundContent,
    surface: 'Customer app + Web',
    author: def.author || 'Catalog',
    order: typeof def.order === 'number' ? def.order : 0,
    updated: formatUpdated(def.updatedAt),
    status: enabled ? { label: 'Enabled', tone: 'green' } : { label: 'Disabled', tone: 'grey' },
    imageUrl: slides.find((slide) => slide.imageUrl)?.imageUrl,
    text: text || undefined,
    link: def.link || slides.find((slide) => slide.link)?.link,
    layout: def.layout || undefined,
    slides,
    items: [],
    itemCount: slides.length,
  };
}

const PREVIEW_LIMIT = 36;

function toPreviewProduct(product: any, enrich: (doc: any) => any): BuilderItem {
  const enriched = enrich(product);
  const imageUrl = String(enriched.thumbnailUrl || enriched.cardImageUrl || enriched.imageUrl || '').trim();
  const price = typeof product.price === 'number' ? product.price : undefined;
  const mrp = typeof product.mrp === 'number' ? product.mrp : undefined;
  return {
    id: String(product._id),
    title: String(product.name || 'Product'),
    imageUrl: imageUrl || undefined,
    price,
    mrp,
  };
}

async function attachPreviewItems(
  sections: BuilderSection[],
  definitions: Array<{ _id: unknown; collectionId?: unknown; key?: string }>,
): Promise<BuilderSection[]> {
  const byId = new Map(definitions.map((def) => [String(def._id), def]));
  const needsCategories = sections.some((section) => section.component === 'Category carousel');
  const productKeys = sections
    .filter((section) => section.component === 'Product carousel' || section.component === 'Collection')
    .map((section) => section.key);
  const collectionIds = [
    ...new Set(
      sections
        .filter((section) => section.component === 'Collection')
        .map((section) => String(byId.get(section.id)?.collectionId || ''))
        .filter((id) => mongoose.Types.ObjectId.isValid(id)),
    ),
  ];

  if (!needsCategories && productKeys.length === 0 && collectionIds.length === 0) return sections;

  const { Product } = await import('../products/products.model');
  const { Category } = await import('../categories/categories.model');
  const { enrichCategory, enrichProduct } = await import('../../utils/mediaEnrichment');
  const { filterCatalogLabels } = await import('../../utils/catalogHygiene');
  const { dedupeTopCategoriesByFingerprint } = await import('../categories/categories.taxonomy');
  const { categoryDisplaySort } = await import('../categories/categories.sort');
  const { resolveCollectionProducts } = await import('../collections/collections.service');

  const [categoryRows, homeRows, collectionEntries] = await Promise.all([
    needsCategories
      ? Category.find({ isActive: true, parentId: { $in: [null, undefined] } })
          .sort(categoryDisplaySort())
          .select('name imageUrl cardImageUrl thumbnailUrl')
          .lean()
      : Promise.resolve([]),
    productKeys.length
      ? HomeSection.find({ sectionKey: { $in: productKeys } }).select('sectionKey productIds importedSkuCodes').lean()
      : Promise.resolve([]),
    Promise.all(
      collectionIds.map(async (id) => {
        const resolved = await resolveCollectionProducts(new mongoose.Types.ObjectId(id), { page: 1, limit: PREVIEW_LIMIT });
        return [id, resolved] as const;
      }),
    ),
  ]);

  const categories: BuilderItem[] = filterCatalogLabels(
    dedupeTopCategoriesByFingerprint(categoryRows as Array<{ name?: string }>),
  ).map((row: any) => {
    const enriched = enrichCategory(row);
    const imageUrl = String(enriched.cardImageUrl || enriched.thumbnailUrl || enriched.imageUrl || '').trim();
    return {
      id: String(row._id),
      title: String(row.name || 'Category'),
      imageUrl: imageUrl || undefined,
    };
  });

  const homeByKey = new Map((homeRows as any[]).map((row) => [String(row.sectionKey), row]));
  const skuFallbacks = (homeRows as any[]).filter((row) => !(row.productIds || []).length && (row.importedSkuCodes || []).length);
  const skuList = [...new Set(skuFallbacks.flatMap((row) => (row.importedSkuCodes as string[]).map(String)))];
  const skuDocs = skuList.length
    ? await Product.find({ sku: { $in: skuList }, isActive: true }).select('_id sku').lean()
    : [];
  const idBySku = new Map(skuDocs.map((product: any) => [String(product.sku), String(product._id)]));
  const idsFor = (row: any): string[] => {
    const bound = ((row?.productIds || []) as unknown[]).map(String).filter(Boolean);
    if (bound.length) return bound;
    return ((row?.importedSkuCodes || []) as unknown[])
      .map((sku) => idBySku.get(String(sku)))
      .filter((id): id is string => Boolean(id));
  };
  const productIdSet = new Set<string>();
  for (const row of homeRows as any[]) {
    for (const id of idsFor(row).slice(0, PREVIEW_LIMIT)) productIdSet.add(id);
  }
  const productDocs = productIdSet.size
    ? await Product.find({ _id: { $in: [...productIdSet] }, isActive: true })
        .select('name imageUrl thumbnailUrl cardImageUrl images price mrp')
        .lean()
    : [];
  const productById = new Map(productDocs.map((product: any) => [String(product._id), toPreviewProduct(product, enrichProduct)]));

  const collections = new Map(
    collectionEntries.map(([id, resolved]) => [
      id,
      {
        total: resolved.total,
        items: (resolved.products || []).map((product: any) => toPreviewProduct(product, enrichProduct)),
      },
    ]),
  );

  return sections.map((section) => {
    if (section.component === 'Category carousel') {
      return {
        ...section,
        items: categories,
        itemCount: categories.length,
        boundContent: categories.length ? `${categories.length} categories` : 'No categories',
      };
    }
    if (section.component === 'Collection') {
      const bucket = collections.get(String(byId.get(section.id)?.collectionId || ''));
      let items = bucket?.items || [];
      let count = bucket?.total ?? items.length;
      if (!items.length) {
        const ids = idsFor(homeByKey.get(section.key));
        items = ids
          .map((id) => productById.get(id))
          .filter((item): item is BuilderItem => Boolean(item))
          .slice(0, PREVIEW_LIMIT);
        count = ids.length || items.length;
      }
      return {
        ...section,
        items,
        itemCount: count,
        boundContent: count ? `${count} products` : section.boundContent,
      };
    }
    if (section.component === 'Product carousel') {
      const ids = idsFor(homeByKey.get(section.key));
      const items = ids
        .map((id) => productById.get(id))
        .filter((item): item is BuilderItem => Boolean(item))
        .slice(0, PREVIEW_LIMIT);
      const count = ids.length || items.length;
      return {
        ...section,
        items,
        itemCount: count,
        boundContent: count ? `${count} products` : 'No products bound',
      };
    }
    return section;
  });
}

/** Hide test uploads, and drop a later banner module whose images already appear above it. */
function omitDuplicateBannerModules(sections: BuilderSection[]): BuilderSection[] {
  const seen = new Set<string>();
  const kept: BuilderSection[] = [];
  for (const section of sections) {
    if (!IMAGE_COMPONENTS.has(section.component)) {
      kept.push(section);
      continue;
    }
    const slides = section.slides.filter((slide) => {
      if (isTestBanner({ title: slide.title, imageUrl: slide.imageUrl })) return false;
      const image = bannerImageFingerprint({ id: slide.id, imageUrl: slide.imageUrl });
      const id = `id:${slide.id}`;
      if ((image && seen.has(image)) || seen.has(id)) return false;
      if (image) seen.add(image);
      seen.add(id);
      return true;
    });
    const hadSlides = section.slides.length > 0;
    if (PURE_BANNER_COMPONENTS.has(section.component) && slides.length === 0) continue;
    if (hadSlides && slides.length === 0 && !section.text) continue;
    const imageUrl = slides.find((slide) => slide.imageUrl)?.imageUrl;
    kept.push({
      ...section,
      slides,
      imageUrl,
      itemCount: slides.length || section.itemCount,
      boundContent: slides.length === 1 ? slides[0]!.title || '1 banner' : slides.length > 1 ? `${slides.length} banners` : section.boundContent,
    });
  }
  return kept;
}

export async function listBuilderSections(): Promise<BuilderSection[]> {
  const definitions = await HomeSectionDefinition.find().sort({ order: 1, createdAt: 1 }).lean();
  const banners = await loadBannerMap(definitions);
  const sections = definitions.map((def) => toSection(def as any, banners));
  return omitDuplicateBannerModules(await attachPreviewItems(sections, definitions as any[]));
}

export async function listBuilderCollections(): Promise<BuilderCollectionOption[]> {
  const { Collection } = await import('../collections/collections.model');
  const rows = await Collection.find({ isActive: true }).sort({ name: 1 }).select('name').limit(200).lean();
  return rows.map((row) => ({ id: String(row._id), name: row.name }));
}

async function createBanner(input: {
  title: string;
  imageUrl: string;
  link?: string;
  slot: 'hero' | 'small' | 'mid' | 'large' | 'info';
  presentationMode: 'single' | 'carousel';
  sectionCode: string;
}) {
  const link = String(input.link || '').trim();
  return Banner.create({
    title: input.title,
    imageUrl: input.imageUrl,
    bannerImageUrl: input.imageUrl,
    thumbnailUrl: input.imageUrl,
    slot: input.slot,
    presentationMode: input.presentationMode,
    isActive: true,
    isNavigable: Boolean(link),
    link: link || undefined,
    redirectType: link ? 'url' : 'none',
    redirectValue: link,
    bannerType: 'home_builder',
    sectionCode: input.sectionCode,
    order: Date.now(),
  });
}

async function attachProducts(key: string, title: string, order: number) {
  const { Product } = await import('../products/products.model');
  const products = await Product.find({ isActive: true }).sort({ createdAt: -1 }).limit(PREVIEW_LIMIT).select('_id').lean();
  await HomeSection.findOneAndUpdate(
    { sectionKey: key },
    {
      $set: {
        sectionKey: key,
        title,
        productIds: products.map((product) => product._id),
        order,
        isActive: true,
        sectionType: 'products',
        maxItems: products.length || PREVIEW_LIMIT,
      },
    },
    { upsert: true, new: true },
  );
}

export async function createBuilderComponent(input: BuilderInput): Promise<BuilderSection> {
  const component = String(input.component || '').trim();
  const title = String(input.title || '').trim();
  const urls = imageList(input);
  const link = String(input.link || '').trim();
  const text = String(input.text || '').trim();
  const author = String(input.author || 'Admin').trim() || 'Admin';
  const imageSpec = specFor(component);
  const layout = imageSpec ? normalizeLayout(input.layout, component) : undefined;

  if (!imageSpec && !TEXT_COMPONENTS.has(component) && component !== 'Category carousel' && component !== 'Product carousel' && component !== 'Collection') {
    throw AppError.badRequest('Unknown home component');
  }
  if (IMAGE_COMPONENTS.has(component) && urls.length === 0) {
    throw AppError.badRequest('Upload a banner image');
  }
  if (TEXT_COMPONENTS.has(component) && !text && !title) {
    throw AppError.badRequest('Add the text that should appear on the home page');
  }

  if (imageSpec && layout === 'hero') {
    const key = 'hero_banner';
    const label = title || 'Featured Offers';
    let definition = await HomeSectionDefinition.findOne({ key });
    if (!definition) {
      definition = await HomeSectionDefinition.create({
        key,
        label,
        type: 'banner_main',
        order: 0,
        component: 'Hero banner',
        author,
        link,
        layout: 'hero',
        isActive: true,
        bannerIds: [],
        bannerSelectionMode: 'multiple',
        useCarousel: true,
      });
    }
    const banners = await createBanners(urls, {
      title: title || label,
      link,
      slot: 'hero',
      presentationMode: 'carousel',
      sectionCode: key,
    });
    definition.label = label;
    definition.component = 'Hero banner';
    definition.author = author;
    definition.isActive = true;
    definition.type = 'banner_main';
    definition.layout = 'hero';
    if (link) definition.link = link;
    definition.bannerIds = [...(definition.bannerIds || []), ...banners.map((banner) => banner._id)];
    definition.bannerSelectionMode = 'multiple';
    definition.useCarousel = true;
    await definition.save();
    const rows = await listBuilderSections();
    const row = rows.find((item) => item.id === String(definition!._id));
    if (!row) throw AppError.badRequest('Hero banner was saved but could not be loaded');
    return row;
  }

  if (imageSpec) {
    const key = uniqueKey(imageSpec.keyPrefix || 'banner');
    const label = title || imageSpec.defaultLabel;
    const order = await nextOrder();
    const banners = await createBanners(urls, {
      title: label,
      link,
      slot: imageSpec.slot,
      presentationMode: layout === 'scroll' ? 'single' : imageSpec.presentationMode,
      sectionCode: key,
    });
    const definition = await HomeSectionDefinition.create({
      key,
      label,
      type: imageSpec.type,
      order,
      component,
      author,
      link,
      layout,
      isActive: true,
      bannerIds: banners.map((banner) => banner._id),
      bannerSelectionMode: banners.length > 1 || layout === 'scroll' ? 'multiple' : 'single',
      useCarousel: layout === 'scroll',
    });
    const rows = await listBuilderSections();
    const row = rows.find((item) => item.id === String(definition._id));
    if (!row) throw AppError.badRequest('Section was saved but could not be loaded');
    return row;
  }

  if (component === 'Category carousel') {
    const key = 'categories';
    const label = title || 'Shop by category';
    const definition = await HomeSectionDefinition.findOneAndUpdate(
      { key },
      {
        $set: {
          key,
          label,
          type: 'super_category',
          component,
          author,
          isActive: true,
          link,
        },
        $setOnInsert: { order: await nextOrder(), bannerIds: [] },
      },
      { upsert: true, new: true },
    );
    const rows = await listBuilderSections();
    const row = rows.find((item) => item.id === String(definition._id));
    if (!row) throw AppError.badRequest('Category carousel was saved but could not be loaded');
    return row;
  }

  if (component === 'Collection') {
    if (!input.collectionId || !mongoose.Types.ObjectId.isValid(input.collectionId)) {
      throw AppError.badRequest('Pick a collection to show on the home page');
    }
    const { Collection } = await import('../collections/collections.model');
    const collection = await Collection.findById(input.collectionId).select('name').lean();
    if (!collection) throw AppError.badRequest('Collection not found');
    const key = uniqueKey('collection');
    const label = title || collection.name;
    const definition = await HomeSectionDefinition.create({
      key,
      label,
      type: 'collections',
      order: await nextOrder(),
      component,
      author,
      isActive: true,
      collectionId: collection._id,
      bannerIds: [],
    });
    const rows = await listBuilderSections();
    const row = rows.find((item) => item.id === String(definition._id));
    if (!row) throw AppError.badRequest('Collection was saved but could not be loaded');
    return row;
  }

  if (component === 'Product carousel') {
    const key = uniqueKey('products');
    const label = title || 'Products';
    const order = await nextOrder();
    const definition = await HomeSectionDefinition.create({
      key,
      label,
      type: null,
      order,
      component,
      author,
      isActive: true,
      bannerIds: [],
    });
    await attachProducts(key, label, order);
    const rows = await listBuilderSections();
    const row = rows.find((item) => item.id === String(definition._id));
    if (!row) throw AppError.badRequest('Product carousel was saved but could not be loaded');
    return row;
  }

  const key = uniqueKey(component === 'Announcement' ? 'announce' : 'text');
  const label = title || (component === 'Announcement' ? 'Announcement' : 'Text');
  const definition = await HomeSectionDefinition.create({
    key,
    label,
    type: 'tagline',
    order: await nextOrder(),
    component,
    author,
    taglineText: text || title,
    link,
    isActive: true,
    bannerIds: [],
  });
  const rows = await listBuilderSections();
  const row = rows.find((item) => item.id === String(definition._id));
  if (!row) throw AppError.badRequest('Section was saved but could not be loaded');
  return row;
}

export async function updateBuilderSection(id: string, input: BuilderInput): Promise<BuilderSection> {
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid section');
  const definition = await HomeSectionDefinition.findById(id);
  if (!definition) throw AppError.notFound('Section');

  const component = inferComponent(definition);
  const title = String(input.title || '').trim();
  const urls = imageList(input);
  const link = input.link !== undefined ? String(input.link || '').trim() : undefined;
  const text = input.text !== undefined ? String(input.text || '').trim() : undefined;
  const layout = input.layout ? normalizeLayout(input.layout, component) : undefined;

  if (title) definition.label = title;
  if (link !== undefined) definition.link = link;
  if (text !== undefined) definition.taglineText = text;
  if (input.author) definition.author = input.author;
  if (layout) definition.layout = layout;
  definition.isActive = true;

  const imageSpec = specFor(component);
  const appendAll = Boolean(layout === 'scroll' || layout === 'hero' || component === 'Scroll banner' || component === 'Hero banner' || urls.length > 1);
  if (urls.length && imageSpec) {
    if (appendAll || imageSpec.sharedKey) {
      const banners = await createBanners(urls, {
        title: title || definition.label || imageSpec.defaultLabel,
        link: link ?? definition.link,
        slot: layout === 'hero' ? 'hero' : imageSpec.slot,
        presentationMode: layout === 'hero' ? 'carousel' : 'single',
        sectionCode: definition.key,
      });
      definition.bannerIds = [...(definition.bannerIds || []), ...banners.map((banner) => banner._id)];
      definition.bannerSelectionMode = 'multiple';
    } else {
      const currentId = definition.bannerIds?.[0];
      if (currentId) {
        await Banner.findByIdAndUpdate(currentId, {
          $set: {
            imageUrl: urls[0],
            bannerImageUrl: urls[0],
            thumbnailUrl: urls[0],
            title: title || definition.label,
            ...(link !== undefined ? { link, redirectType: link ? 'url' : 'none', redirectValue: link, isNavigable: Boolean(link) } : {}),
            isActive: true,
          },
        });
      } else {
        const banners = await createBanners(urls, {
          title: title || definition.label || component,
          link: link ?? definition.link,
          slot: imageSpec.slot,
          presentationMode: 'single',
          sectionCode: definition.key,
        });
        definition.bannerIds = banners.map((banner) => banner._id);
      }
    }
  } else if (link !== undefined && definition.bannerIds?.length) {
    await Banner.updateMany(
      { _id: { $in: definition.bannerIds } },
      { $set: { link, redirectType: link ? 'url' : 'none', redirectValue: link, isNavigable: Boolean(link) } },
    );
  }

  if (title && (component === 'Product carousel' || definition.type == null)) {
    await HomeSection.updateOne({ sectionKey: definition.key }, { $set: { title, isActive: true } });
  }

  await definition.save();
  const rows = await listBuilderSections();
  const row = rows.find((item) => item.id === String(definition._id));
  if (!row) throw AppError.notFound('Section');
  return row;
}

export async function setBuilderSectionEnabled(id: string, enabled: boolean): Promise<BuilderSection> {
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid section');
  const definition = await HomeSectionDefinition.findByIdAndUpdate(id, { $set: { isActive: enabled } }, { new: true });
  if (!definition) throw AppError.notFound('Section');
  if (definition.bannerIds?.length) {
    await Banner.updateMany({ _id: { $in: definition.bannerIds } }, { $set: { isActive: enabled } });
  }
  await HomeSection.updateOne({ sectionKey: definition.key }, { $set: { isActive: enabled } });
  const rows = await listBuilderSections();
  const row = rows.find((item) => item.id === String(definition._id));
  if (!row) throw AppError.notFound('Section');
  return row;
}

export async function reorderBuilderSections(ids: string[]): Promise<BuilderSection[]> {
  const ops = ids.filter((id) => mongoose.Types.ObjectId.isValid(id)).map((id, index) => ({
    updateOne: { filter: { _id: id }, update: { $set: { order: index } } },
  }));
  if (ops.length) await HomeSectionDefinition.bulkWrite(ops as any[]);
  return listBuilderSections();
}

export async function removeBuilderSlide(sectionId: string, bannerId: string): Promise<BuilderSection> {
  if (!mongoose.Types.ObjectId.isValid(sectionId) || !mongoose.Types.ObjectId.isValid(bannerId)) {
    throw AppError.badRequest('Invalid banner');
  }
  const definition = await HomeSectionDefinition.findById(sectionId);
  if (!definition) throw AppError.notFound('Section');
  definition.bannerIds = (definition.bannerIds || []).filter((id) => String(id) !== bannerId);
  await definition.save();
  await Banner.findByIdAndUpdate(bannerId, { $set: { isActive: false } });
  const rows = await listBuilderSections();
  const row = rows.find((item) => item.id === String(definition._id));
  if (!row) throw AppError.notFound('Section');
  return row;
}

export async function deleteBuilderSection(id: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid section');
  const definition = await HomeSectionDefinition.findById(id);
  if (!definition) throw AppError.notFound('Section');
  if (definition.key === 'hero_banner' || definition.key === 'categories') {
    definition.isActive = false;
    await definition.save();
    if (definition.bannerIds?.length) {
      await Banner.updateMany({ _id: { $in: definition.bannerIds } }, { $set: { isActive: false } });
    }
    return;
  }
  if (definition.bannerIds?.length) {
    await Banner.updateMany({ _id: { $in: definition.bannerIds } }, { $set: { isActive: false } });
  }
  await HomeSection.deleteOne({ sectionKey: definition.key });
  await definition.deleteOne();
}

function publicBase(): string {
  const base = process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3333}`;
  return String(base).replace(/\/$/, '');
}

export async function storeBuilderImage(file: Express.Multer.File): Promise<string> {
  if (!file?.buffer?.length) throw AppError.badRequest('Upload a banner image');
  const mime = file.mimetype || '';
  if (!/^image\/(jpeg|jpg|png|webp|gif)$/i.test(mime)) {
    throw AppError.badRequest('Use a JPG, PNG, WEBP, or GIF image');
  }
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg';
  const diskName = `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
  const bucket = process.env.AWS_S3_BUCKET_PRODUCT_IMAGES || brandBucketFallback('productImages');

  if (hasS3Credentials()) {
    try {
      return await uploadBufferToS3(file.buffer, bucket, 'home-banners', diskName, mime);
    } catch (err) {
      if (!allowLocalUploadFallback()) throw err;
      logger.warn('[home-builder] S3 upload failed, storing the banner locally', { error: (err as Error).message });
    }
  }

  if (!allowLocalUploadFallback()) {
    throw AppError.badRequest('S3 upload is required for this brand in production');
  }
  const folder = path.join(process.cwd(), 'uploads', 'home-banners');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, diskName), file.buffer);
  return `${publicBase()}/uploads/home-banners/${diskName}`;
}
