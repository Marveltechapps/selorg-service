import * as productsRepo from './products.repository';
import { mapEmbeddedVariants, enrichProductsWithVariants, pickImageFields, filterHierarchySiblingsForProductLine, normalizeImagesForClient, VariantRow } from './products.variants';
import { normalizeDescriptionForClient } from './products.description';
import { attachLiveSellableStock } from './products.stock';
import { IProduct } from './products.model';

type LeanProduct = Partial<IProduct> & { _id: unknown };

export async function getProductDetail(id: string, storeId?: string | null) {
  const product = (await productsRepo.findProductDetailById(id)) as LeanProduct | null;
  if (!product) {
    return { product: { _id: id, isActive: false }, variants: [], relatedProducts: [] };
  }

  let variants: VariantRow[] = [];
  const embedded = mapEmbeddedVariants(product);
  if (embedded.length > 1) {
    variants = embedded;
  } else if (product.hierarchyCode && String(product.hierarchyCode).trim()) {
    const siblings = (await productsRepo.findSiblingsByHierarchyCode(product.hierarchyCode)) as LeanProduct[];
    const line = filterHierarchySiblingsForProductLine(product, siblings);
    if (line.length > 1) {
      variants = line.map((s) => {
        const sid = String(s._id);
        return { id: sid, productId: sid, name: s.name, size: String(s.size || s.quantity || '').trim() || '1 unit', price: Number(s.price ?? 0), originalPrice: Number(s.mrp ?? s.originalPrice ?? s.price ?? 0), ...pickImageFields(s) };
      });
    } else if (line.length === 1) {
      const s = line[0];
      const sid = String(s._id);
      variants = [{ id: sid, productId: sid, name: s.name, size: String(s.size || s.quantity || product.size || product.quantity || '').trim() || '1 unit', price: Number(s.price ?? product.price ?? 0), originalPrice: Number(s.mrp ?? s.originalPrice ?? product.mrp ?? product.price ?? 0), ...pickImageFields(s) }];
    }
  } else if (embedded.length === 1) {
    variants = embedded;
  }
  if (variants.length === 0) {
    const pid = String(product._id);
    variants = [{ id: pid, productId: pid, name: product.name, size: String(product.size || product.quantity || '').trim() || '1 unit', price: Number(product.price || 0), originalPrice: Number(product.mrp ?? product.originalPrice ?? product.price ?? 0), ...pickImageFields(product) }];
  }

  let relatedProducts: LeanProduct[] = [];
  const similarSkus = String(product.similarProducts || '').split(/[,;\n\r]+/).map((s) => s.trim()).filter(Boolean);
  if (similarSkus.length > 0) {
    const docs = (await productsRepo.findBySkus(similarSkus)) as LeanProduct[];
    const bySku = new Map(docs.map((d) => [String(d.sku || ''), d]));
    relatedProducts = similarSkus.map((s) => bySku.get(s)).filter((d): d is LeanProduct => Boolean(d));
  } else if (Array.isArray(product.relatedProductIds) && product.relatedProductIds.length > 0) {
    relatedProducts = (await productsRepo.findByIds(product.relatedProductIds)) as LeanProduct[];
  } else if (product.hierarchyCode) {
    relatedProducts = (await productsRepo.findRelatedByHierarchyCode(product.hierarchyCode, product._id)) as LeanProduct[];
  }
  // One card per product line; pack SKUs collapse into variants on each card (dedupe by base title, max 8 lines).
  const relatedWithVariants = await enrichProductsWithVariants(relatedProducts, { maxProductLines: 8 });
  const relatedWithStock = await attachLiveSellableStock(relatedWithVariants, { storeId: storeId || null });

  const [enrichedProduct] = await attachLiveSellableStock(
    [{ ...product, images: normalizeImagesForClient(product), description: normalizeDescriptionForClient(product.description), deliveryInfo: product.deliveryInfo || '10-min delivery' }],
    { storeId: storeId || null },
  );

  return { product: enrichedProduct, variants, relatedProducts: relatedWithStock };
}
