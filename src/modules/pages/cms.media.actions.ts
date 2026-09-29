import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { Banner } from '../banners/banners.model';
import { Product } from '../products/products.model';
import { Category } from '../categories/categories.model';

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

function clearMatching(current: string | undefined, target: string | undefined): string {
  if (!target) return '';
  return current === target ? '' : current || '';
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

async function replaceImage(
  asset: { kind: Kind; ref: string; index: number },
  nextUrl: string,
  currentUrl?: string,
): Promise<void> {
  if (asset.kind === 'banner') {
    const banner = await Banner.findById(asset.ref);
    if (!banner) throw new AppError('Banner not found', 404, 'NOT_FOUND');
    const fields = ['imageUrl', 'bannerImageUrl', 'thumbnailUrl'] as const;
    let changed = false;
    for (const field of fields) {
      const value = String(banner[field] || '');
      if (!currentUrl || value === currentUrl) {
        banner[field] = nextUrl;
        changed = true;
      }
    }
    if (!changed) banner.imageUrl = nextUrl;
    await banner.save();
    return;
  }

  if (asset.kind === 'product') {
    const product = await Product.findById(asset.ref);
    if (!product) throw new AppError('Product not found', 404, 'NOT_FOUND');
    const images = (product.images || []).map((url) => String(url));
    if (currentUrl) {
      product.images = images.map((url) => (url === currentUrl ? nextUrl : url));
      if (product.imageUrl === currentUrl) product.imageUrl = nextUrl;
    } else if (images[asset.index]) {
      images[asset.index] = nextUrl;
      product.images = images;
    } else {
      product.imageUrl = nextUrl;
    }
    await product.save();
    return;
  }

  if (asset.kind === 'category') {
    const category = await Category.findById(asset.ref);
    if (!category) throw new AppError('Category not found', 404, 'NOT_FOUND');
    if (!currentUrl || category.imageUrl === currentUrl) category.imageUrl = nextUrl;
    if (currentUrl && category.cardImageUrl === currentUrl) category.cardImageUrl = nextUrl;
    if (!category.imageUrl && !category.cardImageUrl) category.imageUrl = nextUrl;
    await category.save();
    return;
  }

  if (asset.kind === 'promo') {
    const { PromoBlock } = await homeModels();
    const doc = await PromoBlock.findById(asset.ref);
    if (!doc) throw new AppError('Media source not found', 404, 'NOT_FOUND');
    doc.imageUrl = nextUrl;
    await doc.save();
    return;
  }

  if (asset.kind === 'lifestyle') {
    const { LifestyleItem } = await homeModels();
    const doc = await LifestyleItem.findById(asset.ref);
    if (!doc) throw new AppError('Media source not found', 404, 'NOT_FOUND');
    doc.imageUrl = nextUrl;
    await doc.save();
    return;
  }

  const filePath = path.join(uploadsDir(), asset.ref);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

export async function deleteMediaItem(id: string, currentUrl?: string): Promise<{ id: string }> {
  const asset = parseAssetId(id);
  const target = currentUrl?.trim();

  if (asset.kind === 'banner') {
    const banner = await Banner.findById(asset.ref);
    if (!banner) throw new AppError('Banner not found', 404, 'NOT_FOUND');
    banner.imageUrl = clearMatching(banner.imageUrl, target || banner.imageUrl);
    banner.bannerImageUrl = clearMatching(banner.bannerImageUrl, target || banner.bannerImageUrl);
    banner.thumbnailUrl = clearMatching(banner.thumbnailUrl, target || banner.thumbnailUrl);
    await banner.save();
  } else if (asset.kind === 'product') {
    const product = await Product.findById(asset.ref);
    if (!product) throw new AppError('Product not found', 404, 'NOT_FOUND');
    const images = (product.images || []).map((url) => String(url));
    const removeUrl = target || images[asset.index] || product.imageUrl;
    product.images = images.filter((url) => url !== removeUrl);
    if (product.imageUrl === removeUrl) product.imageUrl = product.images[0] || '';
    await product.save();
  } else if (asset.kind === 'category') {
    const category = await Category.findById(asset.ref);
    if (!category) throw new AppError('Category not found', 404, 'NOT_FOUND');
    if (!target || category.imageUrl === target) category.imageUrl = '';
    if (!target || category.cardImageUrl === target) category.cardImageUrl = '';
    await category.save();
  } else if (asset.kind === 'promo') {
    const { PromoBlock } = await homeModels();
    const doc = await PromoBlock.findByIdAndDelete(asset.ref);
    if (!doc) throw new AppError('Media source not found', 404, 'NOT_FOUND');
  } else if (asset.kind === 'lifestyle') {
    const { LifestyleItem } = await homeModels();
    const doc = await LifestyleItem.findById(asset.ref);
    if (!doc) throw new AppError('Media source not found', 404, 'NOT_FOUND');
    doc.imageUrl = '';
    await doc.save();
  } else {
    const filePath = path.join(uploadsDir(), asset.ref);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }

  await MediaLabel.deleteOne({ assetId: id });
  return { id };
}
