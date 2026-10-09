import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import * as ctrl from './rider.controller';
import { scopeKeys } from '../../middleware/scope.middleware';
import { AppError } from '../../utils/AppError';

/**
 * Dispatch endpoints that filter by the caller's stores. Everything else on this router works
 * across the whole network (fleet, clusters, auto-assign rules, HR, legacy rider records), so a
 * store-scoped caller is refused rather than shown other locations' data.
 */
const STORE_AWARE = [
  /^\/dispatch\/live-orders$/,
  /^\/dispatch\/unassigned(\/count)?$/,
  /^\/dispatch\/map\/(riders|orders)$/,
  /^\/dispatch\/assign$/,
  /^\/live-positions$/,
  /^\/orders\/[^/]+\/assign$/,
  /^\/compliance$/,
];

function networkWideUnlessStoreAware(req: Request, _res: Response, next: NextFunction): void {
  if (scopeKeys(req, 'darkstore') === null) return next();
  if (STORE_AWARE.some((pattern) => pattern.test(req.path))) return next();
  next(AppError.forbidden('This dispatch view covers every location and is only available to network-wide roles.', 'SCOPE_VIOLATION'));
}

const router = Router();

// Health
router.get('/health', (_req, res) => res.status(200).json({ ok: true, service: 'rider', timestamp: new Date().toISOString() }));

// ─── Legal (public, rider-app facing) ────────────────────────────────────────
router.get('/legal/config', ctrl.getLegalConfig);
router.get('/legal/terms', ctrl.getLegalTerms);
router.get('/legal/privacy', ctrl.getLegalPrivacy);

// Overview
router.get('/summary', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getSummary);
router.get('/dashboard/counts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getDashboardCounts);

// Search
router.get('/search', authenticateAdmin, networkWideUnlessStoreAware, ctrl.search);

// ─── Dispatch ──────────────────────────────────────────────────────────────────
router.get('/dispatch/live-orders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listLiveOrders);
router.get('/dispatch/unassigned', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listUnassignedOrders);
router.get('/dispatch/unassigned/count', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getUnassignedOrdersCount);
router.get('/dispatch/map', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getMapData);
router.get('/dispatch/map/riders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getMapRiders);
router.get('/dispatch/incidents', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listDispatchIncidents);
router.post('/dispatch/riders/:id/break', authenticateAdmin, networkWideUnlessStoreAware, ctrl.setRiderBreak);
router.post('/dispatch/riders/:id/incident', authenticateAdmin, networkWideUnlessStoreAware, ctrl.raiseRiderIncident);
router.post('/dispatch/riders/:id/settlement', authenticateAdmin, networkWideUnlessStoreAware, ctrl.approveRiderSettlement);
router.get('/dispatch/map/orders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getMapOrders);
router.get('/dispatch/orders/:orderId/recommendations', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRecommendedRiders);
router.get('/dispatch/orders/:orderId/assignment', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getOrderAssignmentDetails);
router.post('/dispatch/assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.assignOrder);
router.post('/dispatch/batch-assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.batchAssignOrders);
router.post('/dispatch/batch-assign-by-store', authenticateAdmin, networkWideUnlessStoreAware, ctrl.batchAssignByStore);
router.get('/live-positions', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getLiveRiderPositions);
router.post('/dispatch/auto-assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.autoAssignOrders);
router.post('/dispatch/simulate', authenticateAdmin, networkWideUnlessStoreAware, ctrl.simulateAutoAssign);
router.post('/dispatch/manual-order', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createManualOrder);
router.get('/dispatch/auto-assign/rules', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getAutoAssignRules);
router.put('/dispatch/auto-assign/rules', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateAutoAssignRule);
router.get('/dispatch/group-delivery', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listGroupDeliveryOrders);
router.get('/dispatch/group-delivery/filter-options', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getGroupDeliveryFilterOptions);
router.get('/dispatch/group-orders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.groupOrders);
router.post('/dispatch/cluster-metrics', authenticateAdmin, networkWideUnlessStoreAware, ctrl.computeClusterMetrics);
router.get('/dispatch/clusters', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listClusters);
router.post('/dispatch/clusters', authenticateAdmin, networkWideUnlessStoreAware, ctrl.saveClusters);
router.delete('/dispatch/clusters/:clusterId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.deleteCluster);
router.post('/dispatch/clusters/:clusterId/assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.assignCluster);
router.put('/dispatch/clusters/:clusterId/orders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateClusterOrders);

// ─── Audit ────────────────────────────────────────────────────────────────────
router.get('/audit/logs', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listAuditLogs);

// ─── Fleet ────────────────────────────────────────────────────────────────────
router.get('/fleet/summary', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getFleetSummary);
router.get('/fleet/vehicles', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listVehicles);
router.post('/fleet/vehicles', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createVehicle);
router.get('/fleet/vehicles/:vehicleId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getVehicleById);
router.put('/fleet/vehicles/:vehicleId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateVehicle);
router.get('/fleet/maintenance', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listMaintenanceTasks);
router.post('/fleet/maintenance', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createMaintenanceTask);
router.get('/fleet/maintenance/:taskId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getMaintenanceTaskById);
router.put('/fleet/maintenance/:taskId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateMaintenanceTask);
router.get('/fleet', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listVehicles);
router.post('/fleet', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createVehicle);
router.put('/fleet/:vehicleId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateVehicle);
router.delete('/fleet/:vehicleId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.deleteVehicle);

// Rider-app facing shift routes — locked to admin tokens. The rider app uses
// `/api/v1/picker/shifts/*`; these `/rider/shifts/*` paths previously accepted
// an unauthenticated `riderId` from the body/query (gap A2).
router.get('/shifts/available/list', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listAvailableShiftsForRider);
router.get('/shifts/my', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getMyShiftsForRider);
router.post('/shifts/select', authenticateAdmin, networkWideUnlessStoreAware, ctrl.selectShiftForRider);
router.post('/shifts/cancel', authenticateAdmin, networkWideUnlessStoreAware, ctrl.cancelShiftForRider);
router.post('/shifts/start', authenticateAdmin, networkWideUnlessStoreAware, ctrl.startShiftForRider);
router.post('/shifts/end', authenticateAdmin, networkWideUnlessStoreAware, ctrl.endShiftForRider);

// ─── Rider order routes ───────────────────────────────────────────────────────
router.get('/orders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listRiderOrders);
router.post('/orders/:orderId/assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.assignRiderOrder);
router.post('/orders/:orderId/alert', authenticateAdmin, networkWideUnlessStoreAware, ctrl.alertRiderOrder);

// ─── Shifts ───────────────────────────────────────────────────────────────────
router.get('/shifts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listShifts);
router.get('/shifts/filter-options', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getShiftFilterOptions);
router.post('/shifts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createShift);
router.get('/shifts/:shiftId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getShiftById);
router.put('/shifts/:shiftId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateShift);
router.delete('/shifts/:shiftId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.deleteShift);
router.get('/shifts/:shiftId/assignments', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getShiftAssignments);
router.post('/shifts/:shiftId/assign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.adminAssignRiderToShift);
router.post('/shifts/:shiftId/unassign', authenticateAdmin, networkWideUnlessStoreAware, ctrl.adminUnassignRiderFromShift);
router.delete('/shifts/:shiftId/assignments/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.adminUnassignRiderFromShift);

// ─── Compliance ───────────────────────────────────────────────────────────────
router.get('/compliance', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listCompliance);
router.get('/compliance/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderCompliance);
router.post('/compliance/:riderId/suspend', authenticateAdmin, networkWideUnlessStoreAware, ctrl.suspendRider);
router.post('/compliance/:riderId/unsuspend', authenticateAdmin, networkWideUnlessStoreAware, ctrl.unsuspendRider);

// ─── Contracts ────────────────────────────────────────────────────────────────
router.get('/contracts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listContracts);
router.get('/contracts/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderContract);
router.post('/contracts/:riderId/renew', authenticateAdmin, networkWideUnlessStoreAware, ctrl.renewContract);
router.post('/contracts/:riderId/terminate', authenticateAdmin, networkWideUnlessStoreAware, ctrl.terminateContract);

// ─── HR ───────────────────────────────────────────────────────────────────────
router.get('/hr/dashboard/summary', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getHRDashboardSummary);
router.get('/hr/documents', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listDocuments);
router.get('/hr/documents/:documentId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getDocumentById);
router.put('/hr/documents/:documentId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.reviewDocument);
router.get('/hr/documents/:documentId/download', authenticateAdmin, networkWideUnlessStoreAware, ctrl.downloadDocument);
router.get('/hr/documents/:documentId/rejection-reason', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getDocumentRejectionReason);
router.get('/hr/documents/:documentId/history', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getDocumentHistory);
router.get('/hr/training', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listTraining);
router.put('/hr/training/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.markTrainingCompleted);
router.get('/hr/access', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listRiderAccess);
router.put('/hr/access/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateRiderAccess);
router.post('/hr/devices/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.assignDevice);
router.delete('/hr/devices/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.unassignDevice);
router.get('/hr/compliance/alerts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listComplianceAlerts);
router.get('/hr/compliance/:riderId/suspension', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderSuspension);
router.put('/hr/compliance/:riderId/suspension', authenticateAdmin, networkWideUnlessStoreAware, ctrl.manageSuspension);
router.get('/hr/compliance/:riderId/violations', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderViolations);
router.get('/hr/contracts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listContracts);
router.get('/hr/contracts/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderContract);
router.put('/hr/contracts/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateContract);
router.post('/hr/contracts/:riderId/renew', authenticateAdmin, networkWideUnlessStoreAware, ctrl.renewContract);
router.post('/hr/contracts/:riderId/terminate', authenticateAdmin, networkWideUnlessStoreAware, ctrl.terminateContract);
router.get('/hr/riders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listHRRiders);
router.post('/hr/riders', authenticateAdmin, networkWideUnlessStoreAware, ctrl.onboardRider);
router.get('/hr/riders/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderHR);
router.put('/hr/riders/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateRiderHR);
router.post('/hr/riders/:riderId/approve', authenticateAdmin, networkWideUnlessStoreAware, ctrl.approveOnboarding);
router.post('/hr/riders/:riderId/remind', authenticateAdmin, networkWideUnlessStoreAware, ctrl.sendRiderReminder);

// ─── Training ─────────────────────────────────────────────────────────────────
router.get('/training/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderTraining);
router.post('/training/:riderId/modules/:moduleId/complete', authenticateAdmin, networkWideUnlessStoreAware, ctrl.markModuleComplete);

// ─── Kit ──────────────────────────────────────────────────────────────────────
router.get('/kit/config', ctrl.getKitConfig);
router.get('/kit/training-videos', ctrl.getKitTrainingVideos);
router.post('/kit/config', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateKitConfig);
router.post('/kit/training-videos', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createKitTrainingVideo);
router.put('/kit/training-videos/:id', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateKitTrainingVideo);
router.delete('/kit/training-videos/:id', authenticateAdmin, networkWideUnlessStoreAware, ctrl.deleteKitTrainingVideo);

// ─── Dashboard Notifications ──────────────────────────────────────────────────
router.get('/notifications', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listDashboardNotifications);
router.put('/notifications/:notificationId/read', authenticateAdmin, networkWideUnlessStoreAware, ctrl.markNotificationRead);
router.post('/notifications/read-all', authenticateAdmin, networkWideUnlessStoreAware, ctrl.markAllNotificationsRead);

// ─── Riders CRUD (mounted last to avoid shadowing specific paths) ─────────────
router.get('/distribution', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderDistribution);
router.get('/', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listRiders);
router.post('/', authenticateAdmin, networkWideUnlessStoreAware, ctrl.createRider);
router.get('/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderById);
router.put('/:riderId', authenticateAdmin, networkWideUnlessStoreAware, ctrl.updateRider);
router.get('/:riderId/location', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderLocation);
router.get('/:riderId/shifts', authenticateAdmin, networkWideUnlessStoreAware, ctrl.listRiderShifts);
router.get('/:riderId/compliance', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderCompliance);
router.get('/:riderId/contract', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderContract);
router.get('/:riderId/training', authenticateAdmin, networkWideUnlessStoreAware, ctrl.getRiderTraining);

export default router;
