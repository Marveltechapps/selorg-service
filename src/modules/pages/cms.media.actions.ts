import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { uploadBufferToS3 } from '../../services/s3.service';
import { Banner, type IContentItem } from '../banners/banners.model';
import { Product } from '../products/products.model';
import { Category } from '../categories/categories.model';
import { Collection } from '../collections/collections.model';
import { OnboardingPage } from '../onboarding/onboarding.model';
import { PricingCoupon } from '../coupons/coupon.model';
import { syncPublishedImageUrl } from '../home/home.publish.service';
import { recordAuditLog } from '../../services/audit.service';
import { brandBucketFallback } from '../../config/brand';
import { allowLocalUploadFallback, hasS3Credentials } from '../../config/s3-credentials';

export type VideoPlayMode = 'autoplay' | 'click' | 'hover';

export interface VideoPlayback {
  mode: VideoPlayMode;
  muted: boolean;
  loop: boolean;
  controls: boolean;
  playsInline: boolean;
}

const PLAY_MODES = new Set<VideoPlayMode>(['autoplay', 'click', 'hover']);

const PLAYBACK_DEFAULTS: Record<VideoPlayMode, VideoPlayback> = {
  autoplay: { mode: 'autoplay', muted: true, loop: true, controls: false, playsInline: true },
  click: { mode: 'click', muted: false, loop: false, controls: true, playsInline: true },
  hover: { mode: 'hover', muted: true, loop: true, controls: false, playsInline: true },
};

const labelSchema = new mongoose.Schema(
  {
    assetId: { type: String, required: true, unique: true },
    label: { type: String, required: true },
    urlKey: { type: String, index: true },
    playback: {
      mode: { type: String, enum: ['autoplay', 'click', 'hover'] },
      muted: { type: Boolean },
      loop: { type: Boolean },
      controls: { type: Boolean },
      playsInline: { type: Boolean },
    },
  },
  { timestamps: true },
);

type MediaLabelDoc = {
  assetId: string;
  label: string;
  urlKey?: string;
  playback?: VideoPlayback;
};

const MediaLabel =
  (mongoose.models.CmsMediaLabel as mongoose.Model<MediaLabelDoc>) ||
  mongoose.model<MediaLabelDoc>('CmsMediaLabel', labelSchema, 'cms_media_labels');

type Kind = 'banner' | 'product' | 'promo' | 'lifestyle' | 'category' | 'file' | 'video';

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Accepts a playback object from JSON or a multipart string. Invalid input is dropped. */
export function normalizePlayback(input: unknown): VideoPlayback | undefined {
  const raw = typeof input === 'string'
    ? (() => { try { return JSON.parse(input) as unknown; } catch { return undefined; } })()
    : input;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const mode = String(record.mode || '') as VideoPlayMode;
  if (!PLAY_MODES.has(mode)) return undefined;
  const base = PLAYBACK_DEFAULTS[mode];
  return {
    mode,
    muted: boolOr(record.muted, base.muted),
    loop: boolOr(record.loop, base.loop),
    controls: boolOr(record.controls, base.controls),
    playsInline: boolOr(record.playsInline, base.playsInline),
  };
}

export function playbackOrDefault(input: unknown, fallback: VideoPlayMode = 'click'): VideoPlayback {
  return normalizePlayback(input) || { ...PLAYBACK_DEFAULTS[fallback] };
}

async function loadPlayback(urls: string[]): Promise<Map<string, VideoPlayback>> {
  const keys = [...new Set(urls.map((url) => mediaKey(url)).filter(Boolean))];
  if (!keys.length) return new Map();
  const docs = await MediaLabel.find({ urlKey: { $in: keys }, 'playback.mode': { $in: [...PLAY_MODES] } }).lean();
  const map = new Map<string, VideoPlayback>();
  for (const doc of docs) {
    const playback = normalizePlayback(doc.playback);
    if (doc.urlKey && playback) map.set(doc.urlKey, playback);
  }
  return map;
}

const VIDEO_FILE = /\.(mp4|webm|mov|m4v|ogv|ogg)(?:$|[?#])/i;

/** A banner whose image was replaced with a video file should play, not render as a broken picture. */
function promoteVideoCreative(item: Record<string, unknown>): void {
  if (String(item.videoUrl || '').trim()) return;
  const image = String(item.imageUrl || item.bannerImageUrl || item.thumbnailUrl || '').trim();
  if (image && VIDEO_FILE.test(image)) item.videoUrl = image;
}

/** Copies saved playback onto any object that carries a video URL. */
export async function applyPlaybackInPlace(groups: unknown[]): Promise<void> {
  const items: Record<string, unknown>[] = [];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (item && typeof item === 'object') items.push(item as Record<string, unknown>);
    }
  }
  for (const item of items) promoteVideoCreative(item);
  const urls = items
    .map((item) => String(item.videoUrl || item.bannerVideo || '').trim())
    .filter(Boolean);
  const byKey = await loadPlayback(urls);
  if (!byKey.size) return;
  for (const item of items) {
    const url = String(item.videoUrl || item.bannerVideo || '').trim();
    const playback = url ? byKey.get(mediaKey(url)) : undefined;
    if (playback) item.videoPlayback = playback;
  }
}

function parseAssetId(id: string): { kind: Kind; ref: string; index: number } {
  const product = /^product-([a-f0-9]{24})-(\d+)$/i.exec(id);
  if (product) return { kind: 'product', ref: product[1]!, index: Number(product[2]) };
  const video = /^video-([a-f0-9]{24})$/i.exec(id);
  if (video) return { kind: 'video', ref: video[1]!, index: 0 };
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
  const { LifestyleItem, PromoBlock, HomeSection } = await import('../home/home.models');
  return { LifestyleItem, PromoBlock, HomeSection };
}

export async function overlayMediaLabels<T extends { id: string; filename: string; imageUrl?: string }>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const ids = rows.map((row) => row.id);
  const keys = rows.map((row) => (row.imageUrl ? mediaKey(row.imageUrl) : '')).filter(Boolean);
  const labels = await MediaLabel.find({
    $or: [{ assetId: { $in: ids } }, ...(keys.length ? [{ urlKey: { $in: keys } }] : [])],
  }).lean();
  const byId = new Map(labels.map((row) => [row.assetId, row]));
  const byKey = new Map(labels.filter((row) => row.urlKey).map((row) => [row.urlKey!, row]));
  return rows.map((row) => {
    const meta = byId.get(row.id) || (row.imageUrl ? byKey.get(mediaKey(row.imageUrl)) : undefined);
    if (!meta) return row;
    const playback = normalizePlayback(meta.playback);
    return {
      ...row,
      ...(meta.label ? { filename: meta.label } : {}),
      ...(playback ? { playback } : {}),
    };
  });
}

async function savePlayback(assetId: string, url: string | undefined, playback: VideoPlayback, label?: string): Promise<void> {
  const urlKey = url?.trim() ? mediaKey(url) : undefined;
  const existing = await MediaLabel.findOne({ assetId }).select('label').lean();
  const set: Record<string, unknown> = { assetId, playback };
  if (label) set.label = label;
  else if (!existing?.label) set.label = 'Video';
  if (urlKey) set.urlKey = urlKey;
  await MediaLabel.findOneAndUpdate({ assetId }, { $set: set }, { upsert: true });
  if (urlKey) await MediaLabel.updateMany({ urlKey }, { $set: { playback } });
}

export async function updateMediaItem(
  id: string,
  input: { title?: string; imageUrl?: string; currentUrl?: string; playback?: unknown },
): Promise<{ id: string }> {
  const asset = parseAssetId(id);
  const title = input.title?.trim();
  const nextUrl = input.imageUrl?.trim();
  const currentUrl = input.currentUrl?.trim();
  const playback = normalizePlayback(input.playback);

  if (title) {
    await MediaLabel.findOneAndUpdate({ assetId: id }, { assetId: id, label: title }, { upsert: true, new: true });
    if (asset.kind === 'banner' || asset.kind === 'video') await Banner.findByIdAndUpdate(asset.ref, { $set: { title } });
    if (asset.kind === 'lifestyle') {
      const { LifestyleItem } = await homeModels();
      await LifestyleItem.findByIdAndUpdate(asset.ref, { $set: { title, name: title } });
    }
  }

  if (nextUrl) {
    await replaceImage(asset, nextUrl, currentUrl);
    await MediaLabel.updateOne({ assetId: id }, { $set: { urlKey: mediaKey(nextUrl) } });
  }

  if (playback) {
    await savePlayback(id, nextUrl || currentUrl, playback, title);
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
  const { LifestyleItem, PromoBlock, HomeSection } = await homeModels();

  const banners = await Banner.find({
    $or: [
      { imageUrl: match },
      { bannerImageUrl: match },
      { thumbnailUrl: match },
      { videoUrl: match },
      { 'contentItems.imageUrl': match },
      { 'contentItems.videoUrl': match },
      { 'contentItems.nestedContentItems.imageUrl': match },
      { 'contentItems.nestedContentItems.videoUrl': match },
    ],
  });
  for (const banner of banners) {
    const fields = ['imageUrl', 'bannerImageUrl', 'thumbnailUrl', 'videoUrl'] as const;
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
    if (changed && VIDEO_FILE.test(nextUrl) && !String(banner.videoUrl || '').trim()) {
      banner.videoUrl = nextUrl;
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
    HomeSection.updateMany({ videoUrl: match }, { $set: { videoUrl: nextUrl } }),
    Category.updateMany({ bannerVideo: match }, { $set: { bannerVideo: nextUrl } }),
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
  if (asset.kind === 'video') {
    const doc = await Banner.findById(asset.ref).select('videoUrl').lean();
    return doc ? uniqueUrls([doc.videoUrl]) : [];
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
  const { LifestyleItem, PromoBlock, HomeSection } = await homeModels();

  const [banners, categories] = await Promise.all([
    Banner.countDocuments({ $or: [{ imageUrl: match }, { bannerImageUrl: match }, { thumbnailUrl: match }, { videoUrl: match }] }),
    Category.countDocuments({ $or: [{ imageUrl: match }, { cardImageUrl: match }, { bannerVideo: match }] }),
  ]);
  await Promise.all([
    Banner.updateMany({ imageUrl: match }, { $set: { imageUrl: '' } }),
    Banner.updateMany({ bannerImageUrl: match }, { $set: { bannerImageUrl: '' } }),
    Banner.updateMany({ thumbnailUrl: match }, { $set: { thumbnailUrl: '' } }),
    Banner.updateMany({ videoUrl: match }, { $set: { videoUrl: '' } }),
    Category.updateMany({ imageUrl: match }, { $set: { imageUrl: '' } }),
    Category.updateMany({ cardImageUrl: match }, { $set: { cardImageUrl: '' } }),
    Category.updateMany({ bannerVideo: match }, { $set: { bannerVideo: '' } }),
    HomeSection.updateMany({ videoUrl: match }, { $set: { videoUrl: '' } }),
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

  await MediaLabel.deleteMany({ $or: [{ assetId: id }, { urlKey: key }] });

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

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 80 * 1024 * 1024;

type StoredKind = { ext: string; format: string; kind: 'image' | 'video' };

const UPLOAD_BY_MIME: Record<string, StoredKind> = {
  'image/jpeg': { ext: 'jpg', format: 'JPEG', kind: 'image' },
  'image/jpg': { ext: 'jpg', format: 'JPEG', kind: 'image' },
  'image/png': { ext: 'png', format: 'PNG', kind: 'image' },
  'image/webp': { ext: 'webp', format: 'WEBP', kind: 'image' },
  'image/gif': { ext: 'gif', format: 'GIF', kind: 'image' },
  'video/mp4': { ext: 'mp4', format: 'MP4', kind: 'video' },
  'video/webm': { ext: 'webm', format: 'WEBM', kind: 'video' },
  'video/quicktime': { ext: 'mov', format: 'MOV', kind: 'video' },
  'video/ogg': { ext: 'ogv', format: 'OGV', kind: 'video' },
  'video/x-m4v': { ext: 'm4v', format: 'M4V', kind: 'video' },
};

const UPLOAD_BY_EXT: Record<string, StoredKind> = {
  jpg: UPLOAD_BY_MIME['image/jpeg']!,
  jpeg: UPLOAD_BY_MIME['image/jpeg']!,
  png: UPLOAD_BY_MIME['image/png']!,
  webp: UPLOAD_BY_MIME['image/webp']!,
  gif: UPLOAD_BY_MIME['image/gif']!,
  mp4: UPLOAD_BY_MIME['video/mp4']!,
  webm: UPLOAD_BY_MIME['video/webm']!,
  mov: UPLOAD_BY_MIME['video/quicktime']!,
  ogv: UPLOAD_BY_MIME['video/ogg']!,
  ogg: UPLOAD_BY_MIME['video/ogg']!,
  m4v: UPLOAD_BY_MIME['video/x-m4v']!,
};

function describeUpload(file: Express.Multer.File): StoredKind | null {
  const mime = String(file.mimetype || '').toLowerCase();
  if (UPLOAD_BY_MIME[mime]) return UPLOAD_BY_MIME[mime];
  const suffix = path.extname(file.originalname || '').slice(1).toLowerCase();
  return UPLOAD_BY_EXT[suffix] || null;
}

function publicBase(): string {
  const base = process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3333}`;
  return String(base).replace(/\/$/, '');
}

async function storeMediaFile(file: Express.Multer.File): Promise<{ name: string; url: string; format: string; kind: 'image' | 'video' }> {
  const described = describeUpload(file);
  if (!described) {
    throw new AppError('Use a JPG, PNG, WEBP, GIF, MP4, WEBM, or MOV file', 400, 'INVALID_MEDIA');
  }
  const limit = described.kind === 'video' ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (file.buffer.length > limit) {
    throw new AppError(
      described.kind === 'video' ? 'Videos can be up to 80 MB' : 'Images can be up to 8 MB',
      400,
      'MEDIA_TOO_LARGE',
    );
  }
  const diskName = `${Date.now()}-${randomUUID().slice(0, 8)}.${described.ext}`;
  const mime = file.mimetype && file.mimetype !== 'application/octet-stream'
    ? file.mimetype
    : described.kind === 'video' ? `video/${described.ext === 'mov' ? 'quicktime' : described.ext}` : `image/${described.ext === 'jpg' ? 'jpeg' : described.ext}`;
  const bucket = process.env.AWS_S3_BUCKET_PRODUCT_IMAGES || brandBucketFallback('productImages');

  if (hasS3Credentials()) {
    try {
      const url = await uploadBufferToS3(file.buffer, bucket, 'home-banners', diskName, mime);
      return { name: diskName, url, format: described.format, kind: described.kind };
    } catch (err) {
      if (!allowLocalUploadFallback()) throw err;
      logger.warn('[cms-media] S3 upload failed, storing the file locally', { error: (err as Error).message });
    }
  }

  if (!allowLocalUploadFallback()) {
    throw new AppError('S3 upload is required for this brand in production', 500, 'S3_REQUIRED');
  }
  const folder = uploadsDir();
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, diskName), file.buffer);
  return {
    name: diskName,
    url: `${publicBase()}/uploads/home-banners/${diskName}`,
    format: described.format,
    kind: described.kind,
  };
}

/** Cloud uploads are not in the local folder, so the library has to read them from saved labels. */
export async function listRemoteUploads(): Promise<Array<{ id: string; filename: string; imageUrl: string }>> {
  const docs = await MediaLabel.find({ urlKey: /^https?:\/\//i, assetId: /^file-/ }).select('assetId label urlKey').lean();
  return docs
    .filter((doc) => doc.urlKey && doc.assetId)
    .map((doc) => ({ id: doc.assetId, filename: doc.label || doc.assetId, imageUrl: doc.urlKey! }));
}

export async function createMediaFile(
  file: Express.Multer.File | undefined,
  input: { title?: string; playback?: unknown; storeOnly?: boolean },
): Promise<{ id: string; filename: string; format: string; imageUrl: string; playback?: VideoPlayback }> {
  if (!file?.buffer?.length) throw new AppError('Choose a file to upload', 400, 'INVALID_MEDIA');
  const stored = await storeMediaFile(file);
  const original = path.basename(file.originalname || '').trim();
  const title = input.title?.trim() || original || stored.name;
  if (input.storeOnly) {
    return { id: `file-${stored.name}`, filename: title, format: stored.format, imageUrl: stored.url };
  }
  const playback = stored.kind === 'video' ? playbackOrDefault(input.playback) : undefined;
  const id = `file-${stored.name}`;
  await MediaLabel.findOneAndUpdate(
    { assetId: id },
    {
      assetId: id,
      label: title,
      urlKey: mediaKey(stored.url),
      ...(playback ? { playback } : {}),
    },
    { upsert: true, new: true },
  );
  return { id, filename: title, format: stored.format, imageUrl: stored.url, ...(playback ? { playback } : {}) };
}
