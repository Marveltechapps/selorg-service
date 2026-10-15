import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { ResponseFormatter } from '../../utils/response';
import * as svc from './darkstore.service';
import { WDTransferRequest, WDTransferLog, WarehouseLocation } from '../warehouse/warehouse.models';
import { WarehouseInventory, StoreInventory } from '../products/store-inventory.model';
import { Product as CustomerProduct } from '../products/products.model';
import { DarkStore } from '../store/dark-store.model';
import { AppError } from '../../utils/AppError';
import { emitOpsUpdate } from '../../services/realtime.service';
import type { CreateWDTransferInput, ReceiveWDTransferInput, UpdateWDTransferInput } from './wd-transfer.validation';

/**
 * The dark store this request operates on.
 *
 * Resolved by `requireScope('darkstore')` from the authenticated user's assigned locations —
 * never from the query string or body, which the caller controls. Reading it from the request
 * is what previously let any signed-in dashboard user pass `?storeId=DS-Other` and read or
 * write another store's inventory, orders and picklists.
 *
 * A global-scope caller (super admin) that names no store gets `null` from the middleware;
 * these per-store endpoints need a concrete store, so that is a 400 asking them to pick one.
 */
function storeId(req: Request): string {
  const key = req.locationKey;
  if (!key) {
    throw AppError.badRequest('storeId is required for this endpoint. Select a dark store first.', {
      code: 'STORE_NOT_SELECTED',
    });
  }
  return key;
}

function actor(req: Request): string {
  return req.user?.userId || req.user?.email || 'system';
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

export async function getDashboardSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getDashboardSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getStaffLoad(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStaffLoad(storeId(req)))); } catch (err) { next(err); }
}

export async function getStockAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStockAlerts(storeId(req)))); } catch (err) { next(err); }
}

export async function getRTOAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getRTOAlerts(storeId(req)))); } catch (err) { next(err); }
}

export async function getLiveOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getLiveOrders(storeId(req)))); } catch (err) { next(err); }
}

export async function getAlertHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAlertHistory(storeId(req), req.query.orderId as string))); } catch (err) { next(err); }
}

// ─── Orders ───────────────────────────────────────────────────────────────────

export async function getOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await svc.getOrders(storeId(req), req.query as Record<string, string>);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getOrderById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.getOrderById(req.params.orderId);
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function updateOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.updateOrder(req.params.orderId, req.body, actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function markRTO(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason, notes } = req.body;
    const order = await svc.markRTO(req.params.orderId, reason || '', notes || '', actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function assignOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, pickerName } = req.body;
    const order = await svc.assignOrderToPicker(req.params.orderId, pickerId, pickerName, actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function startPicking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.startPicking(req.params.orderId, actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function completePicking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.completePicking(req.params.orderId, req.body, actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function updateBagRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { bagId, rackLocation } = req.body;
    const order = await svc.updateBagRack(req.params.orderId, bagId, rackLocation);
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

export async function callCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await svc.callCustomer(req.params.orderId, actor(req), storeId(req));
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function cancelOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.cancelOrder(req.params.orderId, req.body.reason || '', actor(req));
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

// ─── Inventory ────────────────────────────────────────────────────────────────

export async function getShelfView(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await svc.getShelfView(storeId(req), req.query.zone as string || 'Zone 1 (Ambient)', req.query.aisle as string || 'all', req.query.shelf_location as string);
    res.json(result);
  } catch (err) { next(err); }
}

export async function getStockLevels(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await svc.getStockLevels(storeId(req), req.query.category as string, req.query.status as string, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 50);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function updateStockLevel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await svc.updateStockLevel(req.params.sku, req.body.quantity, actor(req), storeId(req));
    if (!item) { res.status(404).json(ResponseFormatter.error('Item not found', 404)); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function deleteInventoryItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await svc.deleteInventoryItem(req.params.sku, storeId(req));
    res.json(ResponseFormatter.success({ message: 'Item deleted' }));
  } catch (err) { next(err); }
}

export async function changeItemStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await svc.changeItemStatus(req.params.sku, req.body.status, storeId(req));
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function getAdjustments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAdjustments(storeId(req), parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 50))); } catch (err) { next(err); }
}

export async function createAdjustment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createAdjustment(req.body, actor(req), storeId(req)))); } catch (err) { next(err); }
}

export async function getCycleCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getCycleCount(storeId(req)))); } catch (err) { next(err); }
}

export async function scanItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await svc.scanInventoryItem(req.body.sku, storeId(req));
    if (!item) { res.status(404).json(ResponseFormatter.error('Item not found', 404)); return; }
    res.json(ResponseFormatter.success(item));
  } catch (err) { next(err); }
}

export async function getAuditLog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAuditLog(storeId(req), parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 50))); } catch (err) { next(err); }
}

export async function updateInventoryItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateInventoryItem(req.params.sku, req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function listShelves(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.listShelves(storeId(req), req.query.zone as string))); } catch (err) { next(err); }
}

export async function createShelf(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createShelf(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function updateShelf(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateShelf(req.params.shelfId, req.body))); } catch (err) { next(err); }
}

export async function deleteShelf(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ message: 'Shelf deleted' })); await svc.deleteShelf(req.params.shelfId); } catch (err) { next(err); }
}

export async function getProductLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getProductLocation(req.params.sku, storeId(req)))); } catch (err) { next(err); }
}

export async function createRestockTask(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createRestockTask(req.body, storeId(req)))); } catch (err) { next(err); }
}

// ─── Picklists ────────────────────────────────────────────────────────────────

export async function getPicklists(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getPicklists(storeId(req), req.query as Record<string, string>))); } catch (err) { next(err); }
}

export async function createPicklist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createPicklist(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getPicklistDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pl = await svc.getPicklistById(req.params.picklistId);
    if (!pl) { res.status(404).json(ResponseFormatter.error('Picklist not found', 404)); return; }
    res.json(ResponseFormatter.success(pl));
  } catch (err) { next(err); }
}

export async function startPicklistPicking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updatePicklistStatus(req.params.picklistId, 'inprogress', { startTime: new Date() }))); } catch (err) { next(err); }
}

export async function pausePicklist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updatePicklistStatus(req.params.picklistId, 'paused'))); } catch (err) { next(err); }
}

export async function completePicklist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updatePicklistStatus(req.params.picklistId, 'completed', { progress: 100 }))); } catch (err) { next(err); }
}

export async function assignPickerToPicklist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.assignPickerToPicklist(req.params.picklistId, req.body.pickerId))); } catch (err) { next(err); }
}

export async function updatePicklistProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updatePicklistStatus(req.params.picklistId, 'inprogress', { progress: req.body.progress }))); } catch (err) { next(err); }
}

export async function movePicklistToPacking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updatePicklistStatus(req.params.picklistId, 'completed', { moved_to_packing: true }))); } catch (err) { next(err); }
}

// ─── Packing ─────────────────────────────────────────────────────────────────

export async function getPackQueue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getPackQueue(storeId(req), req.query.stationId as string))); } catch (err) { next(err); }
}

export async function getPackingOrderDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getPackingOrderDetails(req.params.orderId))); } catch (err) { next(err); }
}

export async function completePackingOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.completePackingOrder(req.params.orderId, actor(req)))); } catch (err) { next(err); }
}

export async function reportMissingItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.reportMissingItem(req.params.orderId, req.body, actor(req), storeId(req)))); } catch (err) { next(err); }
}

export async function reportDamagedItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.reportDamagedItem(req.params.orderId, req.body, actor(req), storeId(req)))); } catch (err) { next(err); }
}

export async function scanPackingItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ scanned: true, order_id: req.params.orderId, sku: req.body.sku })); } catch (err) { next(err); }
}

// ─── Inbound ─────────────────────────────────────────────────────────────────

export async function getInboundSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getInboundSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getGRNList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getGRNList(storeId(req), req.query.status as string))); } catch (err) { next(err); }
}

export async function getGRNDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const grn = await svc.getGRNById(req.params.grnId);
    if (!grn) { res.status(404).json(ResponseFormatter.error('GRN not found', 404)); return; }
    res.json(ResponseFormatter.success(grn));
  } catch (err) { next(err); }
}

export async function startGRNProcessing(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.startGRN(req.params.grnId))); } catch (err) { next(err); }
}

export async function updateGRNItemQuantity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateGRNItemQty(req.params.grnId, req.params.sku, req.body.received_qty))); } catch (err) { next(err); }
}

export async function completeGRNProcessing(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.completeGRN(req.params.grnId))); } catch (err) { next(err); }
}

export async function getPutawayTasks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getPutawayTasks(storeId(req), req.query.status as string))); } catch (err) { next(err); }
}

export async function assignPutawayTask(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.assignPutawayTask(req.params.taskId, req.body.assignedTo))); } catch (err) { next(err); }
}

export async function completePutawayTask(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.completePutawayTask(req.params.taskId))); } catch (err) { next(err); }
}

export async function getInterStoreTransfers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getInterStoreTransfers(storeId(req)))); } catch (err) { next(err); }
}

export async function receiveInterStoreTransfer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.receiveTransfer(req.params.transferId, actor(req)))); } catch (err) { next(err); }
}

// ─── Outbound ─────────────────────────────────────────────────────────────────

export async function getOutboundSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getOutboundSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getReadyForDispatchOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getReadyForDispatchOrders(storeId(req)))); } catch (err) { next(err); }
}

export async function batchDispatchOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderIds, riderId, riderName } = req.body;
    res.status(201).json(ResponseFormatter.success(await svc.batchDispatchOrders(orderIds, riderId, riderName, storeId(req))));
  } catch (err) { next(err); }
}

export async function getOutboundTransferRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getOutboundTransferRequests(storeId(req)))); } catch (err) { next(err); }
}

export async function approveTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.approveTransferRequest(req.params.requestId, actor(req)))); } catch (err) { next(err); }
}

export async function rejectTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.rejectTransferRequest(req.params.requestId))); } catch (err) { next(err); }
}

// ─── Alerts ───────────────────────────────────────────────────────────────────

export async function getAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAlerts(storeId(req), req.query as Record<string, string>))); } catch (err) { next(err); }
}

export async function getAlertById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const alert = await svc.getAlertById(req.params.alertId);
    if (!alert) { res.status(404).json(ResponseFormatter.error('Alert not found', 404)); return; }
    res.json(ResponseFormatter.success(alert));
  } catch (err) { next(err); }
}

export async function performAlertAction(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { action, note } = req.body;
    const result = await svc.performAlertAction(req.params.alertId, action, note || '', actor(req));
    if (!result) { res.status(404).json(ResponseFormatter.error('Alert not found', 404)); return; }
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function clearResolvedAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.clearResolvedAlerts(storeId(req)))); } catch (err) { next(err); }
}

// ─── QC ───────────────────────────────────────────────────────────────────────

export async function getQCSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getQCSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getQCInspections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getQCInspections(storeId(req), req.query.status as string))); } catch (err) { next(err); }
}

export async function createQCInspection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createQCInspection(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getTemperatureLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getTemperatureLogs(storeId(req)))); } catch (err) { next(err); }
}

export async function createTemperatureLog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createTemperatureLog(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getComplianceDocs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getComplianceDocs(storeId(req)))); } catch (err) { next(err); }
}

export async function getSampleTests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getSampleTests(storeId(req)))); } catch (err) { next(err); }
}

export async function createSampleTest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createSampleTest(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function updateSampleResult(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateSampleResult(req.params.sampleId, req.body.result, req.body.notes))); } catch (err) { next(err); }
}

export async function getRejections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getRejections(storeId(req)))); } catch (err) { next(err); }
}

export async function createRejection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createRejection(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getQCFailures(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getQCFailures(storeId(req)))); } catch (err) { next(err); }
}

export async function resolveQCFailure(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.resolveQCFailure(req.params.failureId, actor(req)))); } catch (err) { next(err); }
}

export async function getWatchlist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getWatchlist(storeId(req)))); } catch (err) { next(err); }
}

export async function addWatchlistItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.addWatchlistItem(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getComplianceLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getComplianceLogs(storeId(req)))); } catch (err) { next(err); }
}

export async function addComplianceLog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.addComplianceLog(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getAuditStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAuditStatus(storeId(req)))); } catch (err) { next(err); }
}

export async function logQCCheck(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success({ logged: true, sku: req.params.sku })); } catch (err) { next(err); }
}

// ─── Staff ────────────────────────────────────────────────────────────────────

export async function getStaffSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStaffSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getStaffRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStaffRoster(storeId(req), req.query.role as string))); } catch (err) { next(err); }
}

export async function getShiftCoverage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getShiftCoverage(storeId(req)))); } catch (err) { next(err); }
}

export async function getAbsences(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAbsences(storeId(req)))); } catch (err) { next(err); }
}

export async function logAbsence(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.logAbsence(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function getWeeklyRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getWeeklyRoster(storeId(req)))); } catch (err) { next(err); }
}

export async function publishRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.publishRoster(req.params.rosterId || req.body.rosterId))); } catch (err) { next(err); }
}

export async function getStaffPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStaffPerformance(storeId(req)))); } catch (err) { next(err); }
}

// ─── HSD ─────────────────────────────────────────────────────────────────────

export async function getHSDFleetOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getHSDFleetOverview(storeId(req)))); } catch (err) { next(err); }
}

export async function getHSDUserList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getHSDUserList(storeId(req)))); } catch (err) { next(err); }
}

export async function registerHSDDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.registerHSDDevice(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function assignHSDDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.assignHSDDevice(req.params.deviceId, req.body.userId))); } catch (err) { next(err); }
}

export async function unassignHSDDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.unassignHSDDevice(req.params.deviceId))); } catch (err) { next(err); }
}

export async function getDeviceHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getDeviceHistory(req.params.deviceId))); } catch (err) { next(err); }
}

export async function getLiveSessions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getLiveSessions(storeId(req)))); } catch (err) { next(err); }
}

export async function getHSDIssues(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getHSDIssues(storeId(req)))); } catch (err) { next(err); }
}

export async function reportHSDIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.reportHSDIssue(req.body, storeId(req)))); } catch (err) { next(err); }
}

export async function generateHSDUserOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.generateHSDUserOtp(req.params.userId, storeId(req)))); } catch (err) { next(err); }
}

export async function getHSDUserOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const record = await svc.getHSDUserOtp(req.params.userId);
    if (!record) { res.status(404).json(ResponseFormatter.error('No active OTP found', 404)); return; }
    res.json(ResponseFormatter.success(record));
  } catch (err) { next(err); }
}

export async function deviceControl(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ device_id: req.params.deviceId, action: req.body.action, status: 'sent' })); } catch (err) { next(err); }
}

export async function sessionAction(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ device_id: req.params.deviceId, action: req.body.action, status: 'applied' })); } catch (err) { next(err); }
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export async function getSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getSettings(storeId(req)))); } catch (err) { next(err); }
}

export async function updateSettings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateSettings(storeId(req), req.body, actor(req)))); } catch (err) { next(err); }
}

// ─── Analytics ────────────────────────────────────────────────────────────────

export async function getRiderPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getRiderPerformance(storeId(req)))); } catch (err) { next(err); }
}

export async function getSlaAdherence(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const from = req.query.from ? new Date(req.query.from as string) : undefined;
    const to = req.query.to ? new Date(req.query.to as string) : undefined;
    res.json(ResponseFormatter.success(await svc.getSlaAdherence(storeId(req), from, to)));
  } catch (err) { next(err); }
}

export async function exportReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ export_url: null, message: 'Export queued' })); } catch (err) { next(err); }
}

// ─── Operations ───────────────────────────────────────────────────────────────

export async function getSlaMonitor(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getSlaMonitor(storeId(req)))); } catch (err) { next(err); }
}

export async function getMissingItems(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getMissingItems(storeId(req)))); } catch (err) { next(err); }
}

export async function getOperationalAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getOperationalAlerts(storeId(req)))); } catch (err) { next(err); }
}

export async function getPipelineStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getPipelineStats(storeId(req)))); } catch (err) { next(err); }
}

export async function getLivePickingMonitor(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getLiveOrders(storeId(req)))); } catch (err) { next(err); }
}

export async function getExceptionQueue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getMissingItems(storeId(req)))); } catch (err) { next(err); }
}

export async function getActivityFeed(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAlertHistory(storeId(req)))); } catch (err) { next(err); }
}

export async function getOrderWorkflow(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const order = await svc.getOrderById(req.params.orderId);
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success(order));
  } catch (err) { next(err); }
}

// ─── Reports ──────────────────────────────────────────────────────────────────

export async function getInventoryReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getInventoryReport(storeId(req)))); } catch (err) { next(err); }
}

export async function getStaffReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStaffReport(storeId(req)))); } catch (err) { next(err); }
}

export async function getComplianceReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getComplianceReport(storeId(req)))); } catch (err) { next(err); }
}

// ─── Utilities ────────────────────────────────────────────────────────────────

export async function generateLabel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.generateLabel(req.body.type, req.body.referenceId, req.body.labels || [], actor(req), storeId(req)))); } catch (err) { next(err); }
}

export async function getSystemStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getSystemStatus(storeId(req)))); } catch (err) { next(err); }
}

export async function getAuditLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getAuditLogs(req.locationKey ?? null, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 50))); } catch (err) { next(err); }
}

export async function exportAuditLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ message: 'Export queued' })); } catch (err) { next(err); }
}

export async function forceGlobalSync(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ synced: true })); } catch (err) { next(err); }
}

// ─── Dashboard (extra) ────────────────────────────────────────────────────────

export async function getStoreProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getStoreProfile(storeId(req)))); } catch (err) { next(err); }
}

export async function getWarehouseProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getWarehouseProfile(storeId(req)))); } catch (err) { next(err); }
}

// ─── Inventory (extra) ────────────────────────────────────────────────────────

export async function downloadInventoryImportTemplate(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ templateUrl: null, message: 'Template download queued' })); } catch (err) { next(err); }
}

export async function bulkImportInventory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(202).json(ResponseFormatter.success({ jobId: null, status: 'queued', storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function downloadCycleCountReport(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ reportUrl: null, message: 'Report download queued' })); } catch (err) { next(err); }
}

export async function createRestock(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.createRestockTask(req.body, storeId(req)))); } catch (err) { next(err); }
}

// ─── Outbound (extra) ─────────────────────────────────────────────────────────

export async function getActiveRiders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getActiveRiders(storeId(req)))); } catch (err) { next(err); }
}

export async function manuallyAssignRider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId, riderId } = req.body;
    res.json(ResponseFormatter.success(await svc.batchDispatchOrders([orderId], riderId, '', storeId(req))));
  } catch (err) { next(err); }
}

export async function getTransferFulfillmentStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getTransferFulfillmentStatus(req.params.requestId))); } catch (err) { next(err); }
}

export async function getTransferSLASummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getTransferSLASummary(storeId(req)))); } catch (err) { next(err); }
}

// ─── QC (extra) ───────────────────────────────────────────────────────────────

export async function getComplianceChecks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getComplianceChecks(storeId(req)))); } catch (err) { next(err); }
}

export async function toggleComplianceCheck(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.toggleComplianceCheck(req.params.itemId, req.body, storeId(req)))); } catch (err) { next(err); }
}

// ─── Staff (extra) ────────────────────────────────────────────────────────────

export async function autoAssignOT(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ assigned: 0, message: 'OT auto-assign queued', storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function downloadStaffPerformance(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ reportUrl: null, message: 'Performance report download queued' })); } catch (err) { next(err); }
}

// ─── Utilities (extra) ────────────────────────────────────────────────────────

export async function bulkUploadInventory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(202).json(ResponseFormatter.success({ jobId: null, status: 'queued', storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function downloadInventoryTemplate(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ templateUrl: null, message: 'Template queued for download' })); } catch (err) { next(err); }
}

export async function runSystemDiagnostics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getSystemStatus(storeId(req)))); } catch (err) { next(err); }
}

// ─── HSD (extra) ─────────────────────────────────────────────────────────────

export async function getHSDPickerUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getHSDUserList(storeId(req)))); } catch (err) { next(err); }
}

export async function createHSDRequisition(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success({ requisitionId: null, ...req.body, storeId: storeId(req) })); } catch (err) { next(err); }
}

// ─── Health ───────────────────────────────────────────────────────────────────

export async function getHealthSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getHealthSummary(storeId(req)))); } catch (err) { next(err); }
}

export async function getChecklists(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getChecklists(storeId(req)))); } catch (err) { next(err); }
}

export async function updateChecklistItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.updateChecklistItem(req.params.checklistId, req.params.itemId, req.body))); } catch (err) { next(err); }
}

export async function submitChecklist(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.submitChecklist(req.params.checklistId, actor(req)))); } catch (err) { next(err); }
}

export async function getEquipment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getEquipment(storeId(req)))); } catch (err) { next(err); }
}

export async function getIncidents(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.getIncidents(storeId(req)))); } catch (err) { next(err); }
}

export async function reportIncident(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(await svc.reportIncident(req.body, storeId(req), actor(req)))); } catch (err) { next(err); }
}

export async function resolveIncident(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success(await svc.resolveIncident(req.params.incidentId, actor(req)))); } catch (err) { next(err); }
}

// ─── Operations extras ────────────────────────────────────────────────────────

export async function getWorkflowSlaMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), metrics: {} })); } catch (err) { next(err); }
}

export async function getRegionalPipeline(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), pipeline: [] })); } catch (err) { next(err); }
}

export async function getEscalationSuggestions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), suggestions: [] })); } catch (err) { next(err); }
}

// ─── Issues ───────────────────────────────────────────────────────────────────

export async function getOpsUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ users: [] })); } catch (err) { next(err); }
}

export async function listIssues(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ issues: [], total: 0 })); } catch (err) { next(err); }
}

export async function getIssueById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id })); } catch (err) { next(err); }
}

export async function updateIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id, ...req.body })); } catch (err) { next(err); }
}

// ─── Inbound extras ───────────────────────────────────────────────────────────

export async function syncInterStoreTransfers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), synced: true })); } catch (err) { next(err); }
}

// ─── Pickers extras ───────────────────────────────────────────────────────────

export async function getPickerPerformanceSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), summary: {} })); } catch (err) { next(err); }
}

export async function getPickerRegistry(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), registry: [] })); } catch (err) { next(err); }
}

export async function getPickerPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: storeId(req), pickerId: req.params.id, performance: {} })); } catch (err) { next(err); }
}

// ─── Logistics ────────────────────────────────────────────────────────────────

export async function listLogisticsOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ orders: [], total: 0, storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function createLogisticsOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success({ ...req.body, type: 'WAREHOUSE_TO_DARKSTORE', storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function getLogisticsOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id, storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function cancelLogisticsOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id, cancelled: true })); } catch (err) { next(err); }
}

export async function getLogisticsOrderTracking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id, tracking: [] })); } catch (err) { next(err); }
}

export async function getLogisticsEstimate(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ estimate: null, storeId: storeId(req) })); } catch (err) { next(err); }
}

export async function getCallCustomerLog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ orderId: req.params.orderId, logs: [] })); } catch (err) { next(err); }
}

export async function getMarkRTOStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ orderId: req.params.orderId, rto: false })); } catch (err) { next(err); }
}

export async function listRestocks(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success([])); } catch (err) { next(err); }
}

export async function getAlertsDebugIds(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ alertIds: [] })); } catch (err) { next(err); }
}

// ─── WD Transfer Requests (Darkstore → Warehouse) ────────────────────────────

export async function createWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { warehouse_id, items, notes } = req.body as CreateWDTransferInput;
    const dark_store_id = storeId(req);
    if (!(await WarehouseLocation.exists({ _id: warehouse_id }))) throw AppError.notFound('Warehouse');

    const transfer_id = `WDT-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const by = actor(req);
    const request = await WDTransferRequest.create({
      transfer_id,
      warehouse_id: new mongoose.Types.ObjectId(warehouse_id),
      dark_store_id,
      status: 'pending',
      items: items.map((i) => ({
        product_id: i.product_id ? new mongoose.Types.ObjectId(i.product_id) : undefined,
        product_name: i.product_name || '',
        sku: i.sku,
        requested_qty: i.requested_qty,
        approved_qty: 0,
        packed_qty: 0,
        received_qty: 0,
      })),
      requested_by: by,
      notes,
    });
    await WDTransferLog.create({ transfer_id, action: 'created', performed_by: by, note: `${items.length} SKU(s) requested from warehouse ${warehouse_id}` });
    emitOpsUpdate('darkstore', { event: 'goods_request_created', transferId: transfer_id });
    res.status(201).json(ResponseFormatter.success(request));
  } catch (err) { next(err); }
}

export async function getDarkstoreWDTransferRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const dark_store_id = storeId(req);
    const { status } = req.query;
    const filter: Record<string, unknown> = { dark_store_id };
    if (status) filter.status = status;
    const requests = await WDTransferRequest.find(filter).sort({ createdAt: -1 }).lean();
    res.json(ResponseFormatter.success(requests));
  } catch (err) { next(err); }
}

export async function getDarkstoreWDTransferRequestById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const request = await WDTransferRequest.findOne({ transfer_id: req.params.id, dark_store_id: storeId(req) }).lean();
    if (!request) { res.status(404).json(ResponseFormatter.error('Transfer request not found', 404)); return; }
    res.json(ResponseFormatter.success(request));
  } catch (err) { next(err); }
}

export async function getDarkstoreWDTransferLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const logs = await WDTransferLog.find({ transfer_id: req.params.id }).sort({ createdAt: 1 }).lean();
    res.json(ResponseFormatter.success(logs));
  } catch (err) { next(err); }
}

export async function updateWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = req.body as UpdateWDTransferInput;
    const request = await WDTransferRequest.findOne({ transfer_id: req.params.id, dark_store_id: storeId(req) }).lean();
    if (!request) throw AppError.notFound('Transfer request');
    if (request.status !== 'pending') {
      throw AppError.conflict(`Only pending requests can be edited; this one is ${request.status}`);
    }
    const $set: Record<string, unknown> = {};
    if (input.notes !== undefined) $set.notes = input.notes;
    if (input.items) {
      $set.items = input.items.map((i) => ({
        product_id: i.product_id ? new mongoose.Types.ObjectId(i.product_id) : undefined,
        product_name: i.product_name,
        sku: i.sku,
        requested_qty: i.requested_qty,
        approved_qty: 0,
        packed_qty: 0,
        received_qty: 0,
      }));
    }
    const updated = await WDTransferRequest.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set },
      { new: true, runValidators: true },
    ).lean();
    if (!updated) throw AppError.conflict('The warehouse picked this request up while you were editing. Reload and try again.');

    const describe = (items: Array<{ sku: string; requested_qty: number }>) =>
      items.map((i) => `${i.sku}×${i.requested_qty}`).join(', ');
    const changes: string[] = [];
    if (input.items) changes.push(`items ${describe(request.items)} → ${describe(updated.items)}`);
    if (input.notes !== undefined && input.notes !== (request.notes ?? '')) changes.push('notes updated');
    await WDTransferLog.create({
      transfer_id: request.transfer_id,
      action: 'updated',
      performed_by: actor(req),
      note: changes.join('; ') || 'No changes',
      snapshot: { before: { items: request.items, notes: request.notes }, after: { items: updated.items, notes: updated.notes } },
    });
    emitOpsUpdate('darkstore', { event: 'goods_request_updated', transferId: request.transfer_id });
    res.json(ResponseFormatter.success(updated));
  } catch (err) { next(err); }
}

export async function cancelWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason } = req.body as { reason: string };
    const by = actor(req);
    const updated = await WDTransferRequest.findOneAndUpdate(
      { transfer_id: req.params.id, dark_store_id: storeId(req), status: { $in: ['pending', 'accepted'] } },
      { $set: { status: 'cancelled', cancelled_by: by, cancel_reason: reason } },
      { new: true },
    ).lean();
    if (!updated) {
      const existing = await WDTransferRequest.findOne({ transfer_id: req.params.id, dark_store_id: storeId(req) }).select('status').lean();
      if (!existing) throw AppError.notFound('Transfer request');
      throw AppError.conflict(`A ${existing.status} request can't be cancelled. Only requests the warehouse hasn't packed yet can be.`);
    }
    await WDTransferLog.create({ transfer_id: updated.transfer_id, action: 'cancelled', performed_by: by, note: reason });
    emitOpsUpdate('darkstore', { event: 'goods_request_cancelled', transferId: updated.transfer_id });
    res.json(ResponseFormatter.success(updated));
  } catch (err) { next(err); }
}

export async function receiveWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { items } = req.body as ReceiveWDTransferInput;
    const request = await WDTransferRequest.findOne({ transfer_id: req.params.id, dark_store_id: storeId(req) });
    if (!request) { res.status(404).json(ResponseFormatter.error('Transfer request not found', 404)); return; }
    if (request.status !== 'dispatched') {
      throw AppError.conflict(`Cannot receive a request with status: ${request.status}`);
    }

    const itemMap = new Map((items || []).map((i) => [i.sku, i.received_qty]));
    const unknownSku = [...itemMap.keys()].find((sku) => !request.items.some((i) => i.sku === sku));
    if (unknownSku) throw AppError.badRequest(`SKU ${unknownSku} is not part of this shipment`);
    const over = request.items.find((i) => (itemMap.get(i.sku) ?? i.packed_qty) > i.packed_qty);
    if (over) throw AppError.badRequest(`Received quantity for ${over.sku} can't exceed the ${over.packed_qty} packed`);
    request.items = request.items.map((item) => ({
      ...item,
      received_qty: itemMap.has(item.sku) ? itemMap.get(item.sku)! : item.packed_qty,
    })) as typeof request.items;

    // Resolve DarkStore ObjectId from string code (StoreInventory.storeId is ObjectId)
    const darkStoreQuery = mongoose.isValidObjectId(request.dark_store_id)
      ? { _id: request.dark_store_id }
      : { code: request.dark_store_id };
    const darkStoreDoc = await DarkStore.findOne(darkStoreQuery).select('_id').lean();
    if (!darkStoreDoc) {
      res.status(400).json(ResponseFormatter.error(`Dark store "${request.dark_store_id}" not found. Ensure the dark store exists in the system.`, 400)); return;
    }
    const darkStoreObjectId = darkStoreDoc._id as mongoose.Types.ObjectId;

    // Build a SKU → productId map for items missing product_id
    const missingSku = request.items
      .filter((item) => !item.product_id && item.sku)
      .map((item) => item.sku);
    const skuMap = new Map<string, mongoose.Types.ObjectId>();
    if (missingSku.length > 0) {
      const products = await CustomerProduct.find({ sku: { $in: missingSku } }).select('_id sku').lean();
      for (const p of products) skuMap.set(p.sku as string, p._id as mongoose.Types.ObjectId);
    }

    // Update stock: decrease warehouse, increase darkstore
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      const claimed = await WDTransferRequest.updateOne(
        { _id: request._id, status: 'dispatched' },
        { $set: { status: 'completed', items: request.items } },
        { session },
      );
      if (claimed.modifiedCount !== 1) throw AppError.conflict('This shipment was already received');
      for (const item of request.items) {
        const qty = (item as any).received_qty as number;
        if (qty <= 0) continue;
        const productId = item.product_id ?? skuMap.get(item.sku);
        if (!productId) continue;

        // Requests dispatched before stock moved at dispatch time still deduct here
        if (!request.stock_deducted) {
          await WarehouseInventory.findOneAndUpdate(
            { warehouseId: request.warehouse_id, productId },
            { $inc: { quantity: -qty } },
            { session },
          );
        }

        // Increase darkstore stock (upsert using ObjectId storeId)
        await StoreInventory.findOneAndUpdate(
          { storeId: darkStoreObjectId, productId },
          { $inc: { quantity: qty }, $setOnInsert: { isAvailable: true, reservedQty: 0, lowStockThreshold: 5 } },
          { upsert: true, new: true, session },
        );
      }

      request.status = 'completed';
      await session.commitTransaction();
    } catch (txErr) {
      await session.abortTransaction();
      throw txErr;
    } finally {
      session.endSession();
    }

    const totalReceived = request.items.reduce((s, i) => s + ((i as any).received_qty as number || 0), 0);
    await WDTransferLog.create({ transfer_id: request.transfer_id, action: 'received', performed_by: actor(req), note: `${totalReceived} units received. Stock updated.`, snapshot: { items: request.items } });
    await WDTransferLog.create({
      transfer_id: request.transfer_id,
      action: 'completed',
      performed_by: 'system',
      note: request.stock_deducted ? 'Dark store stock increased.' : 'Warehouse stock decreased, darkstore stock increased.',
    });
    emitOpsUpdate('darkstore', { event: 'goods_request_received', transferId: request.transfer_id });
    emitOpsUpdate('inventory', { event: 'goods_request_received', transferId: request.transfer_id });

    res.json(ResponseFormatter.success(request));
  } catch (err) { next(err); }
}
