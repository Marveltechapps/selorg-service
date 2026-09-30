import type { Request, Response, NextFunction } from 'express';
import * as service from './analytics.service';
import { buildAnalyticsExport, renderCsv, renderPdf, renderXlsx, serializeBundle, type ExportReportId } from './analytics.export';
import type { RangeQuery, ExportQuery, CustomReportInput, PickerDrilldownQuery } from './analytics.validation';

function rangeOf(req: Request): RangeQuery['range'] {
  return (req.query as unknown as RangeQuery).range;
}

export async function getRealtimeMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRealtimeMetrics(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getTimeSeriesData(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getTimeSeriesData(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getProductPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getProductPerformance(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getCategoryAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getCategoryAnalytics(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getRegionalPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRegionalPerformance(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getCustomerMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getCustomerMetrics(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getOperationalMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getOperationalMetrics(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getRevenueBreakdown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getRevenueBreakdown(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getGrowthTrends(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getGrowthTrends(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getPeakHours(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getPeakHours(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export function getConversionFunnel(req: Request, res: Response): void {
  res.json({ success: true, data: service.getConversionFunnel() });
}

export async function getPaymentMethods(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getPaymentMethods(rangeOf(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getOrdersByHour(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getOrdersByHour(rangeOf(req)) });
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
    res.json({ success: true, data: await service.getFinancialSummary(rangeOf(req)) });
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
    const bundle = await buildAnalyticsExport(report as ExportReportId, range);
    const filename = `selorg-${bundle.id}-${bundle.range}`;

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

export async function getLiveAlerts(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getLiveAlerts() });
  } catch (err) {
    next(err);
  }
}

export async function getLiveExceptions(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getLiveExceptions() });
  } catch (err) {
    next(err);
  }
}

export async function assignLiveException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const owner = String((req.body as { owner?: string } | undefined)?.owner || '');
    res.json({ success: true, data: await service.assignLiveException(req.params.id, owner) });
  } catch (err) {
    next(err);
  }
}

export async function getScannerLive(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: await service.getScannerLive() });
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
