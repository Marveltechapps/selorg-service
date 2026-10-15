const TEST_NAME = /^(test|sample|smoke|dummy|mock|fake)(\s|_|-|$)/i;
const TEST_PHRASE = /\b(test|sample)\s+banners?\b/i;

export function isTestBannerText(value?: string | null): boolean {
  const label = String(value || '').trim();
  if (!label) return false;
  return TEST_NAME.test(label) || TEST_PHRASE.test(label);
}

export function isTestBannerUrl(url?: string | null): boolean {
  const value = String(url || '').trim().toLowerCase();
  if (!value) return false;
  if (value.includes('/sample banner/') || value.includes('/sample%20banner/')) return true;
  let name = value.split('?')[0]?.split('/').pop() || '';
  try {
    name = decodeURIComponent(name);
  } catch {
    // keep the raw file name
  }
  return isTestBannerText(name);
}

/** CMS sample/test uploads that should not appear in the media library or on home. */
export function isTestBanner(input: {
  title?: string | null;
  bannerId?: string | null;
  filename?: string | null;
  imageUrl?: string | null;
  bannerImageUrl?: string | null;
  thumbnailUrl?: string | null;
}): boolean {
  if (isTestBannerText(input.title) || isTestBannerText(input.bannerId) || isTestBannerText(input.filename)) return true;
  return [input.imageUrl, input.bannerImageUrl, input.thumbnailUrl].some((url) => isTestBannerUrl(url));
}

/** Same creative, even when one copy is a local upload URL and the other is a public URL. */
export function bannerImageFingerprint(input: {
  _id?: unknown;
  id?: string | null;
  imageUrl?: string | null;
  bannerImageUrl?: string | null;
  thumbnailUrl?: string | null;
}): string {
  const url = String(input.imageUrl || input.bannerImageUrl || input.thumbnailUrl || '').trim();
  const lower = url.toLowerCase();
  const marker = '/uploads/home-banners/';
  const at = lower.indexOf(marker);
  if (at >= 0) {
    let name = url.slice(at + marker.length).split(/[?#]/)[0] || '';
    try {
      name = decodeURIComponent(name);
    } catch {
      // keep the raw file name
    }
    if (name) return `upload:${name.toLowerCase()}`;
  }
  const clean = lower.split('?')[0];
  if (clean) return clean;
  return String(input._id || input.id || '');
}
