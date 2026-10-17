import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { Page, type IPage } from './pages.model';
import { Collection } from '../collections/collections.model';
import { Banner } from '../banners/banners.model';
import { HomeSection, HomeSectionDefinition } from '../home/home.models';
import { Product } from '../products/products.model';
import { Category } from '../categories/categories.model';
import { z } from 'zod';
import { parseOrThrow } from '../admin/worker-approval.service';
import { createMediaFile, deleteMediaItem, listRemoteUploads, mediaKey, overlayMediaLabels, updateMediaItem, type VideoPlayback } from './cms.media.actions';
import { isTestBanner } from '../../utils/testBanner';

// ─── Overview ─────────────────────────────────────────────────────────────────

export async function getOverview(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const [pages, collections, banners] = await Promise.all([
      Page.countDocuments(),
      Collection.countDocuments(),
      Banner.countDocuments(),
    ]);
    res.status(200).json({ success: true, data: { pages, collections, banners } });
  } catch (error) {
    next(error);
  }
}

const PIPELINE_STAGES = new Set(['Draft', 'In review', 'Approved', 'Scheduled', 'Published', 'Archived']);
const CONTENT_SURFACES = new Set(['Customer app', 'Picker app', 'Rider app', 'HSD scanner', 'Web app', 'Shared media']);

function stampDate(value?: Date | string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function presentContent(item: {
  _id?: unknown;
  title?: string;
  slug?: string;
  status?: string;
  pipelineStage?: string;
  surface?: string;
  contentType?: string;
  placement?: string;
  authorName?: string;
  body?: string;
  scheduleStart?: Date | string | null;
  scheduleEnd?: Date | string | null;
  updatedAt?: Date | string;
  publishedAt?: Date | string;
}) {
  const stage = PIPELINE_STAGES.has(item.pipelineStage || '')
    ? item.pipelineStage
    : item.status === 'published'
      ? 'Published'
      : 'Draft';
  const start = item.scheduleStart ? stampDate(item.scheduleStart) : '';
  const end = item.scheduleEnd ? stampDate(item.scheduleEnd) : '';
  return {
    id: String(item._id),
    title: item.title || item.slug || 'Untitled',
    type: item.contentType || 'Page',
    placement: item.placement || '—',
    surface: CONTENT_SURFACES.has(item.surface || '') ? item.surface : 'Customer app',
    author: item.authorName || '—',
    schedule: start ? (end ? `${start} – ${end}` : start) : '—',
    updated: stampDate(item.updatedAt),
    stage,
    body: item.body || '',
    scheduleStart: item.scheduleStart ? new Date(item.scheduleStart).toISOString() : null,
    scheduleEnd: item.scheduleEnd ? new Date(item.scheduleEnd).toISOString() : null,
  };
}

function applyContentPatch(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.stage === 'string') {
    body.pipelineStage = body.stage;
    delete body.stage;
  }
  if (typeof body.type === 'string') {
    body.contentType = body.type;
    delete body.type;
  }
  if (typeof body.author === 'string') {
    body.authorName = body.author;
    delete body.author;
  }
  if (typeof body.pipelineStage === 'string' && !PIPELINE_STAGES.has(body.pipelineStage)) {
    delete body.pipelineStage;
  }
  if (typeof body.surface === 'string' && !CONTENT_SURFACES.has(body.surface)) {
    body.surface = 'Customer app';
  }
  if (body.pipelineStage === 'Published') {
    body.status = 'published';
    if (!body.publishedAt) body.publishedAt = new Date();
  } else if (typeof body.pipelineStage === 'string') {
    body.status = 'draft';
  }
  if (body.pipelineStage === 'Scheduled' && !body.scheduleStart) {
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
    body.scheduleStart = start;
    if (!body.scheduleEnd) body.scheduleEnd = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
  }
  for (const key of ['scheduleStart', 'scheduleEnd'] as const) {
    if (typeof body[key] === 'string' && body[key]) body[key] = new Date(String(body[key]));
    if (body[key] === '') body[key] = null;
  }
  return body;
}

// ─── Pages CRUD ───────────────────────────────────────────────────────────────

export async function listPages(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, search } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const pipeline = req.query.view === 'pipeline';
    const limit = Math.min(pipeline ? 500 : 100, parseInt(req.query.limit as string, 10) || (pipeline ? 500 : 20));
    const query: Record<string, unknown> = {};
    if (status) query.status = status;
    if (search) query.$or = [{ title: { $regex: search, $options: 'i' } }, { slug: { $regex: search, $options: 'i' } }];
    const [items, total] = await Promise.all([
      Page.find(query)
        .select('slug title status version publishedAt createdAt updatedAt pipelineStage surface contentType placement authorName body scheduleStart scheduleEnd')
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Page.countDocuments(query),
    ]);
    res.status(200).json({
      success: true,
      data: pipeline ? items.map((item) => presentContent(item)) : items,
      total,
      page,
      limit,
    });
  } catch (error) {
    next(error);
  }
}

export async function getPage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Page.findById(req.params.id).lean();
    if (!item) return next(new AppError('Page not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function createPage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = applyContentPatch({ ...req.body, createdBy: req.user?.userId });
    if (!body.slug) {
      const base = String(body.title || 'content')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'content';
      body.slug = `${base}-${Date.now().toString(36)}`;
    }
    if (!body.authorName) body.authorName = 'Admin';
    const item = await Page.create({
      slug: String(body.slug),
      title: String(body.title || ''),
      status: body.status === 'published' ? 'published' : 'draft',
      pipelineStage: typeof body.pipelineStage === 'string' ? body.pipelineStage as IPage['pipelineStage'] : 'Draft',
      surface: typeof body.surface === 'string' ? body.surface : 'Customer app',
      contentType: typeof body.contentType === 'string' ? body.contentType : 'Page',
      placement: typeof body.placement === 'string' ? body.placement : '',
      authorName: String(body.authorName || 'Admin'),
      body: typeof body.body === 'string' ? body.body : '',
      scheduleStart: body.scheduleStart instanceof Date ? body.scheduleStart : undefined,
      scheduleEnd: body.scheduleEnd instanceof Date ? body.scheduleEnd : undefined,
      createdBy: body.createdBy as IPage['createdBy'],
    });
    res.status(201).json({ success: true, data: presentContent(item.toObject()) });
  } catch (error) {
    next(error);
  }
}

export async function updatePage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = applyContentPatch({ ...req.body });
    delete body._id;
    if (body.status === 'published' && !body.publishedAt) body.publishedAt = new Date();
    const item = await Page.findByIdAndUpdate(req.params.id, { $set: body }, { new: true, runValidators: true }).lean();
    if (!item) return next(new AppError('Page not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, data: { ...item, ...presentContent(item) } });
  } catch (error) {
    next(error);
  }
}

export async function deletePage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Page.findByIdAndDelete(req.params.id);
    if (!item) return next(new AppError('Page not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, message: 'Page deleted' });
  } catch (error) {
    next(error);
  }
}

// ─── Collections CRUD ─────────────────────────────────────────────────────────

export async function listCollections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { search } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string, 10) || 20);
    const query: Record<string, unknown> = {};
    if (search) query.$or = [{ name: { $regex: search, $options: 'i' } }, { slug: { $regex: search, $options: 'i' } }];
    const [items, total] = await Promise.all([
      Collection.find(query).select('name slug type isActive imageUrl createdAt updatedAt').sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Collection.countDocuments(query),
    ]);
    res.status(200).json({ success: true, data: items, total, page, limit });
  } catch (error) {
    next(error);
  }
}

export async function createCollection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Collection.create(req.body);
    res.status(201).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function updateCollection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = { ...req.body };
    delete body._id;
    const item = await Collection.findByIdAndUpdate(req.params.id, body, { new: true, runValidators: true }).lean();
    if (!item) return next(new AppError('Collection not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function deleteCollection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Collection.findByIdAndDelete(req.params.id);
    if (!item) return next(new AppError('Collection not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, message: 'Collection deleted' });
  } catch (error) {
    next(error);
  }
}

// ─── Banners CRUD ─────────────────────────────────────────────────────────────

export async function listBanners(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { slot, isActive, search } = req.query as Record<string, string>;
    const query: Record<string, unknown> = {};
    if (slot) query.slot = slot;
    if (isActive !== undefined) query.isActive = isActive === 'true';
    if (search) query.title = { $regex: search, $options: 'i' };
    const items = await Banner.find(query).sort({ order: 1, createdAt: -1 }).lean();
    res.status(200).json({ success: true, data: items });
  } catch (error) {
    next(error);
  }
}

export async function createBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Banner.create(req.body);
    res.status(201).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function updateBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = { ...req.body };
    delete body._id;
    const item = await Banner.findByIdAndUpdate(req.params.id, body, { new: true, runValidators: true }).lean();
    if (!item) return next(new AppError('Banner not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function deleteBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await Banner.findByIdAndDelete(req.params.id);
    if (!item) return next(new AppError('Banner not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, message: 'Banner deleted' });
  } catch (error) {
    next(error);
  }
}

// ─── Home Sections ────────────────────────────────────────────────────────────

export async function listHomeSections(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const items = await HomeSectionDefinition.find().sort({ order: 1 }).lean();
    res.status(200).json({ success: true, data: items });
  } catch (error) {
    next(error);
  }
}

export async function createHomeSection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await HomeSectionDefinition.create(req.body);
    res.status(201).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function updateHomeSection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = { ...req.body };
    delete body._id;
    const item = await HomeSectionDefinition.findByIdAndUpdate(req.params.id, body, { new: true }).lean();
    if (!item) return next(new AppError('Section not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, data: item });
  } catch (error) {
    next(error);
  }
}

export async function deleteHomeSection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await HomeSectionDefinition.findByIdAndDelete(req.params.id);
    if (!item) return next(new AppError('Section not found', 404, 'NOT_FOUND'));
    res.status(200).json({ success: true, message: 'Section deleted' });
  } catch (error) {
    next(error);
  }
}

// ─── Upload stubs (ExcelJS not yet wired) ────────────────────────────────────

export async function uploadSkuMaster(_req: Request, res: Response): Promise<void> {
  // TODO: implement ExcelJS SKU master import
  res.status(200).json({ success: true, message: 'SKU master upload received. Processing not yet implemented.' });
}

export async function uploadCmsPages(_req: Request, res: Response): Promise<void> {
  // TODO: implement ExcelJS CMS pages import
  res.status(200).json({ success: true, message: 'CMS pages upload received. Processing not yet implemented.' });
}

export async function uploadContentHubMaster(_req: Request, res: Response): Promise<void> {
  // TODO: implement ExcelJS content-hub master import
  res.status(200).json({ success: true, message: 'Content hub master upload received. Processing not yet implemented.' });
}

export async function getContentHubImportJob(req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, data: { jobId: req.params.jobId, status: 'not_implemented' } });
}

export async function listContentHubImportRuns(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, data: [] });
}

export async function consolidateCatalogTaxonomy(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, message: 'Catalog taxonomy consolidation not yet implemented.' });
}

// ─── Media stubs ──────────────────────────────────────────────────────────────

export async function listMedia(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const fs = await import('fs');
    const path = await import('path');
    const { LifestyleItem, PromoBlock } = await import('../home/home.models');

    const [banners, products, promos, lifestyle, categories] = await Promise.all([
      Banner.find().select('title imageUrl bannerImageUrl thumbnailUrl videoUrl isActive updatedAt bannerId').lean(),
      Product.find({
        $or: [{ imageUrl: { $nin: ['', null] } }, { images: { $exists: true, $ne: [] } }],
      }).select('name sku imageUrl images isActive updatedAt').lean(),
      PromoBlock.find().select('imageUrl blockKey type isActive updatedAt').lean(),
      LifestyleItem.find().select('name title imageUrl isActive updatedAt').lean(),
      Category.find().select('name imageUrl cardImageUrl isActive updatedAt').lean(),
    ]);

    type MediaRow = {
      id: string;
      filename: string;
      format: string;
      dimensions: string;
      usedIn: string;
      uploadedBy: string;
      size: string;
      updated: string;
      imageUrl: string;
      status: { label: string; tone: 'green' | 'grey' | 'amber' };
      categories: string[];
      usageCount?: number;
      playback?: VideoPlayback;
    };
    type Usage = { name: string; active: boolean };

    const rows: MediaRow[] = [];
    const byKey = new Map<string, { row: MediaRow; usages: Usage[] }>();

    function formatOf(url: string): string {
      const clean = url.split('?')[0]?.toLowerCase() || '';
      if (clean.endsWith('.png')) return 'PNG';
      if (clean.endsWith('.webp')) return 'WEBP';
      if (clean.endsWith('.gif')) return 'GIF';
      if (clean.endsWith('.svg')) return 'SVG';
      if (clean.endsWith('.mp4')) return 'MP4';
      if (clean.endsWith('.webm')) return 'WEBM';
      if (clean.endsWith('.mov')) return 'MOV';
      if (clean.endsWith('.m4v')) return 'M4V';
      if (clean.endsWith('.ogv') || clean.endsWith('.ogg')) return 'OGV';
      if (clean.includes('youtube.com') || clean.includes('youtu.be')) return 'YOUTUBE';
      return 'JPEG';
    }

    function fileName(url: string, fallback: string): string {
      try {
        const part = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
        return part || fallback;
      } catch {
        return fallback;
      }
    }

    function stamp(value?: Date): string {
      if (!value) return '—';
      return new Date(value).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    }

    function pushRow(row: MediaRow, usage?: Usage) {
      if (!row.imageUrl.trim()) return;
      const key = mediaKey(row.imageUrl);
      const existing = byKey.get(key);
      if (existing) {
        if (usage) existing.usages.push(usage);
        for (const category of row.categories) {
          if (!existing.row.categories.includes(category)) existing.row.categories.push(category);
        }
        if (row.size !== '—') existing.row.size = row.size;
        return;
      }
      byKey.set(key, { row, usages: usage ? [usage] : [] });
      rows.push(row);
    }

    function finaliseUsage() {
      for (const { row, usages } of byKey.values()) {
        const names = [...new Set(usages.map((usage) => usage.name))];
        row.usageCount = usages.length;
        row.usedIn = names.length
          ? names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '')
          : 'Not used anywhere';
        const active = usages.some((usage) => usage.active);
        row.status = active ? { label: 'In use', tone: 'green' } : { label: 'Unused', tone: 'grey' };
        row.categories = row.categories.filter((category) => category !== 'Unused');
        if (!active) row.categories.push('Unused');
      }
    }

    for (const banner of banners) {
      const imageUrl = String(banner.imageUrl || banner.bannerImageUrl || banner.thumbnailUrl || '').trim();
      if (isTestBanner({ title: banner.title, bannerId: banner.bannerId, imageUrl, bannerImageUrl: banner.bannerImageUrl, thumbnailUrl: banner.thumbnailUrl })) {
        continue;
      }
      pushRow({
        id: `banner-${banner._id}`,
        filename: fileName(imageUrl, banner.title || banner.bannerId || 'Banner'),
        format: formatOf(imageUrl),
        dimensions: 'Banner',
        usedIn: banner.title || 'Home banner',
        uploadedBy: 'Catalog',
        size: '—',
        updated: stamp(banner.updatedAt),
        imageUrl,
        status: banner.isActive === false
          ? { label: 'Unused', tone: 'grey' }
          : { label: 'In use', tone: 'green' },
        categories: ['Banners'],
      }, { name: `Banner: ${banner.title || banner.bannerId || 'Home banner'}`, active: banner.isActive !== false });

      const videoUrl = String(banner.videoUrl || '').trim();
      if (videoUrl && mediaKey(videoUrl) !== mediaKey(imageUrl)) {
        pushRow({
          id: `video-${banner._id}`,
          filename: fileName(videoUrl, `${banner.title || 'Banner'} video`),
          format: formatOf(videoUrl),
          dimensions: 'Video',
          usedIn: banner.title || 'Home banner',
          uploadedBy: 'Catalog',
          size: '—',
          updated: stamp(banner.updatedAt),
          imageUrl: videoUrl,
          status: banner.isActive === false
            ? { label: 'Unused', tone: 'grey' }
            : { label: 'In use', tone: 'green' },
          categories: ['Banners'],
        }, { name: `Video: ${banner.title || banner.bannerId || 'Home banner'}`, active: banner.isActive !== false });
      }
    }

    for (const product of products as Array<{ _id: unknown; name?: string; sku?: string; imageUrl?: string; images?: string[]; isActive?: boolean; updatedAt?: Date }>) {
      const urls = [...new Set([product.imageUrl, ...(product.images || [])].map((url) => String(url || '').trim()).filter(Boolean))];
      urls.forEach((imageUrl, index) => {
        pushRow({
          id: `product-${product._id}-${index}`,
          filename: fileName(imageUrl, product.sku || product.name || 'Product'),
          format: formatOf(imageUrl),
          dimensions: 'Product',
          usedIn: product.name || 'Product',
          uploadedBy: 'Catalog',
          size: '—',
          updated: stamp(product.updatedAt),
          imageUrl,
          status: product.isActive === false ? { label: 'Unused', tone: 'grey' } : { label: 'In use', tone: 'green' },
          categories: ['Product & recipe'],
        }, { name: `Product: ${product.name || product.sku || 'Product'}`, active: product.isActive !== false });
      });
    }

    for (const block of promos) {
      const imageUrl = String(block.imageUrl || '').trim();
      if (isTestBanner({ title: block.blockKey, imageUrl })) continue;
      pushRow({
        id: `promo-${block._id}`,
        filename: fileName(imageUrl, block.blockKey || 'Promo'),
        format: formatOf(imageUrl),
        dimensions: 'Promo',
        usedIn: block.blockKey || 'Promo block',
        uploadedBy: 'Catalog',
        size: '—',
        updated: stamp((block as { updatedAt?: Date }).updatedAt),
        imageUrl,
        status: block.isActive === false ? { label: 'Unused', tone: 'grey' } : { label: 'In use', tone: 'green' },
        categories: ['Banners'],
      }, { name: `Promo: ${block.blockKey || 'Promo block'}`, active: block.isActive !== false });
    }

    for (const item of lifestyle) {
      const imageUrl = String(item.imageUrl || '').trim();
      pushRow({
        id: `lifestyle-${item._id}`,
        filename: fileName(imageUrl, item.title || item.name || 'Lifestyle'),
        format: formatOf(imageUrl),
        dimensions: 'Lifestyle',
        usedIn: item.title || item.name || 'Lifestyle',
        uploadedBy: 'Catalog',
        size: '—',
        updated: stamp((item as { updatedAt?: Date }).updatedAt),
        imageUrl,
        status: item.isActive === false ? { label: 'Unused', tone: 'grey' } : { label: 'In use', tone: 'green' },
        categories: ['Product & recipe'],
      }, { name: `Lifestyle: ${item.title || item.name || 'Lifestyle'}`, active: item.isActive !== false });
    }

    for (const category of categories as Array<{ _id: unknown; name?: string; imageUrl?: string; cardImageUrl?: string; isActive?: boolean; updatedAt?: Date }>) {
      const imageUrl = String(category.imageUrl || category.cardImageUrl || '').trim();
      pushRow({
        id: `category-${category._id}`,
        filename: fileName(imageUrl, category.name || 'Category'),
        format: formatOf(imageUrl),
        dimensions: 'Category',
        usedIn: category.name || 'Category',
        uploadedBy: 'Catalog',
        size: '—',
        updated: stamp(category.updatedAt),
        imageUrl,
        status: category.isActive === false ? { label: 'Unused', tone: 'grey' } : { label: 'In use', tone: 'green' },
        categories: ['Product & recipe'],
      }, { name: `Category: ${category.name || 'Category'}`, active: category.isActive !== false });
    }

    const folder = path.join(process.cwd(), 'uploads', 'home-banners');
    if (fs.existsSync(folder)) {
      const base = String(process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3333}`).replace(/\/$/, '');
      for (const name of fs.readdirSync(folder)) {
        if (isTestBanner({ filename: name, imageUrl: name })) continue;
        const imageUrl = `${base}/uploads/home-banners/${name}`;
        const stat = fs.statSync(path.join(folder, name));
        pushRow({
          id: `file-${name}`,
          filename: name,
          format: formatOf(name),
          dimensions: 'Upload',
          usedIn: 'Home banner upload',
          uploadedBy: 'Admin',
          size: stat.size >= 1024 * 1024
            ? `${(stat.size / (1024 * 1024)).toFixed(1)} MB`
            : `${Math.max(1, Math.round(stat.size / 1024))} KB`,
          updated: stamp(stat.mtime),
          imageUrl,
          status: { label: 'In use', tone: 'green' },
          categories: ['Banners'],
        });
      }
    }

    for (const remote of await listRemoteUploads()) {
      pushRow({
        id: remote.id,
        filename: remote.filename,
        format: formatOf(remote.imageUrl),
        dimensions: 'Upload',
        usedIn: 'Media library',
        uploadedBy: 'Admin',
        size: '—',
        updated: '—',
        imageUrl: remote.imageUrl,
        status: { label: 'Unused', tone: 'grey' },
        categories: [],
      });
    }

    finaliseUsage();
    res.status(200).json({ success: true, data: await overlayMediaLabels(rows) });
  } catch (error) {
    next(error);
  }
}

export async function createMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const storeOnly = req.body?.storeOnly === true || req.body?.storeOnly === '1' || req.body?.storeOnly === 'true';
    const data = await createMediaFile(req.file, {
      title: typeof req.body?.title === 'string' ? req.body.title : undefined,
      playback: req.body?.playback,
      storeOnly,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function updateMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await updateMediaItem(req.params.id, {
      title: req.body?.title,
      imageUrl: req.body?.imageUrl,
      currentUrl: req.body?.currentUrl,
      playback: req.body?.playback,
    });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function deleteMedia(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = parseOrThrow(z.object({ id: z.string().trim().min(1).max(300) }), req.params);
    const { url } = parseOrThrow(z.object({ url: z.string().trim().min(1).max(2048).optional() }), req.query);
    const data = await deleteMediaItem(id, url, req.user?.userId);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

// ─── Buttons (stub) ───────────────────────────────────────────────────────────

export async function listButtons(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, data: [] });
}

export async function createButton(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, message: 'Buttons not yet implemented.' });
}

export async function updateButton(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, message: 'Buttons not yet implemented.' });
}

export async function deleteButton(_req: Request, res: Response): Promise<void> {
  res.status(200).json({ success: true, message: 'Buttons not yet implemented.' });
}
