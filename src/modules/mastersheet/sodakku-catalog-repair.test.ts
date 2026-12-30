import {
  SODAKKU_CATEGORY_BANNER_BY_SLUG,
  SODAKKU_HERO_BANNER_IDS,
  SODAKKU_STOREFRONT_BANNER_IDS,
  SODAKKU_STRIP_BANNER_IDS,
  repairSodakkuMediaUrl,
  productImageFallbacks,
  resolveCategoryImages,
} from './sodakku-catalog-repair';

describe('Sodakku storefront catalog repair', () => {
  it('runs only the approved category and subcategory banners', () => {
    expect(SODAKKU_STOREFRONT_BANNER_IDS).toEqual([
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
    ]);
    expect(SODAKKU_HERO_BANNER_IDS).toHaveLength(8);
    expect(SODAKKU_STRIP_BANNER_IDS).toHaveLength(10);
    expect(SODAKKU_CATEGORY_BANNER_BY_SLUG.fruits).toBe('BAN-114');
    expect(SODAKKU_CATEGORY_BANNER_BY_SLUG.berries).toBe('BAN-128');
  });

  it('looks for a dead product image as .webp and under its own SKU', () => {
    const host = 'https://d2pbxu7v18h8ct.cloudfront.net/other';
    expect(productImageFallbacks('https://x.cloudfront.net/Root+vegetables/Carrot.png', 'S500')).toEqual([
      'https://x.cloudfront.net/Root+vegetables/Carrot.webp',
    ]);
    expect(productImageFallbacks(`${host}/K26217.webp`, 'K26717')).toEqual([`${host}/K26717.webp`]);
    expect(productImageFallbacks(`${host}/K26717.webp`, 'K26717')).toEqual([]);
  });

  describe('category images', () => {
    const sheet = 'https://d2pbxu7v18h8ct.cloudfront.net/category/Fruits.webp';
    const art = 'https://d2pbxu7v18h8ct.cloudfront.net/banner_images/category/04-fruits.webp';

    it('keeps the sheet image as the tile and the banner as the header', () => {
      expect(resolveCategoryImages({ imageUrl: sheet }, art, new Set())).toEqual({
        imageUrl: sheet, thumbnailUrl: sheet, cardImageUrl: sheet, bannerImage: art,
      });
    });

    it('keeps a working image when the category has no banner', () => {
      expect(resolveCategoryImages({ imageUrl: sheet }, '', new Set()).imageUrl).toBe(sheet);
    });

    it('falls back to the banner only when the sheet image does not load', () => {
      expect(resolveCategoryImages({ imageUrl: sheet }, art, new Set([sheet])).imageUrl).toBe(art);
      expect(resolveCategoryImages({ imageUrl: sheet, bannerImage: sheet }, '', new Set([sheet]))).toEqual({
        imageUrl: '', thumbnailUrl: '', cardImageUrl: '', bannerImage: '',
      });
    });
  });

  it('repairs the CloudFront host typo', () => {
    expect(repairSodakkuMediaUrl('https://d2pbxu7v18h8ct.cloudfront.nete/Millets/Pearl+Millet.webp')).toBe(
      'https://d2pbxu7v18h8ct.cloudfront.net/Millets/Pearl+Millet.webp',
    );
  });
});
