/**
 * CDN / object-storage URL helpers for product images and uploads.
 * Does not invent credentials — only rewrites public URLs when MEDIA_CDN_BASE is set.
 */

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** Optional public CDN origin for media (e.g. https://cdn.example.com). */
export function mediaCdnBase(): string {
  return trimSlash(String(process.env.MEDIA_CDN_BASE || process.env.CDN_BASE_URL || '').trim());
}

/**
 * Rewrite a local `/uploads/...` or S3 URL onto the CDN base when configured.
 * Leaves absolute third-party URLs unchanged when they already match the CDN host.
 */
export function toCdnMediaUrl(url: string | null | undefined): string {
  const raw = String(url || '').trim();
  if (!raw) return '';
  const cdn = mediaCdnBase();
  if (!cdn) return raw;

  try {
    if (raw.startsWith('/uploads/')) return `${cdn}${raw}`;
    if (raw.startsWith('uploads/')) return `${cdn}/${raw}`;
    const parsed = new URL(raw);
    // Remap same-origin upload paths only.
    if (parsed.pathname.startsWith('/uploads/')) {
      return `${cdn}${parsed.pathname}${parsed.search}`;
    }
    // Sodakku: rewrite this brand's S3 object URLs onto the approved CDN.
    if (
      String(process.env.APP_BRAND || '').trim().toLowerCase() === 'sodakku' &&
      /\.s3[.-][a-z0-9-]+\.amazonaws\.com$/i.test(parsed.hostname) &&
      /sodakku/i.test(parsed.hostname)
    ) {
      return `${cdn}${parsed.pathname}${parsed.search}`;
    }
    return raw;
  } catch {
    return raw;
  }
}

/** Bounded external HTTP timeout for media / gateway helpers (ms). */
export function externalHttpTimeoutMs(fallback = 8_000): number {
  const raw = Number(process.env.EXTERNAL_HTTP_TIMEOUT_MS || fallback);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(60_000, Math.max(1_000, Math.floor(raw)));
}
