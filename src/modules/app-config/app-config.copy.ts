import { getBrand } from '../../config/brand';

/** Offer-led replacements for the original clean-food default texts. */
const SODAKKU_COPY: Readonly<Record<string, string>> = {
  'Avoid poison on your plate': 'Big savings on every shop',
  "India's first lab-tested organic grocery app": 'Daily offers on groceries and home essentials',
  'Fresh organic groceries delivered': 'Groceries at offer prices, delivered',
  "Don't Risk Your Health": 'Your cart is empty',
  'Avoid poison on your plate. Choose clean, organic food for your family.':
    "Explore today's offers and save on your groceries.",
  'Browse healthy products': "Browse today's offers",
};

/** Identity for Selorg. Text edited in the dashboard is never an exact match, so it is kept. */
export function brandConfigText(text: string): string {
  return getBrand().id === 'sodakku' ? SODAKKU_COPY[text] ?? text : text;
}

function brandSection(section: unknown): unknown {
  if (!section || typeof section !== 'object') return section;
  return Object.fromEntries(
    Object.entries(section).map(([key, value]) => [key, typeof value === 'string' ? brandConfigText(value) : value]),
  );
}

/** Re-words config documents that were saved with the old default texts. */
export function brandAppConfig<T>(config: T): T {
  if (getBrand().id !== 'sodakku' || !config || typeof config !== 'object') return config;
  const source = config as { branding?: unknown; checkout?: unknown };
  return {
    ...config,
    ...(source.branding ? { branding: brandSection(source.branding) } : {}),
    ...(source.checkout ? { checkout: brandSection(source.checkout) } : {}),
  };
}
