import { Router, type NextFunction, type Request, type Response } from 'express';
import { requirePermission } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { scopeKeys } from '../../middleware/scope.middleware';
import { PERMISSIONS } from '../../config/permissions';
import { AppError } from '../../utils/AppError';
import * as controller from './analytics.controller';
import * as exceptions from './exception-centre.controller';
import { rangeQuerySchema, exportQuerySchema, customReportSchema, pickerDrilldownQuerySchema } from './analytics.validation';

const router = Router();

/**
 * Every endpoint here is read-only (reports/aggregates, no state mutation — even the POST
 * `/custom-report` just runs a parameterized aggregation). Gated on the existing
 * `ANALYTICS_REPORTS_READ` permission (already declared in the permission registry for
 * darkstore/store_manager/finance/merch role defaults) rather than inventing a new one.
 */
router.use(requirePermission(PERMISSIONS.ANALYTICS_REPORTS_READ));

/** For aggregates that are not store-aware yet: a location-scoped caller would see every location. */
function globalOnly(req: Request, _res: Response, next: NextFunction): void {
  if (scopeKeys(req, 'darkstore') === null) return next();
  next(AppError.forbidden('This report covers every location and is only available to network-wide roles.', 'SCOPE_VIOLATION'));
}

router.get('/realtime', validate(rangeQuerySchema, 'query'), controller.getRealtimeMetrics);
router.get('/timeseries', validate(rangeQuerySchema, 'query'), controller.getTimeSeriesData);
router.get('/products', validate(rangeQuerySchema, 'query'), controller.getProductPerformance);
router.get('/categories', validate(rangeQuerySchema, 'query'), controller.getCategoryAnalytics);
router.get('/regional', validate(rangeQuerySchema, 'query'), controller.getRegionalPerformance);
router.get('/customers', validate(rangeQuerySchema, 'query'), controller.getCustomerMetrics);
router.get('/operational', validate(rangeQuerySchema, 'query'), controller.getOperationalMetrics);
router.get('/revenue', validate(rangeQuerySchema, 'query'), controller.getRevenueBreakdown);
router.get('/growth', validate(rangeQuerySchema, 'query'), controller.getGrowthTrends);
router.get('/peak-hours', validate(rangeQuerySchema, 'query'), controller.getPeakHours);
router.get('/funnel', controller.getConversionFunnel);
router.get('/payment-methods', validate(rangeQuerySchema, 'query'), controller.getPaymentMethods);
router.get('/store-operations', validate(rangeQuerySchema, 'query'), controller.getStoreOperations);

router.get('/live-alerts', controller.getLiveAlerts);
router.get('/live-exceptions', controller.getLiveExceptions);
router.get('/live-exceptions/owners', exceptions.listExceptionOwners);
router.post('/live-exceptions/:id/acknowledge', exceptions.acknowledgeException);
router.post('/live-exceptions/:id/assign', exceptions.assignException);
router.post('/live-exceptions/:id/resolve', exceptions.resolveException);
router.post('/live-exceptions/:id/escalate', exceptions.escalateException);
router.get('/scanner-live', controller.getScannerLive);
router.get('/orders-by-hour', validate(rangeQuerySchema, 'query'), controller.getOrdersByHour);
router.get('/rider-performance', globalOnly, validate(rangeQuerySchema, 'query'), controller.getRiderPerformance);
router.get('/pickers', globalOnly, validate(rangeQuerySchema, 'query'), controller.getPickerAnalytics);
router.get('/picker-drilldown/:pickerId', globalOnly, validate(pickerDrilldownQuerySchema, 'query'), controller.getPickerDrilldown);
router.get('/inventory-health', globalOnly, controller.getInventoryHealth);
router.get('/financial-summary', validate(rangeQuerySchema, 'query'), controller.getFinancialSummary);

router.post('/custom-report', globalOnly, validate(customReportSchema), controller.createCustomReport);

router.get('/export', validate(exportQuerySchema, 'query'), controller.exportReport);

export default router;
