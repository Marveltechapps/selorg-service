/**
 * Sodakku storefront catalog repair.
 * Keeps the approved category / subcategory banners and drops images that do not load.
 * Category tiles come from the master sheet.
 */
import { Banner } from '../banners/banners.model';
import { Category } from '../categories/categories.model';
import { HomeConfig, HomeSection, HomeSectionDefinition } from '../home/home.models';
import { Product } from '../products/products.model';

export const SODAKKU_MEDIA_HOST = 'd2pbxu7v18h8ct.cloudfront.net';

/** Banner Details rows the Sodakku storefront should run. */
export const SODAKKU_STOREFRONT_BANNER_IDS = [
  'BAN-111',
  'BAN-112',
  'BAN-113',
  'BAN-114',
  'BAN-115',
  'BAN-116',
  'BAN-117',
  'BAN-118',
  'BAN-119',
  'BAN-120',
  'BAN-121',
  'BAN-122',
  'BAN-123',
  'BAN-124',
  'BAN-125',
  'BAN-126',
  'BAN-127',
  'BAN-128',
] as const;

export const SODAKKU_HERO_BANNER_IDS = SODAKKU_STOREFRONT_BANNER_IDS.slice(0, 8);
export const SODAKKU_STRIP_BANNER_IDS = SODAKKU_STOREFRONT_BANNER_IDS.slice(8);

/** Category slug → approved banner id. */
export const SODAKKU_CATEGORY_BANNER_BY_SLUG: Record<string, (typeof SODAKKU_STOREFRONT_BANNER_IDS)[number]> = {
  'groceries-kitchen': 'BAN-111',
  'rice-mandi': 'BAN-112',
  vegetables: 'BAN-113',
  fruits: 'BAN-114',
  'millet-mandi': 'BAN-115',
  'dry-fruits-seeds': 'BAN-116',
  'dry-powder-mix': 'BAN-117',
  'tea-breakfast': 'BAN-118',
  'basmati-seeraga-samba-rice': 'BAN-119',
  'masalas-powders': 'BAN-120',
  honey: 'BAN-121',
  'greens-herbs': 'BAN-122',
  'mango-varieties': 'BAN-123',
  'raw-millets': 'BAN-124',
  'dry-fruits-nuts': 'BAN-125',
  'salt-sugar-jaggery': 'BAN-126',
  'atta-flour': 'BAN-127',
  berries: 'BAN-128',
};

const SELORG_MEDIA_HOST = /d28izrv1rzt34w\.cloudfront\.net|cdn\.selorg\.com|selorg-product-images\.s3[.-]/i;
const TYPO_MEDIA_HOST = /d2pbxu7v18h8ct\.cloudfront\.nete/gi;

export function repairSodakkuMediaUrl(url: string): string {
  return String(url || '').replace(TYPO_MEDIA_HOST, SODAKKU_MEDIA_HOST);
}

function isCheckedMediaUrl(url: string): boolean {
  return SELORG_MEDIA_HOST.test(url) || url.includes(SODAKKU_MEDIA_HOST);
}

function cleanImageUrl(url: string, deadUrls: Set<string>): string {
  const repaired = repairSodakkuMediaUrl(url).trim();
  return deadUrls.has(repaired) ? '' : repaired;
}

const IMAGE_CHECK_TIMEOUT_MS = 20_000;
const BUSY_STATUSES = new Set([429, 502, 503, 504]);

/** URLs the CDN answered without an image. No answer proves nothing, so those URLs are kept. */
async function findDeadImageUrls(urls: string[]): Promise<Set<string>> {
  return (await checkImageUrls(urls)).dead;
}

async function checkImageUrls(urls: string[]): Promise<{ dead: Set<string>; live: Set<string> }> {
  const queue = [...new Set(urls.map((url) => repairSodakkuMediaUrl(url).trim()).filter(isCheckedMediaUrl))];
  const dead = new Set<string>();
  const live = new Set<string>();
  const workers = Array.from({ length: Math.min(16, queue.length) }, async () => {
    while (queue.length) {
      const url = queue.shift();
      if (!url) return;
      try {
        // This CloudFront returns 404 to HEAD even when GET serves the image.
        const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(IMAGE_CHECK_TIMEOUT_MS) });
        const type = String(response.headers.get('content-type') || '');
        const isImage = response.ok && (!type || type.startsWith('image/'));
        if (isImage) live.add(url);
        else if (!BUSY_STATUSES.has(response.status)) dead.add(url);
        await response.arrayBuffer().catch(() => undefined);
      } catch {
        /* network error or timeout */
      }
    }
  });
  await Promise.all(workers);
  return { dead, live };
}

/**
 * Where a dead product image usually is: the vegetable photos were re-saved as .webp while the
 * sheet still says .png, and some rows point at another row's number instead of their own SKU.
 */
export function productImageFallbacks(url: string, sku: string): string[] {
  const candidates = [url.replace(/\.(?:png|jpe?g)$/i, '.webp')];
  if (sku) candidates.push(url.replace(/\/[A-Z]\d+(\.\w+)$/, `/${sku}$1`));
  return [...new Set(candidates)].filter((candidate) => candidate !== url);
}

export interface CategoryImages {
  imageUrl: string;
  thumbnailUrl: string;
  cardImageUrl: string;
  bannerImage: string;
}

/**
 * The Category Display Image tab decides the tile. Banner artwork is the page header, and
 * stands in for the tile only when the sheet has no image that loads.
 */
export function resolveCategoryImages(current: Partial<CategoryImages>, bannerArt: string, deadUrls: Set<string>): CategoryImages {
  const tile =
    [current.imageUrl, current.cardImageUrl, current.thumbnailUrl]
      .map((url) => cleanImageUrl(String(url || ''), deadUrls))
      .find(Boolean) || bannerArt;
  return {
    imageUrl: tile,
    thumbnailUrl: tile,
    cardImageUrl: tile,
    bannerImage: bannerArt || cleanImageUrl(String(current.bannerImage || ''), deadUrls),
  };
}

export interface SodakkuCatalogRepairResult {
  bannersDeactivated: number;
  categoriesMapped: number;
  categoriesCleared: number;
  productsFixed: number;
}

export async function repairSodakkuStorefrontCatalog(): Promise<SodakkuCatalogRepairResult> {
  const allowed = [...SODAKKU_STOREFRONT_BANNER_IDS];
  const banners = await Banner.find({ bannerId: { $in: allowed } }).lean();
  const byCode = new Map(banners.map((banner) => [String(banner.bannerId).toUpperCase(), banner]));

  const deactivated = await Banner.updateMany(
    { bannerId: { $nin: allowed }, isActive: true },
    { $set: { isActive: false } },
  );

  for (const code of SODAKKU_HERO_BANNER_IDS) {
    const banner = byCode.get(code);
    if (!banner) continue;
    await Banner.updateOne(
      { _id: banner._id },
      { $set: { isActive: true, slot: 'hero', presentationMode: 'carousel' } },
    );
  }
  for (const code of SODAKKU_STRIP_BANNER_IDS) {
    const banner = byCode.get(code);
    if (!banner) continue;
    await Banner.updateOne(
      { _id: banner._id },
      { $set: { isActive: true, slot: 'mid', presentationMode: 'carousel' } },
    );
  }

  const heroIds = SODAKKU_HERO_BANNER_IDS.map((code) => byCode.get(code)?._id).filter(Boolean);
  const stripIds = SODAKKU_STRIP_BANNER_IDS.map((code) => byCode.get(code)?._id).filter(Boolean);
  const heroCodes = [...SODAKKU_HERO_BANNER_IDS];
  const stripCodes = [...SODAKKU_STRIP_BANNER_IDS];

  await HomeSection.updateOne(
    { sectionKey: 'hero_banner' },
    {
      $set: {
        isActive: true,
        title: 'Featured Offers',
        sectionType: 'hero_section_banner',
        order: 0,
        bannerIds: heroIds,
        importedBannerCodes: heroCodes,
        rawDetail: heroCodes.join(','),
      },
    },
    { upsert: true },
  );
  await HomeSection.updateOne(
    { sectionKey: 'banner_subcategories' },
    {
      $set: {
        isActive: true,
        title: 'Shop by aisle',
        sectionType: 'banner',
        order: 4,
        bannerIds: stripIds,
        importedBannerCodes: stripCodes,
        rawDetail: stripCodes.join(','),
      },
    },
    { upsert: true },
  );
  await HomeSection.updateMany(
    {
      sectionKey: { $regex: /^banner_/i, $ne: 'banner_subcategories' },
    },
    { $set: { isActive: false } },
  );

  await HomeSectionDefinition.updateOne(
    { key: 'hero_banner' },
    {
      $set: {
        label: 'Featured Offers',
        type: 'banner_main',
        order: 0,
        isActive: true,
        bannerIds: heroIds,
        bannerSelectionMode: 'multiple',
        useCarousel: true,
        layout: 'hero',
        component: 'Hero banner',
      },
    },
    { upsert: true },
  );
  await HomeSectionDefinition.updateOne(
    { key: 'banner_subcategories' },
    {
      $set: {
        label: 'Shop by aisle',
        type: 'banner_sub',
        order: 4,
        isActive: true,
        bannerIds: stripIds,
        bannerSelectionMode: 'multiple',
        useCarousel: true,
        layout: 'strip',
        component: 'Banner strip',
      },
    },
    { upsert: true },
  );
  await HomeSectionDefinition.updateMany(
    { key: { $regex: /^banner_/i, $ne: 'banner_subcategories' } },
    { $set: { isActive: false, bannerIds: [] } },
  );

  let categoriesMapped = 0;
  let categoriesCleared = 0;
  const categories = await Category.find({}).lean();
  const products = await Product.find({}).lean();
  const deadUrls = await findDeadImageUrls([
    ...categories.flatMap((category) => [
      String(category.imageUrl || ''),
      String(category.thumbnailUrl || ''),
      String(category.cardImageUrl || ''),
      String(category.bannerImage || ''),
    ]),
    ...products.flatMap((product) => [
      String(product.imageUrl || ''),
      String(product.thumbnailUrl || ''),
      String(product.cardImageUrl || ''),
      ...(Array.isArray(product.images) ? product.images.map((url) => String(url || '')) : []),
    ]),
  ]);

  for (const category of categories) {
    const code = SODAKKU_CATEGORY_BANNER_BY_SLUG[String(category.slug || '')];
    const banner = code ? byCode.get(code) : undefined;
    const art = String(banner?.imageUrl || banner?.bannerImageUrl || '').trim();
    const images = resolveCategoryImages(category, art, deadUrls);
    await Category.updateOne({ _id: category._id }, { $set: art ? { ...images, bannerId: code } : images });
    if (art) categoriesMapped += 1;
    if (!images.imageUrl) categoriesCleared += 1;
  }

  const fallbackCheck = await checkImageUrls(
    products.flatMap((product) =>
      [product.imageUrl, product.thumbnailUrl, product.cardImageUrl, ...(Array.isArray(product.images) ? product.images : [])]
        .map((url) => repairSodakkuMediaUrl(String(url || '')).trim())
        .filter((url) => deadUrls.has(url))
        .flatMap((url) => productImageFallbacks(url, String(product.sku || ''))),
    ),
  );
  const workingImage = (value: unknown, sku: string): string => {
    const url = repairSodakkuMediaUrl(String(value || '')).trim();
    if (!deadUrls.has(url)) return url;
    // Use a replacement only after that same product photo has loaded.
    return productImageFallbacks(url, sku).find((candidate) => fallbackCheck.live.has(candidate)) ?? '';
  };

  let productsFixed = 0;

  for (const product of products) {
    const sku = String(product.sku || '');
    const next = {
      imageUrl: workingImage(product.imageUrl, sku),
      thumbnailUrl: workingImage(product.thumbnailUrl, sku),
      cardImageUrl: workingImage(product.cardImageUrl, sku),
      images: Array.isArray(product.images)
        ? product.images.map((url) => workingImage(url, sku)).filter(Boolean)
        : [],
    };
    const changed =
      next.imageUrl !== String(product.imageUrl || '') ||
      next.thumbnailUrl !== String(product.thumbnailUrl || '') ||
      next.cardImageUrl !== String(product.cardImageUrl || '') ||
      JSON.stringify(next.images) !== JSON.stringify(Array.isArray(product.images) ? product.images : []);
    if (!changed) continue;
    await Product.updateOne({ _id: product._id }, { $set: next });
    productsFixed += 1;
  }

  await HomeConfig.updateOne(
    { key: 'main' },
    { $inc: { contentRevision: 1 }, $setOnInsert: { key: 'main' } },
    { upsert: true },
  );

  return {
    bannersDeactivated: deactivated.modifiedCount,
    categoriesMapped,
    categoriesCleared,
    productsFixed,
  };
}
