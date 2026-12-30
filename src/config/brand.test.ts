import {
  BRAND_IDS,
  BRAND_PROFILES,
  BUCKET_ENV_VARS,
  SODAKKU_PLACEHOLDER_DOMAIN,
  brandBucketFallback,
  brandCustomerWebHostPattern,
  brandEmailHtml,
  brandHttpsOriginPattern,
  brandText,
  brandWorldlineReturnUrl,
  findPlaceholderFields,
  getBrand,
  isBrandExplicitlyConfigured,
  parseBrandId,
  type BrandProfile,
} from './brand';

const originalBrand = process.env.APP_BRAND;

afterEach(() => {
  if (originalBrand === undefined) delete process.env.APP_BRAND;
  else process.env.APP_BRAND = originalBrand;
});

function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

describe('brand selection', () => {
  it('defaults to selorg when APP_BRAND is unset or blank', () => {
    expect(parseBrandId(undefined)).toBe('selorg');
    expect(parseBrandId('')).toBe('selorg');
    expect(parseBrandId('   ')).toBe('selorg');
  });

  it('accepts known brands case-insensitively', () => {
    expect(parseBrandId('sodakku')).toBe('sodakku');
    expect(parseBrandId(' SODAKKU ')).toBe('sodakku');
    expect(parseBrandId('Selorg')).toBe('selorg');
  });

  it('rejects unknown brands instead of silently falling back to selorg', () => {
    expect(() => parseBrandId('sodaku')).toThrow(/not a supported brand/);
    expect(() => parseBrandId('selorg,sodakku')).toThrow(/not a supported brand/);
  });

  it('getBrand follows process.env.APP_BRAND', () => {
    delete process.env.APP_BRAND;
    expect(getBrand().id).toBe('selorg');
    process.env.APP_BRAND = 'sodakku';
    expect(getBrand().id).toBe('sodakku');
    process.env.APP_BRAND = 'selorg';
    expect(getBrand().id).toBe('selorg');
  });

  it('reports whether APP_BRAND was set explicitly', () => {
    expect(isBrandExplicitlyConfigured({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isBrandExplicitlyConfigured({ APP_BRAND: 'selorg' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('every brand id has a profile with a matching id', () => {
    for (const id of BRAND_IDS) expect(BRAND_PROFILES[id].id).toBe(id);
  });
});

describe('Sodakku profile isolation', () => {
  const sodakku = BRAND_PROFILES.sodakku;

  it('contains no Selorg value anywhere', () => {
    const leaks = allStrings(sodakku).filter((s) => s.toLowerCase().includes('selorg'));
    expect(leaks).toEqual([]);
  });

  it('has no S3 bucket fallbacks (every bucket must be configured)', () => {
    process.env.APP_BRAND = 'sodakku';
    for (const role of Object.keys(BUCKET_ENV_VARS) as Array<keyof typeof BUCKET_ENV_VARS>) {
      expect(sodakku.bucketFallbacks[role]).toBeNull();
      expect(() => brandBucketFallback(role)).toThrow(new RegExp(BUCKET_ENV_VARS[role]));
    }
  });

  it('uses a Redis prefix and Socket.IO channel distinct from Selorg', () => {
    expect(sodakku.infrastructure.redisKeyPrefix).toBe('sodakku:');
    expect(sodakku.infrastructure.socketIoChannel).not.toBe(BRAND_PROFILES.selorg.infrastructure.socketIoChannel);
  });

  it('uses the documented Sodakku domains', () => {
    expect(sodakku.domains.primary).toBe('sodakku.com');
    expect(sodakku.domains.customerWebUrl).toBe('https://www.sodakku.com');
    expect(sodakku.domains.apiBaseUrl).toBe('https://api.sodakku.com');
    expect(sodakku.domains.adminOrigins).toEqual(['https://admin.sodakku.com']);
    expect(sodakku.domains.primary).not.toBe(SODAKKU_PLACEHOLDER_DOMAIN);
  });

  it('lists its placeholder fields and pending approvals', () => {
    const fields = findPlaceholderFields(sodakku);
    expect(fields).toEqual(expect.arrayContaining(['upiMerchantName']));
    expect(fields.filter((field) => field.startsWith('legal.'))).toEqual([]);
    expect(sodakku.legal.entityName).toBe('Sodakku Technology Private Limited');
    expect(sodakku.legal.registeredAddress).toBe(
      'No. 2, Basement Floor, 1st Main Road, Indira Nagar, Adyar, Chennai, Tamil Nadu – 600020',
    );
    expect(sodakku.contact.supportEmail).toBe('support@sodakku.com');
    expect(sodakku.contact.supportPhone).toBe('+919498050649');
    expect(fields).not.toEqual(expect.arrayContaining(['domains.primary']));
    expect(fields).not.toEqual(expect.arrayContaining(['contact.emailFrom']));
    expect(sodakku.pendingApprovals.length).toBeGreaterThan(0);
  });

  it('payment and CORS patterns never match Selorg hosts', () => {
    expect(brandCustomerWebHostPattern(sodakku).test('www.selorg.com')).toBe(false);
    expect(brandHttpsOriginPattern(sodakku).test('https://dashboard.selorg.com')).toBe(false);
    expect(brandWorldlineReturnUrl(sodakku)).not.toMatch(/selorg/i);
  });
});

describe('Selorg profile', () => {
  const selorg = BRAND_PROFILES.selorg;

  it('has no placeholders or pending approvals', () => {
    expect(findPlaceholderFields(selorg)).toEqual([]);
    expect(selorg.pendingApprovals).toEqual([]);
  });

  it('keeps the historical Redis key space and Socket.IO channel', () => {
    expect(selorg.infrastructure.redisKeyPrefix).toBe('');
    expect(selorg.infrastructure.socketIoChannel).toBe('socket.io');
  });

  it('keeps the historical S3 bucket fallbacks', () => {
    delete process.env.APP_BRAND;
    expect(brandBucketFallback('productImages')).toBe('selorg-product-images');
    expect(brandBucketFallback('pickerProfile')).toBe('selorg-picker-profile');
    expect(brandBucketFallback('riderProfile')).toBe('selorg-rider-profile');
    expect(brandBucketFallback('financeDocuments')).toBe('selorg-finance-documents');
    expect(brandBucketFallback('complianceDocuments')).toBe('selorg-compliance-documents');
    expect(brandBucketFallback('supportAttachments')).toBe('selorg-support-attachments');
    expect(brandBucketFallback('pickerDocuments')).toBe('selorg-picker-documents');
    expect(brandBucketFallback('assets')).toBe('selorg-assets');
  });

  it('derives the same patterns the code used to hardcode', () => {
    const web = brandCustomerWebHostPattern(selorg);
    expect(web.test('www.selorg.com')).toBe(true);
    expect(web.test('selorg.com')).toBe(true);
    expect(web.test('dashboard.selorg.com')).toBe(false);
    expect(web.test('www.selorg.com.evil.example')).toBe(false);
    const origin = brandHttpsOriginPattern(selorg);
    expect(origin.test('https://dashboard.selorg.com')).toBe(true);
    expect(origin.test('https://a.b.selorg.com:8443/')).toBe(true);
    expect(origin.test('http://www.selorg.com')).toBe(false);
    expect(origin.test('https://notselorg.com')).toBe(false);
    expect(brandWorldlineReturnUrl(selorg)).toBe('https://api.selorg.com/api/v1/customer/payments/worldline/return');
  });
});

describe('brandText / brandEmailHtml', () => {
  const sample =
    'Selorg Wallet refunds: email support@selorg.com or visit https://www.selorg.com. SELORG TECHNOLOGIES PRIVATE LIMITED. SelOrg UPI. Selorg’s policy.';

  it('is the identity for Selorg', () => {
    expect(brandText(sample, BRAND_PROFILES.selorg)).toBe(sample);
    expect(brandEmailHtml(`<p style="color:#145c3c">${sample}</p>`, BRAND_PROFILES.selorg)).toBe(
      `<p style="color:#145c3c">${sample}</p>`,
    );
  });

  it('removes every Selorg token for Sodakku', () => {
    const out = brandText(sample, BRAND_PROFILES.sodakku);
    expect(out).not.toMatch(/selorg/i);
    expect(out).toContain('Sodakku Wallet');
    expect(out).toContain(BRAND_PROFILES.sodakku.contact.supportEmail);
    expect(out).toContain(BRAND_PROFILES.sodakku.legal.entityName);
  });

  it('applies the brand email palette', () => {
    const custom: BrandProfile = { ...BRAND_PROFILES.sodakku, emailPalette: { '#145c3c': '#000001' } };
    expect(brandEmailHtml('<b style="color:#145c3c;border:#145C3C">Selorg</b>', custom)).toBe(
      '<b style="color:#000001;border:#000001">Sodakku</b>',
    );
  });
});
