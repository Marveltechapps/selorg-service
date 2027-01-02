/**
 * Deployment-level brand configuration (white-label).
 *
 * ONE codebase, one brand per deployment. The brand is read once from the
 * `APP_BRAND` environment variable of the process. It is NEVER derived from a
 * request (headers, query, body, cookies, JWT claims or user input), so a
 * client cannot switch a deployment to another brand's data or infrastructure.
 *
 * - `selorg` (default): every value below reproduces the literal that was
 *   previously hardcoded in this service. Selorg behaviour is byte-identical;
 *   see `brand.selorg-baseline.test.ts`.
 * - `sodakku`: values not yet approved are marked with `SODAKKU_PLACEHOLDER`
 *   or the reserved `.invalid` TLD (RFC 2606), which can never resolve. A
 *   production Sodakku process refuses to start while any placeholder or
 *   pending approval remains (see `brand-isolation.ts`).
 *
 * Isolation of databases, caches, buckets and credentials is done per
 * deployment through environment variables; this module only carries
 * brand-owned, non-secret values. Never put secrets here.
 */

export const BRAND_IDS = ['selorg', 'sodakku'] as const;
export type BrandId = (typeof BRAND_IDS)[number];

export const DEFAULT_BRAND: BrandId = 'selorg';

/** Marker for every Sodakku value that is waiting for an approved real value. */
export const SODAKKU_PLACEHOLDER = 'SODAKKU_PLACEHOLDER';
/** Reserved, non-resolvable host used for Sodakku URLs until real domains are supplied. */
export const SODAKKU_PLACEHOLDER_DOMAIN = 'sodakku-placeholder.invalid';

/** S3 bucket roles that previously had hardcoded Selorg fallback names. */
export type BucketRole =
  | 'productImages'
  | 'pickerProfile'
  | 'riderProfile'
  | 'financeDocuments'
  | 'complianceDocuments'
  | 'supportAttachments'
  | 'pickerDocuments'
  | 'assets';

/** Env var that configures each bucket role (documented in .env.example). */
export const BUCKET_ENV_VARS: Record<BucketRole, string> = {
  productImages: 'AWS_S3_BUCKET_PRODUCT_IMAGES',
  pickerProfile: 'AWS_S3_BUCKET_PICKER_PROFILE',
  riderProfile: 'AWS_S3_BUCKET_RIDER_PROFILE',
  financeDocuments: 'AWS_S3_BUCKET_FINANCE_DOCUMENTS',
  complianceDocuments: 'AWS_S3_BUCKET_COMPLIANCE',
  supportAttachments: 'AWS_S3_BUCKET_SUPPORT',
  pickerDocuments: 'AWS_S3_BUCKET_PICKER_DOCUMENTS',
  assets: 'AWS_S3_BUCKET',
};

export interface BrandProfile {
  readonly id: BrandId;
  /** Customer-facing brand name, e.g. "Selorg". */
  readonly displayName: string;

  readonly appNames: {
    readonly customer: string;
    readonly rider: string;
    /** HSD scanner (backend module name `hhd`). */
    readonly hhd: string;
    /** Name used in HSD email templates. */
    readonly hsd: string;
    /** Default `loginBrandName` in app-config. */
    readonly loginBrandName: string;
  };

  /** Label of the prepaid wallet shown to customers, riders and admins. */
  readonly walletLabel: string;
  /** Brand-only business features. Selorg keeps every flag off (its flows are unchanged). */
  readonly features: {
    /** 5–10% profit share on delivered orders, paid to the customer bank / UPI account. */
    readonly profitShare: boolean;
  };

  readonly domains: {
    /** Apex domain owned by the brand (drives CORS + payment redirect allowlists). */
    readonly primary: string;
    /** Customer web app origin (payment redirect fallback). */
    readonly customerWebUrl: string;
    /** Public API origin. */
    readonly apiBaseUrl: string;
    /** Admin dashboard origins allowed by CORS in production by default. */
    readonly adminOrigins: readonly string[];
  };

  readonly contact: {
    readonly supportEmail: string;
    /** Customer support / contact / WhatsApp phone default (app-config, system-config). */
    readonly supportPhone: string;
    /** Rider / picker support email (picker.config fallback). */
    readonly workforceSupportEmail: string;
    /** Rider / picker support phone (picker.config fallback). */
    readonly workforceSupportPhone: string;
    /** Placeholder email on rider/picker support tickets when the worker has no email. */
    readonly workforceTicketPlaceholderEmail: string;
    /** Transactional email sender, RFC 5322 format. */
    readonly emailFrom: string;
    readonly emailReplyTo: string;
    /** VAPID subject for web push. */
    readonly webPushContact: string;
    /**
     * Domain used to build placeholder customer emails on support tickets when a
     * customer has no email. Selorg keeps `selorg.com` so stored tickets are still
     * recognised; other brands use a non-routable domain so nothing is delivered.
     */
    readonly supportPlaceholderEmailDomain: string;
  };

  readonly legal: {
    readonly entityName: string;
    readonly registeredAddress: string;
  };

  readonly storeListings: {
    readonly playStoreUrl: string;
    readonly appStoreUrl: string;
  };

  /** UPI merchant display name default (app-config). */
  readonly upiMerchantName: string;

  readonly operations: {
    readonly darkstoreName: string;
    readonly warehouseName: string;
    /** Canonical hub key used when an order or worker has no store assigned. */
    readonly defaultHubKey: string;
  };

  readonly messaging: {
    /** Default SMS OTP template when none is configured ({otp} placeholder). */
    readonly smsOtpTemplate: string;
    /** Default web push notification title. */
    readonly webPushTitle: string;
  };

  /** Prefix for downloadable file names, e.g. `selorg-<report>.xlsx`. */
  readonly fileNamePrefix: string;

  /**
   * S3 bucket fallback names used only when the bucket env var is unset.
   * `null` means "no fallback": the env var is mandatory for this brand, so an
   * unset variable fails loudly instead of writing into another brand's bucket.
   */
  readonly bucketFallbacks: Readonly<Record<BucketRole, string | null>>;

  readonly infrastructure: {
    /** Local development fallback when MONGO_URI is unset (never used in production). */
    readonly localMongoUri: string;
    /** Prefix applied to every Redis key. Selorg: '' (unchanged keys). */
    readonly redisKeyPrefix: string;
    /** Socket.IO Redis adapter channel key. Selorg: 'socket.io' (library default). */
    readonly socketIoChannel: string;
    /**
     * Lower-case substrings that identify this brand's infrastructure (hosts,
     * bucket names, DB names, Firebase project ids, sender ids). Another brand's
     * deployment refuses to start if its infrastructure env contains them.
     */
    readonly markers: readonly string[];
  };

  /** Colour substitutions applied to brand email HTML (Selorg hex → brand hex). Empty = unchanged. */
  readonly emailPalette: Readonly<Record<string, string>>;

  /**
   * Items still waiting for approved content (assets, legal text, colours).
   * Production startup refuses while this is non-empty.
   */
  readonly pendingApprovals: readonly string[];
}

const SELORG: BrandProfile = {
  id: 'selorg',
  displayName: 'Selorg',
  appNames: {
    customer: 'Selorg Customer',
    rider: 'Selorg Rider',
    hhd: 'Selorg HHD',
    hsd: 'Selorg HSD',
    loginBrandName: 'Selorg Organic',
  },
  walletLabel: 'Selorg Wallet',
  features: { profitShare: false },
  domains: {
    primary: 'selorg.com',
    customerWebUrl: 'https://www.selorg.com',
    apiBaseUrl: 'https://api.selorg.com',
    adminOrigins: ['https://dashboard.selorg.com', 'https://www.dashboard.selorg.com'],
  },
  contact: {
    supportEmail: 'support@selorg.com',
    supportPhone: '+919444183378',
    workforceSupportEmail: 'support@selorg.in',
    workforceSupportPhone: '+91 9444183378',
    workforceTicketPlaceholderEmail: 'rider@selorg.in',
    emailFrom: '"Selorg" <admin@selorg.com>',
    emailReplyTo: 'admin@selorg.com',
    webPushContact: 'mailto:admin@selorg.com',
    supportPlaceholderEmailDomain: 'selorg.com',
  },
  legal: {
    entityName: 'SELORG TECHNOLOGIES PRIVATE LIMITED',
    registeredAddress: '1st Floor, No. 63, Lattice Bridge Road, Adyar, Chennai, Tamil Nadu – 600020',
  },
  storeListings: {
    playStoreUrl: 'https://play.google.com/store/apps/details?id=com.selorg.com',
    appStoreUrl: 'https://apps.apple.com/in/search?term=Selorg',
  },
  upiMerchantName: 'SelOrg',
  operations: {
    darkstoreName: 'Selorg Darkstore',
    warehouseName: 'Selorg Warehouse',
    defaultHubKey: 'DS-Adyar-01',
  },
  messaging: {
    smsOtpTemplate: 'Your Selorg verification code is {otp}. Valid for 5 minutes. Do not share.',
    webPushTitle: 'Selorg',
  },
  fileNamePrefix: 'selorg',
  bucketFallbacks: {
    productImages: 'selorg-product-images',
    pickerProfile: 'selorg-picker-profile',
    riderProfile: 'selorg-rider-profile',
    financeDocuments: 'selorg-finance-documents',
    complianceDocuments: 'selorg-compliance-documents',
    supportAttachments: 'selorg-support-attachments',
    pickerDocuments: 'selorg-picker-documents',
    assets: 'selorg-assets',
  },
  infrastructure: {
    localMongoUri: 'mongodb://127.0.0.1:27017/selorg',
    redisKeyPrefix: '',
    socketIoChannel: 'socket.io',
    markers: ['selorg'],
  },
  emailPalette: {},
  pendingApprovals: [],
};

const P = SODAKKU_PLACEHOLDER;

const SODAKKU: BrandProfile = {
  id: 'sodakku',
  displayName: 'Sodakku',
  appNames: {
    customer: 'Sodakku Customer',
    rider: 'Sodakku Rider',
    hhd: 'Sodakku HHD',
    hsd: 'Sodakku HSD',
    loginBrandName: 'Sodakku',
  },
  walletLabel: 'Sodakku Wallet',
  features: { profitShare: true },
  domains: {
    primary: 'sodakku.com',
    customerWebUrl: 'https://www.sodakku.com',
    apiBaseUrl: 'https://api.sodakku.com',
    adminOrigins: ['https://admin.sodakku.com'],
  },
  contact: {
    supportEmail: 'support@sodakku.com',
    supportPhone: '+919498050649',
    workforceSupportEmail: 'support@sodakku.com',
    workforceSupportPhone: '+919498050649',
    // Non-routable on purpose: never delivered anywhere.
    workforceTicketPlaceholderEmail: 'rider@sodakku.internal',
    emailFrom: '"Sodakku" <admin@sodakku.com>',
    emailReplyTo: 'admin@sodakku.com',
    webPushContact: 'mailto:support@sodakku.com',
    // Non-routable on purpose (RFC 6762 / ICANN-reserved `.internal`): never delivered anywhere.
    supportPlaceholderEmailDomain: 'sodakku.internal',
  },
  legal: {
    entityName: 'Sodakku Technology Private Limited',
    registeredAddress: 'No. 2, Basement Floor, 1st Main Road, Indira Nagar, Adyar, Chennai, Tamil Nadu – 600020',
  },
  storeListings: {
    playStoreUrl: `https://play.google.com/store/apps/details?id=com.sodakku.customer&${P}`,
    appStoreUrl: `https://apps.apple.com/in/search?term=${P}`,
  },
  upiMerchantName: `${P} UPI merchant name`,
  operations: {
    darkstoreName: 'Sodakku Darkstore',
    warehouseName: 'Sodakku Warehouse',
    defaultHubKey: 'DS-01',
  },
  messaging: {
    smsOtpTemplate: 'Your Sodakku verification code is {otp}. Valid for 5 minutes. Do not share.',
    webPushTitle: 'Sodakku',
  },
  fileNamePrefix: 'sodakku',
  // No fallbacks: every Sodakku bucket must be configured explicitly.
  bucketFallbacks: {
    productImages: null,
    pickerProfile: null,
    riderProfile: null,
    financeDocuments: null,
    complianceDocuments: null,
    supportAttachments: null,
    pickerDocuments: null,
    assets: null,
  },
  infrastructure: {
    localMongoUri: 'mongodb://127.0.0.1:27017/sodakku',
    redisKeyPrefix: 'sodakku:',
    socketIoChannel: 'sodakku:socket.io',
    markers: ['sodakku'],
  },
  emailPalette: {},
  pendingApprovals: [
    'CDN domain (cdn.sodakku.com DNS)',
    'legal entity name and registered address',
    'store listing URLs',
    'UPI merchant name',
    'email colour palette',
    'customer legal policy text (refund, cancellation, delivery, payments, wallet, quality, account, grievance)',
  ],
};

export const BRAND_PROFILES: Readonly<Record<BrandId, BrandProfile>> = Object.freeze({
  selorg: SELORG,
  sodakku: SODAKKU,
});

export function isBrandId(value: unknown): value is BrandId {
  return typeof value === 'string' && (BRAND_IDS as readonly string[]).includes(value);
}

/**
 * Parse an `APP_BRAND` value. Unset/blank → default brand. Anything else that is
 * not a known brand id throws, so a typo can never silently fall back to Selorg.
 */
export function parseBrandId(raw: string | undefined | null): BrandId {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return DEFAULT_BRAND;
  if (isBrandId(value)) return value;
  throw new Error(`APP_BRAND="${raw}" is not a supported brand. Use one of: ${BRAND_IDS.join(', ')}`);
}

/** True when APP_BRAND is explicitly set (not relying on the Selorg default). */
export function isBrandExplicitlyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.APP_BRAND ?? '').trim() !== '';
}

let cached: { raw: string | undefined; profile: BrandProfile } | null = null;

/**
 * The brand of this deployment. Read from the process environment only.
 * Cached per APP_BRAND value (tests may change it between module loads).
 */
export function getBrand(): BrandProfile {
  const raw = process.env.APP_BRAND;
  if (cached && cached.raw === raw) return cached.profile;
  const profile = BRAND_PROFILES[parseBrandId(raw)];
  cached = { raw, profile };
  return profile;
}

export function getBrandId(): BrandId {
  return getBrand().id;
}

/**
 * Fallback S3 bucket for a role when its env var(s) are unset. Selorg returns
 * its historical bucket name; a brand without a fallback throws, so uploads can
 * never land in another brand's bucket because of a missing variable.
 */
export function brandBucketFallback(role: BucketRole): string {
  const brand = getBrand();
  const name = brand.bucketFallbacks[role];
  if (name) return name;
  throw new Error(
    `S3 bucket for "${role}" is not configured for brand "${brand.id}". Set ${BUCKET_ENV_VARS[role]}.`,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `^(www\.)?<primary>$` — customer web hosts accepted as payment return origins. */
export function brandCustomerWebHostPattern(brand: BrandProfile = getBrand()): RegExp {
  return new RegExp(`^(www\\.)?${escapeRegExp(brand.domains.primary)}$`, 'i');
}

/** `https://<any-subdomain>.<primary>` — origins always allowed by CORS for this brand. */
export function brandHttpsOriginPattern(brand: BrandProfile = getBrand()): RegExp {
  return new RegExp(`^https:\\/\\/([a-z0-9-]+\\.)*${escapeRegExp(brand.domains.primary)}(:\\d+)?\\/?$`, 'i');
}

/** Worldline merchant return URL default for this brand. */
export function brandWorldlineReturnUrl(brand: BrandProfile = getBrand()): string {
  return `${brand.domains.apiBaseUrl}/api/v1/customer/payments/worldline/return`;
}

/**
 * Re-brand a piece of Selorg-authored prose (emails, policy defaults, notices).
 * Identity for Selorg, so existing Selorg text stays byte-identical. For other
 * brands, known Selorg tokens are replaced with the brand's own values.
 * Order matters: specific tokens (emails, hosts) before the bare brand name.
 */
export function brandText(text: string, brand: BrandProfile = getBrand()): string {
  if (brand.id === 'selorg' || !text) return text;
  const selorg = BRAND_PROFILES.selorg;
  const pairs: Array<[string, string]> = [
    [selorg.contact.supportEmail, brand.contact.supportEmail],
    [selorg.contact.supportPhone, brand.contact.supportPhone],
    [selorg.contact.workforceSupportEmail, brand.contact.workforceSupportEmail],
    [selorg.contact.emailReplyTo, brand.contact.emailReplyTo],
    [selorg.domains.customerWebUrl, brand.domains.customerWebUrl],
    [selorg.domains.apiBaseUrl, brand.domains.apiBaseUrl],
    [`www.${selorg.domains.primary}`, `www.${brand.domains.primary}`],
    [selorg.domains.primary, brand.domains.primary],
    ['selorg.in', brand.domains.primary],
    ['selorg.internal', brand.contact.supportPlaceholderEmailDomain],
    [selorg.legal.entityName, brand.legal.entityName],
    [selorg.walletLabel, brand.walletLabel],
    ['SELORG', brand.displayName.toUpperCase()],
    ['SelOrg', brand.displayName],
    ['Selorg', brand.displayName],
  ];
  let out = text;
  for (const [from, to] of pairs) out = out.split(from).join(to);
  return out;
}

/** `brandText` plus the brand email colour palette, for email HTML. */
export function brandEmailHtml(html: string, brand: BrandProfile = getBrand()): string {
  if (brand.id === 'selorg' || !html) return html;
  let out = brandText(html, brand);
  for (const [from, to] of Object.entries(brand.emailPalette)) {
    out = out.split(from).join(to).split(from.toUpperCase()).join(to);
  }
  return out;
}

/** Placeholder mailbox for a customer with no email on file. Selorg keeps its historical value. */
export function brandNoEmailAddress(brand: BrandProfile = getBrand()): string {
  if (brand.id === 'selorg') return 'no-email@selorg.internal';
  return `no-email@${brand.contact.supportPlaceholderEmailDomain}`;
}

/** Fields of a profile that still hold a Sodakku placeholder value (dot paths). */
export function findPlaceholderFields(brand: BrandProfile = getBrand()): string[] {
  const hits: string[] = [];
  const walk = (value: unknown, pathParts: string[]) => {
    if (typeof value === 'string') {
      if (value.includes(SODAKKU_PLACEHOLDER) || value.toLowerCase().includes(SODAKKU_PLACEHOLDER_DOMAIN)) {
        hits.push(pathParts.join('.'));
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, [...pathParts, String(i)]));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (k === 'pendingApprovals') continue;
        walk(v, [...pathParts, k]);
      }
    }
  };
  walk(brand, []);
  return hits;
}
