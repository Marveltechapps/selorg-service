import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Banner, type IContentItem } from '../banners/banners.model';
import { Product } from '../products/products.model';
import { Category } from '../categories/categories.model';
import { Collection } from '../collections/collections.model';
import { OnboardingPage } from '../onboarding/onboarding.model';
import { PricingCoupon } from '../coupons/coupon.model';
import { syncPublishedImageUrl } from '../home/home.publish.service';
import { recordAuditLog } from '../../services/audit.service';

const labelSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true, unique: true },
    label: { type: String, required: true },
  },
  { timestamps: true },
);

const MediaLabel =
  (mongoose.models.CmsMediaLabel as mongoose.Model<{ assetId: string; label: string }>) ||
  mongoose.model<{ assetId: string; label: string }>('CmsMediaLabel', labelSchema, 'cms_media_labels');

type Kind = 'banner' | 'product' | 'promo' | 'lifestyle' | 'category' | 'file';

function parseAssetId(id: string): { kind: Kind; ref: string; index: number } {
  const product = /^product-([a-f0-9]{24})-(\d+)$/i.exec(id);
  if (product) return { kind: 'product', ref: product[1]!, index: Number(product[2]) };
  const named = /^(banner|promo|lifestyle|category)-([a-f0-9]{24})$/i.exec(id);
  if (named) return { kind: named[1]!.toLowerCase() as Kind, ref: named[2]!, index: 0 };
  if (id.startsWith('file-')) {
    const name = id.slice('file-'.length);
    if (!name || name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw new AppError('Invalid media file', 400, 'INVALID_MEDIA');
    }
    return { kind: 'file', ref: name, index: 0 };
  }
  throw new AppError('Unknown media item', 404, 'NOT_FOUND');
}

function uploadsDir(): string {
  return path.join(process.cwd(), 'uploads', 'home-banners');
}

async function homeModels() {
  const { LifestyleItem, PromoBlock } = await import('../home/home.models');
  return { LifestyleItem, PromoBlock };
}

export async function overlayMediaLabels<T extends { id: string; filename: string }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const labels = await MediaLabel.find({ assetId: { $in: rows.map((row) => row.id) } }).lean();
  const byId = new Map(labels.map((row) => [row.assetId, row.label]));
  return rows.map((row) => {
    const label = byId.get(row.id);
    return label ? { ...row, filename: label } : row;
  });
}

export async function updateMediaItem(
  id: string,
  input: { title?: string; imageUrl?: string; currentUrl?: string },
): Promise<{ id: string }> {
  const asset = parseAssetId(id);
  const title = input.title?.trim();
  const nextUrl = input.imageUrl?.trim();
  const currentUrl = input.currentUrl?.trim();

  if (title) {
    await MediaLabel.findOneAndUpdate({ assetId: id }, { assetId: id, label: title }, { upsert: true, new: true });
    if (asset.kind === 'banner') await Banner.findByIdAndUpdate(asset.ref, { $set: { title } });
    if (asset.kind === 'lifestyle') {
      const { LifestyleItem } = await homeModels();
      await LifestyleItem.findByIdAndUpdate(asset.ref, { $set: { title, name: title } });
    }
  }

  if (nextUrl) {
    await replaceImage(asset, nextUrl, currentUrl);
  }

  return { id };
}

function sameMedia(value: unknown, match: string | RegExp, fromUrl: string): boolean {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (match instanceof RegExp) return match.test(value);
  return mediaKey(value) === mediaKey(fromUrl);
}

function rewriteContentItems(items: IContentItem[] | undefined, matches: (value: unknown) => boolean, nextUrl: string): boolean {
  let changed = false;
  for (const item of items || []) {
    if (matches(item.imageUrl)) {
      item.imageUrl = nextUrl;
      changed = true;
    }
    if (matches(item.videoUrl)) {
      item.videoUrl = nextUrl;
      changed = true;
    }
    if (item.nestedContentItems?.length && rewriteContentItems(item.nestedContentItems as IContentItem[], matches, nextUrl)) {
      changed = true;
    }
  }
  return changed;
}

/**
 * The media library dedupes one file across banners, products, categories and the
 * published home snapshot. A replace has to retarget every copy or the web app
 * and customer app keep showing the previous image.
 */
async function rewriteImageEverywhere(fromUrl: string, nextUrl: string): Promise<void> {
  const match = urlMatcher(fromUrl);
  const matches = (value: unknown) => sameMedia(value, match, fromUrl);
  const { LifestyleItem, PromoBlock } = await homeModels();

  const banners = await Banner.find({
    $or: [
      { imageUrl: match },
      { bannerImageUrl: match },
      { thumbnailUrl: match },
      { 'contentItems.imageUrl': match },
      { 'contentItems.nestedContentItems.imageUrl': match },
    ],
  });
  for (const banner of banners) {
    const fields = ['imageUrl', 'bannerImageUrl', 'thumbnailUrl'] as const;
    let changed = false;
    for (const field of fields) {
      if (matches(banner[field])) {
        banner[field] = nextUrl;
        changed = true;
      }
    }
    if (rewriteContentItems(banner.contentItems, matches, nextUrl)) {
      banner.markModified('contentItems');
      changed = true;
    }
    if (changed) await banner.save();
  }

  const products = await Product.find({
    $or: [{ imageUrl: match }, { images: match }, { thumbnailUrl: match }, { cardImageUrl: match }],
  });
  for (const product of products) {
    let changed = false;
    for (const field of ['imageUrl', 'thumbnailUrl', 'cardImageUrl'] as const) {
      if (matches(product[field])) {
        product[field] = nextUrl;
        changed = true;
      }
    }
    const images = (product.images || []).map(String);
    if (images.some((url) => matches(url))) {
      product.images = images.map((url) => (matches(url) ? nextUrl : url));
      changed = true;
    }
    if (changed) await product.save();
  }

  const categories = await Category.find({
    $or: [{ imageUrl: match }, { cardImageUrl: match }, { thumbnailUrl: match }, { bannerImage: match }],
  });
  for (const category of categories) {
    let changed = false;
    for (const field of ['imageUrl', 'cardImageUrl', 'thumbnailUrl', 'bannerImage'] as const) {
      if (matches(category[field])) {
        category[field] = nextUrl;
        changed = true;
      }
    }
    if (changed) await category.save();
  }

  await Promise.all([
    LifestyleItem.updateMany({ imageUrl: match }, { $set: { imageUrl: nextUrl } }),
    PromoBlock.updateMany({ imageUrl: match }, { $set: { imageUrl: nextUrl } }),
    Collection.updateMany({ imageUrl: match }, { $set: { imageUrl: nextUrl } }),
    OnboardingPage.updateMany({ imageUrl: match }, { $set: { imageUrl: nextUrl } }),
    PricingCoupon.updateMany({ bannerImageUrl: match }, { $set: { bannerImageUrl: nextUrl } }),
  ]);

  await syncPublishedImageUrl((url) => matches(url), nextUrl);

  const key = mediaKey(fromUrl);
  if (key.startsWith('upload:') && mediaKey(nextUrl) !== key) {
    const name = key.slice('upload:'.length);
    if (name && !name.includes('..') && !name.includes('/') && !name.includes('\\')) {
      const filePath = path.join(uploadsDir(), name);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  }
}

async function replaceImage(
  asset: { kind: Kind; ref: string; index: number },
  nextUrl: string,
  currentUrl?: string,
): Promise<void> {
  const candidates = await sourceUrls(asset);
  const requested = currentUrl?.trim();
  const fromUrl = requested
    ? candidates.find((candidate) => mediaKey(candidate) === mediaKey(requested)) || requested
    : asset.kind === 'product'
      ? candidates[asset.index]
      : candidates[0];
  if (!fromUrl) throw new AppError('That image is not attached to this asset any more — refresh and try again', 409, 'MEDIA_STALE');
  if (mediaKey(fromUrl) === mediaKey(nextUrl)) return;
  await rewriteImageEverywhere(fromUrl, nextUrl);
}

const UPLOAD_SEGMENT = '/uploads/home-banners/';

/** Dedupe key for a media URL: local uploads match by file name regardless of host. */
export function mediaKey(url: string): string {
  const clean = url.trim();
  const at = clean.indexOf(UPLOAD_SEGMENT);
  if (at >= 0) {
    const name = clean.slice(at + UPLOAD_SEGMENT.length).split(/[?#]/)[0] || '';
    if (name) return `upload:${decodeURIComponent(name)}`;
  }
  return clean;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Mongo matcher for every stored form of the asset URL. */
function urlMatcher(url: string): string | RegExp {
  const key = mediaKey(url);
  if (!key.startsWith('upload:')) return url.trim();
  const name = key.slice('upload:'.length);
  return new RegExp(`${escapeRegex(UPLOAD_SEGMENT)}(${escapeRegex(name)}|${escapeRegex(encodeURIComponent(name))})([?#].*)?$`);
}

function uniqueUrls(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map((value) => String(value || '').trim()).filter(Boolean))];
}

/** URLs the asset's source record exposes, in the order the media list uses. */
async function sourceUrls(asset: { kind: Kind; ref: string }): Promise<string[]> {
  if (asset.kind === 'banner') {
    const doc = await Banner.findById(asset.ref).select('imageUrl bannerImageUrl thumbnailUrl').lean();
    return doc ? uniqueUrls([doc.imageUrl, doc.bannerImageUrl, doc.thumbnailUrl]) : [];
  }
  if (asset.kind === 'product') {
    const doc = await Product.findById(asset.ref).select('imageUrl images').lean();
    return doc ? uniqueUrls([doc.imageUrl, ...((doc.images as string[] | undefined) || [])]) : [];
  }
  if (asset.kind === 'category') {
    const doc = await Category.findById(asset.ref).select('imageUrl cardImageUrl').lean();
    return doc ? uniqueUrls([doc.imageUrl, doc.cardImageUrl]) : [];
  }
  if (asset.kind === 'promo' || asset.kind === 'lifestyle') {
    const { LifestyleItem, PromoBlock } = await homeModels();
    const Model = (asset.kind === 'promo' ? PromoBlock : LifestyleItem) as unknown as mongoose.Model<{ imageUrl?: string }>;
    const doc = await Model.findById(asset.ref).select('imageUrl').lean();
    return doc ? uniqueUrls([doc.imageUrl]) : [];
  }
  return fs.existsSync(path.join(uploadsDir(), asset.ref)) ? [`${UPLOAD_SEGMENT}${asset.ref}`] : [];
}

export type MediaDeleteResult = {
  id: string;
  url: string;
  references: { banners: number; products: number; categories: number; promoBlocks: number; lifestyleItems: number };
  fileRemoved: boolean;
};

/**
 * Deletes an asset everywhere it is referenced so no record is left pointing at a removed image.
 * Promo blocks require an image, so blocks that only exist to show this asset are removed with it.
 */
export async function deleteMediaItem(
  id: string,
  currentUrl?: string,
  actorId?: string,
): Promise<MediaDeleteResult> {
  const asset = parseAssetId(id);
  if (asset.kind !== 'file' && !mongoose.isValidObjectId(asset.ref)) {
    throw new AppError('Invalid media item', 400, 'INVALID_MEDIA');
  }
  const candidates = await sourceUrls(asset);
  if (!candidates.length) throw new AppError('This asset no longer exists', 404, 'NOT_FOUND');

  const requested = currentUrl?.trim();
  const url = requested
    ? candidates.find((candidate) => mediaKey(candidate) === mediaKey(requested))
    : asset.kind === 'product' ? candidates[asset.index] : candidates[0];
  if (!url) throw new AppError('That image is not attached to this asset any more — refresh and try again', 409, 'MEDIA_STALE');

  const match = urlMatcher(url);
  const matches = (value: unknown) =>
    typeof value === 'string' && (match instanceof RegExp ? match.test(value) : value.trim() === match);
  const { LifestyleItem, PromoBlock } = await homeModels();

  const [banners, categories] = await Promise.all([
    Banner.countDocuments({ $or: [{ imageUrl: match }, { bannerImageUrl: match }, { thumbnailUrl: match }] }),
    Category.countDocuments({ $or: [{ imageUrl: match }, { cardImageUrl: match }] }),
  ]);
  await Promise.all([
    Banner.updateMany({ imageUrl: match }, { $set: { imageUrl: '' } }),
    Banner.updateMany({ bannerImageUrl: match }, { $set: { bannerImageUrl: '' } }),
    Banner.updateMany({ thumbnailUrl: match }, { $set: { thumbnailUrl: '' } }),
    Category.updateMany({ imageUrl: match }, { $set: { imageUrl: '' } }),
    Category.updateMany({ cardImageUrl: match }, { $set: { cardImageUrl: '' } }),
  ]);
  const [lifestyle, promos] = await Promise.all([
    LifestyleItem.updateMany({ imageUrl: match }, { $set: { imageUrl: '' } }).then((r) => r.modifiedCount),
    PromoBlock.deleteMany({ imageUrl: match }).then((r) => r.deletedCount),
  ]);

  const products = await Product.find({ $or: [{ imageUrl: match }, { images: match }] }).select('imageUrl images');
  for (const product of products) {
    product.images = (product.images || []).map(String).filter((value) => !matches(value));
    if (matches(product.imageUrl)) product.imageUrl = product.images[0] || '';
    await product.save();
  }

  let fileRemoved = false;
  const key = mediaKey(url);
  if (key.startsWith('upload:')) {
    const name = key.slice('upload:'.length);
    if (name && !name.includes('..') && !name.includes('/') && !name.includes('\\')) {
      const filePath = path.join(uploadsDir(), name);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        fileRemoved = true;
      }
    }
  }

  await MediaLabel.deleteMany({ assetId: id });

  const result: MediaDeleteResult = {
    id,
    url,
    references: { banners, products: products.length, categories, promoBlocks: promos, lifestyleItems: lifestyle },
    fileRemoved,
  };
  await recordAuditLog({
    module: 'cms-media',
    action: 'delete',
    entityType: 'media_asset',
    entityId: id,
    userId: actorId,
    severity: 'warning',
    details: { old: { url }, new: null, referencesCleared: result.references, fileRemoved },
  });
  return result;
}
