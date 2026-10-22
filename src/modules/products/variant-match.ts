/** Embedded variant row as stored on a catalog product or sent by the cart. */
export interface EmbeddedVariant {
  id?: unknown;
  _id?: unknown;
  price?: unknown;
  originalPrice?: unknown;
  mrp?: unknown;
  size?: unknown;
  quantity?: unknown;
}

/**
 * One matcher for cart lines and the pricing engine.
 * Accepts a Mongo `_id`, a client `id`, or the synthetic `<productId>-v<index>` key.
 */
export function findEmbeddedVariant<T extends EmbeddedVariant>(
  variants: T[] | null | undefined,
  productId: string,
  variantId: string | null | undefined,
): T | undefined {
  if (!Array.isArray(variants) || variants.length === 0) return undefined;
  const requested = variantId != null ? String(variantId).trim() : '';
  if (!requested) return undefined;
  const product = String(productId || '').trim();
  return variants.find(
    (variant, index) =>
      String(variant.id ?? variant._id ?? `${product}-v${index}`) === requested ||
      String(variant._id ?? '') === requested,
  );
}
