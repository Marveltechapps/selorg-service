/** Shared helpers for Category/SubCategory media fields and MaxOrderLimit on API payloads. */

export function pickCategoryMediaFields(doc: Record<string, unknown> = {}) {
  return {
    bannerImage: String(doc.bannerImage || '').trim() || null,
    bannerVideo: String(doc.bannerVideo || '').trim() || null,
    youtubeUrl: String(doc.youtubeUrl || '').trim() || null,
  };
}

/** Master Sheet MaxOrderLimit -> API number | null (null = unlimited). */
export function pickMaxOrderLimit(doc: Record<string, unknown> = {}): number | null {
  const raw = doc.maxOrderLimit;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}
