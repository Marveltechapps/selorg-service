import type { Request, Response, NextFunction } from 'express';
import { appConfig } from '../../config/env';
import { ResponseFormatter } from '../../utils/response';
import { cacheService, CatalogCacheKeys } from '../../utils/cache';
import { publishPromotionsUpdate } from '../../services/realtime.service';
import * as bannersService from './banners.service';

async function invalidateBannerList(): Promise<void> {
  await Promise.all([
    cacheService.del(CatalogCacheKeys.bannersList),
    cacheService.del(CatalogCacheKeys.homeShared),
  ]);
}

export async function getBannerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await bannersService.getBannerById(req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function listBanners(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ttl = appConfig.disableCache ? 0 : appConfig.cache.customer.home;
    const data = await cacheService.getOrLoad(CatalogCacheKeys.bannersList, ttl, async () => {
      const { Banner } = await import('./banners.model');
      return Banner.find().sort({ order: 1, createdAt: -1 }).select('-__v').lean();
    });
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function createBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Banner } = await import('./banners.model');
    const banner = await Banner.create(req.body);
    await invalidateBannerList();
    if (banner.isActive !== false) await bannersService.registerBannerInHomeSection(banner);
    publishPromotionsUpdate({ section: 'banners', action: 'create' });
    res.status(201).json({ success: true, data: banner });
  } catch (err) { next(err); }
}

export async function updateBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Banner } = await import('./banners.model');
    const banner = await Banner.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true }).lean();
    await invalidateBannerList();
    if (!banner) { res.status(404).json({ success: false, message: 'Banner not found' }); return; }
    if (banner.isActive === false) await bannersService.unregisterBannerFromHomeSections(String(banner._id));
    else await bannersService.registerBannerInHomeSection(banner);
    publishPromotionsUpdate({ section: 'banners', action: 'update' });
    res.json({ success: true, data: banner });
  } catch (err) { next(err); }
}

export async function deleteBanner(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Banner } = await import('./banners.model');
    await Banner.findByIdAndDelete(req.params.id);
    await invalidateBannerList();
    await bannersService.unregisterBannerFromHomeSections(req.params.id);
    publishPromotionsUpdate({ section: 'banners', action: 'delete' });
    res.json({ success: true, message: 'Banner deleted' });
  } catch (err) { next(err); }
}

export async function reorderBanners(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { Banner } = await import('./banners.model');
    const { order } = req.body as { order: { id: string; position: number }[] };
    if (Array.isArray(order)) {
      await Promise.all(order.map((item) => Banner.findByIdAndUpdate(item.id, { $set: { order: item.position } })));
      await invalidateBannerList();
    }
    publishPromotionsUpdate({ section: 'banners', action: 'reorder' });
    res.json({ success: true, message: 'Banners reordered' });
  } catch (err) { next(err); }
}
