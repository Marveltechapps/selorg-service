import type { Request, Response, NextFunction } from 'express';
import * as service from './analytics.service';
import { buildAnalyticsExport, renderCsv, renderPdf, renderXlsx, serializeBundle, type ExportReportId } from './analytics.export';
import type { RangeQuery, ExportQuery, CustomReportInput, PickerDrilldownQuery } from './analytics.validation';
import { applyStoreScope } from './admin-orders.controller';
import { darkStoreCandidates } from './staff-scope';
import { getBrand } from '../../config/brand';

function rangeOf(req: Request): RangeQuery['range'] {
  return (req.query as unknown as RangeQuery).range;
}

/** Location-scoped callers only see their own stores' orders; a warehouse-only scope matches none. */
export async function storeScope(req: Request): Promise<service.StoreScope> {
  const filter: Record<string, unknown> = {};
  await applyStoreScope(req, filter);
  return filter;
}

export async function getRealtimeMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRealtimeMetrics(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getTimeSeriesData(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getTimeSeriesData(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getProductPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getProductPerformance(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getCategoryAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getCategoryAnalytics(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getRegionalPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRegionalPerformance(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getCustomerMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getCustomerMetrics(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getOperationalMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getOperationalMetrics(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getRevenueBreakdown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRevenueBreakdown(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getGrowthTrends(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getGrowthTrends(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getPeakHours(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getPeakHours(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export function getConversionFunnel(req: Request, res: Response): void {
  res.json({ success: true, data: service.getConversionFunnel() });
}

export async function getPaymentMethods(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getPaymentMethods(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getStoreOperations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getStoreOperations(rangeOf(req), undefined, await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getOrdersByHour(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getOrdersByHour(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getRiderPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRiderPerformance(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getInventoryHealth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getInventoryHealth() });
  } catch (err) {
    next(err);
  }
}

export async function getFinancialSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getFinancialSummary(rangeOf(req), await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function createCustomReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await service.createCustomReport(req.body as CustomReportInput);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function exportReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { format = 'json', range, report = 'overview' } = req.query as unknown as ExportQuery;
    const bundle = await buildAnalyticsExport(report as ExportReportId, range, await storeScope(req));
    const filename = `${getBrand().fileNamePrefix}-${bundle.id}-${bundle.range}`;

    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
      res.send(renderCsv(bundle));
      return;
    }
    if (format === 'xlsx') {
      const body = await renderXlsx(bundle);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
      res.send(body);
      return;
    }
    if (format === 'pdf') {
      const body = await renderPdf(bundle);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);
      res.send(body);
      return;
    }

    res.setHeader('Content-Disposition', `attachment; filename="${filename}.json"`);
    res.json({ success: true, data: serializeBundle(bundle) });
  } catch (err) {
    next(err);
  }
}

export async function getLiveAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getLiveAlerts(await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getLiveExceptions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getLiveExceptions(await storeScope(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getScannerLive(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await service.getScannerLive();
    // Location scope: a store-scoped caller sees only devices and activity attributed to their
    // own stores. Rows with no store attribution cannot be proven theirs, so they are withheld.
    const allowed = await darkStoreCandidates(req);
    if (allowed !== null) {
      const own = new Set(allowed.map((v) => v.toLowerCase()));
      const mine = (store: unknown) => own.has(String(store ?? '').trim().toLowerCase());
      data.devices = data.devices.filter((d) => mine(d.store));
      data.logs = data.logs.filter((l) => mine(l.store));
      const today = new Date().toDateString();
      const todays = data.logs.filter((l) => l.at && new Date(l.at).toDateString() === today);
      data.summary = {
        scansToday: todays.filter((l) => l.action.startsWith('Item scan')).length,
        failedToday: todays.filter((l) => l.action.startsWith('Item scan') && l.tab === 'Exceptions').length,
        verifiedToday: todays.filter((l) => l.action === 'Order verify').length,
        openIssues: data.logs.filter((l) => l.status.label === 'Open').length,
      };
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getPickerAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getPickerAnalytics(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getPickerDrilldown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { startDate, endDate } = req.query as unknown as PickerDrilldownQuery;
    res.json({ success: true, data: await service.getPickerDrilldown(String(req.params.pickerId), startDate, endDate) });
  } catch (err) {
    next(err);
  }
}
