import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import * as providerConfigService from './logistics.provider-config.service';

/**
 * GET /admin/providers
 * Lists all logistics provider configurations sorted by priority.
 */
export async function listProviders(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await providerConfigService.listConfigs();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /admin/providers/:id
 * Updates isActive and/or priority on a single provider config.
 */
export async function patchProvider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body as { isActive?: boolean; priority?: number };
    const patch: { isActive?: boolean; priority?: number } = {};
    if (typeof body.isActive === 'boolean') patch.isActive = body.isActive;
    if (typeof body.priority === 'number') patch.priority = body.priority;

    const data = await providerConfigService.updateConfig(req.params.id, patch);
    if (!data) {
      throw new AppError('Provider config not found', 404, 'NOT_FOUND');
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/providers/:id/reorder
 * Moves a provider config up or down in the priority order.
 * Body: { direction: 'up' | 'down' }
 */
export async function reorderProvider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { direction } = req.body as { direction: 'up' | 'down' };
    const data = await providerConfigService.reorderConfig(req.params.id, direction);
    if (!data) {
      throw new AppError('Provider config not found', 404, 'NOT_FOUND');
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin/analytics/cost-per-route
 * Returns aggregated cost-per-km data for the given date range.
 * Query: { from: Date, to: Date }
 *
 * NOTE: Full analytics implementation (LogisticsMetric aggregation) can be wired in
 * when the analytics service is ported. Currently returns a placeholder.
 */
export async function costPerRoute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { from, to } = req.query as { from?: string; to?: string };
    // TODO: wire up LogisticsMetric aggregation service
    res.json({
      success: true,
      data: { from, to, note: 'Analytics service not yet wired — port logisticsAnalytics.service.js to enable' },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin/analytics/sla-breaches
 * Returns orders that breached SLA thresholds.
 *
 * NOTE: Full analytics implementation pending.
 */
export async function slaBreaches(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // TODO: wire up LogisticsMetric aggregation service
    res.json({
      success: true,
      data: { note: 'Analytics service not yet wired — port logisticsAnalytics.service.js to enable' },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin/analytics/kpis
 * Returns dashboard KPIs: total orders, delivery rate, avg fare, etc.
 *
 * NOTE: Full analytics implementation pending.
 */
export async function kpis(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // TODO: wire up LogisticsMetric aggregation service
    res.json({
      success: true,
      data: { note: 'Analytics service not yet wired — port logisticsAnalytics.service.js to enable' },
    });
  } catch (err) {
    next(err);
  }
}
