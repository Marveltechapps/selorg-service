import mongoose from 'mongoose';
import { Category } from './categories.model';
import { Product } from '../products/products.model';
import { StoreInventory } from '../products/store-inventory.model';
import { Banner } from '../banners/banners.model';
import { getBrandId } from '../../config/brand';
import { categoryDisplaySort } from './categories.sort';

export function findTopLevelActiveCategories() {
  return Category.find({ isActive: true, parentId: { $in: [null, undefined] } }).sort(categoryDisplaySort()).lean();
}

export function findAllCategories() {
  return Category.find({}).sort(categoryDisplaySort()).lean();
}

export function findCategoryByIdActive(id: string) {
  return Category.findOne({ _id: id, isActive: true }).lean();
}

export function findSubcategories(parentId: unknown) {
  return Category.find({ parentId, isActive: true }).sort(categoryDisplaySort()).lean();
}

export function findCategoryBySlugL1(slugNorm: string) {
  return Category.findOne({ slug: slugNorm, isActive: true, level: 1 }).lean();
}

export function findCategoryByNameL1(nameRegex: RegExp) {
  return Category.findOne({ isActive: true, level: 1, name: nameRegex }).lean();
}

export function findTopCategoryByName(nameRegex: RegExp) {
  return Category.findOne({ isActive: true, parentId: { $in: [null, undefined] }, name: nameRegex }).lean();
}

export function findAliasTopCategoryIds(slug: string, nameRegex: RegExp, excludeId: unknown) {
  return Category.find({ parentId: { $in: [null, undefined] }, $or: [{ slug }, { name: nameRegex }] })
    .select('_id')
    .lean()
    .then((docs) => docs.map((c) => c._id).filter((id) => String(id) !== String(excludeId)));
}

export function findSubcategoriesByParentIds(parentIds: unknown[]) {
  return Category.find({ parentId: { $in: parentIds }, isActive: true }).select('_id name slug hierarchyCodes').lean();
}

export function findCategoryByIdBasic(id: string) {
  return Category.findById(id).select('_id name slug').lean();
}

export function countStyleProducts(filter: Record<string, unknown>) {
  return Product.countDocuments({ classification: 'Style', isActive: true, isSaleable: true, ...filter });
}

export function findProductsPaged(query: Record<string, unknown>, sort: Record<string, 1 | -1>, skip: number, limit: number) {
  return Product.find(query)
    .sort(sort)
    .skip(skip)
    .limit(limit)
    .select('_id sku name size tag price mrp taxPercent imageUrl thumbnailUrl cardImageUrl images isSaleable isActive status stock stockQuantity fixedStock categoryId subcategoryId maxOrderLimit cleanFood rating ratingCount')
    .lean();
}

export function countProducts(query: Record<string, unknown>) {
  return Product.countDocuments(query);
}

/** Full-catalog filter counts for the current category query (not the loaded page). */
export async function countListingFacets(query: Record<string, unknown>): Promise<{
  price: Record<string, number>;
  inStock: number;
  onOffer: number;
  rating: Record<string, number>;
}> {
  const price = () => ({ $ifNull: ['$price', 0] });
  const [row] = await Product.aggregate<{
    under50: number;
    band50to150: number;
    band150to300: number;
    above300: number;
    inStock: number;
    onOffer: number;
    rating4: number;
    rating3: number;
    rating2: number;
  }>([
    { $match: query },
    {
      $group: {
        _id: null,
        under50: { $sum: { $cond: [{ $lt: [price(), 50] }, 1, 0] } },
        band50to150: {
          $sum: { $cond: [{ $and: [{ $gte: [price(), 50] }, { $lte: [price(), 150] }] }, 1, 0] },
        },
        band150to300: {
          $sum: { $cond: [{ $and: [{ $gt: [price(), 150] }, { $lte: [price(), 300] }] }, 1, 0] },
        },
        above300: { $sum: { $cond: [{ $gt: [price(), 300] }, 1, 0] } },
        inStock: {
          $sum: {
            $cond: [
              {
                $or: [
                  { $gt: [{ $ifNull: ['$stock', 0] }, 0] },
                  { $gt: [{ $ifNull: ['$stockQuantity', 0] }, 0] },
                ],
              },
              1,
              0,
            ],
          },
        },
        onOffer: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $gt: [{ $ifNull: ['$mrp', 0] }, 0] },
                  { $gt: ['$mrp', price()] },
                ],
              },
              1,
              0,
            ],
          },
        },
        rating4: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$rating', 0] }, 4] }, 1, 0] } },
        rating3: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$rating', 0] }, 3] }, 1, 0] } },
        rating2: { $sum: { $cond: [{ $gte: [{ $ifNull: ['$rating', 0] }, 2] }, 1, 0] } },
      },
    },
  ]);

  return {
    price: {
      under50: row?.under50 ?? 0,
      '50to150': row?.band50to150 ?? 0,
      '150to300': row?.band150to300 ?? 0,
      above300: row?.above300 ?? 0,
    },
    inStock: row?.inStock ?? 0,
    onOffer: row?.onOffer ?? 0,
    rating: {
      '4': row?.rating4 ?? 0,
      '3': row?.rating3 ?? 0,
      '2': row?.rating2 ?? 0,
    },
  };
}

/** Rows for `planStoreSearch`. Sodakku also needs the sold-out rows, because those are the ones it hides. */
export function findStoreListingRows(storeId: string, limit?: number) {
  const filter = getBrandId() === 'sodakku' ? { storeId } : { storeId, isAvailable: true, quantity: { $gt: 0 } };
  const q = StoreInventory.find(filter)
    .select('productId quantity reservedQty isAvailable')
    .lean();
  if (limit && limit > 0) q.limit(limit);
  return q;
}

export function findCategoryBanners(categoryId: unknown) {
  return Banner.find({ slot: 'category', categoryId, isActive: true }).sort({ order: 1 }).lean();
}

export function findProductsForCategoryPayload(filter: Record<string, unknown>, limit: number) {
  return Product.find(filter).sort({ sortOrder: 1, order: 1, createdAt: -1 }).limit(limit).lean();
}

export function isValidObjectId(id?: string | null): boolean {
  if (!id || typeof id !== 'string') return false;
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}
