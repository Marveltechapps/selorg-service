import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import {
  GRN,
  Picklist,
  WarehouseOrder,
  InventoryItem,
  StockAlert,
  StorageLocation,
  InventoryAdjustment,
  QCInspection,
  Staff,
  WarehouseEquipment,
  WarehouseException,
  WarehouseNotification,
  WarehouseAttendance,
  WarehouseEquipment as HSDDevice,
  EquipmentIssue,
  DockSlot,
  CycleCount,
  InternalTransfer,
  ReorderRequest,
  InterWarehouseTransfer,
  WDTransferRequest,
  WDTransferLog,
  Shift,
  Absence,
  PickingBatch,
  TemperatureLog,
  BatchRejection,
  ComplianceDoc,
  ComplianceCheck,
  SampleTest,
  AccessLog,
  LeaveRequest,
  WarehouseTraining,
  WarehouseShiftSlot,
  warehouseFieldsForCreate,
  mergeWarehouseFilter,
  warehouseKeyMatch,
  WarehouseLocation,
  type ScopedWarehouseKey,
  type IWDTransferRequest,
} from './warehouse.models';
import { WarehouseInventory } from '../products/store-inventory.model';
import { Product as CustomerProduct } from '../products/products.model';
import { AppError } from '../../utils/AppError';
import { assertWarehouseAccess, ownWarehouseCandidates, warehouseCandidates } from '../admin/staff-scope';
import { recordAuditLog } from '../../services/audit.service';
import { emitOpsUpdate } from '../../services/realtime.service';
import { addIstDays, endOfIstDayExclusive, IST_OFFSET_MS, istDayKey, startOfIstDay, parseIstDateOnly } from '../../utils/istDate';
import { stripImmutableWarehouseFields } from './warehouse.validation';
import type {
  AcceptWDTransferInput,
  DispatchWDTransferInput,
  PackWDTransferInput,
} from '../darkstore/wd-transfer.validation';

const ACTIVE_PICKLIST_FILTER = { status: { $nin: ['completed', 'cancelled'] } };

const PENDING_STATUSES = new Set(['queued', 'pending', 'assigned']);
const PICKING_STATUSES = new Set(['picking', 'inprogress', 'in-progress', 'paused']);
const DISPATCHING_STATUSES = new Set(['dispatching', 'packing', 'ready', 'ready_to_dispatch', 'staged', 'dispatch']);

function normalizePicklistStatus(status: string | undefined): string {
  const raw = (status && String(status).trim()) || 'pending';
  const s = raw.toLowerCase();
  if (s === 'queued') return 'pending';
  return s;
}

function resolvePicklistItemCount(picklist: Record<string, unknown>, order: Record<string, unknown> | undefined): number {
  const n = Number(picklist?.items);
  if (Number.isFinite(n) && n > 0) return n;
  if (Array.isArray(picklist?.items) && (picklist.items as unknown[]).length > 0) return (picklist.items as unknown[]).length;
  if (Array.isArray(order?.items) && (order.items as unknown[]).length > 0) return (order.items as unknown[]).length;
  return 0;
}

function resolvePicklistDestination(picklist: Record<string, unknown>, order: Record<string, unknown> | undefined): string {
  const fromPicklist =
    (picklist?.customer as string) ||
    (picklist?.customerName as string) ||
    (picklist?.customer_name as string) ||
    (picklist?.destination as string) ||
    (picklist?.dropLocation as string);
  if (fromPicklist && String(fromPicklist).trim()) return String(fromPicklist).trim();

  if (order) {
    const fromOrder =
      (order.dropLocation as string) ||
      (order.customerName as string) ||
      (order.pickupLocation as string);
    if (fromOrder && String(fromOrder).trim()) return String(fromOrder).trim();
  }

  const zone = (picklist?.zone as string) || (picklist?.locationZone as string);
  if (zone && String(zone).trim()) return `Zone ${String(zone).trim()}`;

  return '';
}

function mapPicklistToFlowEntry(picklist: Record<string, unknown>, orderByKey: Map<string, Record<string, unknown>>) {
  const orderKey = (picklist.orderId || picklist.order_id || picklist.id) as string;
  const order =
    orderByKey.get(orderKey) ||
    orderByKey.get(picklist.orderId as string) ||
    orderByKey.get(picklist.order_id as string) ||
    orderByKey.get(picklist.id as string);

  return {
    id: picklist.id || picklist.orderId || picklist.order_id || String(picklist._id || ''),
    orderId: picklist.orderId || picklist.order_id || picklist.id || String(picklist._id || ''),
    customer: resolvePicklistDestination(picklist, order),
    items: resolvePicklistItemCount(picklist, order),
    priority: picklist.priority === 'high' || picklist.priority === 'urgent' ? 'urgent' : picklist.priority === 'medium' ? 'high' : 'standard',
    status: normalizePicklistStatus(picklist.status as string),
    zone: picklist.zone || picklist.locationZone || order?.zone || '',
    updatedAt: picklist.updatedAt,
  };
}

async function loadOrdersForPicklists(warehouseKey: ScopedWarehouseKey, picklists: Record<string, unknown>[]): Promise<Map<string, Record<string, unknown>>> {
  const keys = new Set<string>();
  for (const p of picklists) {
    for (const k of [p.orderId, p.order_id, p.id]) {
      if (k && String(k).trim()) keys.add(String(k).trim());
    }
  }
  if (keys.size === 0) return new Map();

  const keyList = [...keys];
  const orders = await WarehouseOrder.find(
    mergeWarehouseFilter({ $or: [{ id: { $in: keyList } }, { order_id: { $in: keyList } }] }, warehouseKey),
  ).lean();

  const orderByKey = new Map<string, Record<string, unknown>>();
  for (const o of orders as unknown as Record<string, unknown>[]) {
    if (o.id) orderByKey.set(o.id as string, o);
    if (o.order_id) orderByKey.set(o.order_id as string, o);
  }
  return orderByKey;
}

async function countOrderFlowByStatus(warehouseKey: ScopedWarehouseKey) {
  const rows = await Picklist.aggregate([
    { $match: mergeWarehouseFilter(ACTIVE_PICKLIST_FILTER, warehouseKey) },
    { $project: { statusNorm: { $toLower: { $ifNull: ['$status', 'pending'] } } } },
    { $group: { _id: '$statusNorm', count: { $sum: 1 } } },
  ]);

  let pending = 0;
  let picking = 0;
  let dispatching = 0;

  for (const row of rows) {
    const status = normalizePicklistStatus(row._id as string);
    const count = row.count || 0;
    if (PENDING_STATUSES.has(status)) pending += count;
    else if (PICKING_STATUSES.has(status)) picking += count;
    else dispatching += count;
  }

  return { pending, picking, dispatching, total: pending + picking + dispatching };
}

function deriveOperationalStatus(metrics: Record<string, unknown>, openExceptions: number) {
  const inboundQueue = (metrics.inboundQueue as number) || 0;
  const outboundQueue = (metrics.outboundQueue as number) || 0;
  const criticalAlerts = (metrics.criticalAlerts as number) || 0;
  const capacityUtilization = (metrics.capacityUtilization as Record<string, number>) || {};
  const bins = capacityUtilization.bins ?? 0;
  if (criticalAlerts > 0 || openExceptions > 2 || outboundQueue > 50 || inboundQueue > 25) {
    return { status: 'critical', message: 'Immediate attention required' };
  }
  if (outboundQueue > 20 || inboundQueue > 12 || bins >= 90 || openExceptions > 0) {
    return { status: 'warning', message: 'Elevated load — monitor closely' };
  }
  return { status: 'healthy', message: 'Operations running normally' };
}

async function getMetrics(warehouseKey: ScopedWarehouseKey) {
  const inboundQueue = await GRN.countDocuments(mergeWarehouseFilter({ status: { $in: ['pending', 'in-progress'] } }, warehouseKey));
  const outboundQueue = await Picklist.countDocuments(mergeWarehouseFilter(ACTIVE_PICKLIST_FILTER, warehouseKey));
  const criticalAlerts = await StockAlert.countDocuments(mergeWarehouseFilter({ priority: 'high' }, warehouseKey));

  const totalSKUs = await InventoryItem.countDocuments(warehouseKeyMatch(warehouseKey));
  let inventoryHealth = 0;
  if (totalSKUs > 0) {
    const healthySKUs = await InventoryItem.countDocuments(
      mergeWarehouseFilter({ $expr: { $gte: ['$currentStock', '$minStock'] } }, warehouseKey),
    );
    inventoryHealth = Math.round((healthySKUs / totalSKUs) * 1000) / 10;
  }

  const totalBins = await StorageLocation.countDocuments(warehouseKeyMatch(warehouseKey));
  const occupiedBins = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'occupied' }, warehouseKey));
  const binsUtil = totalBins > 0 ? Math.round((occupiedBins / totalBins) * 1000) / 10 : 0;

  const coldTotal = await StorageLocation.countDocuments(mergeWarehouseFilter({ zone: { $regex: 'cold', $options: 'i' } }, warehouseKey));
  const coldOccupied = await StorageLocation.countDocuments(
    mergeWarehouseFilter({ zone: { $regex: 'cold', $options: 'i' }, status: 'occupied' }, warehouseKey),
  );
  const coldUtil = coldTotal > 0 ? Math.round((coldOccupied / coldTotal) * 1000) / 10 : 0;

  const stageTotal = await StorageLocation.countDocuments(mergeWarehouseFilter({ zone: { $regex: 'stage', $options: 'i' } }, warehouseKey));
  const stageOccupied = await StorageLocation.countDocuments(
    mergeWarehouseFilter({ zone: { $regex: 'stage', $options: 'i' }, status: 'occupied' }, warehouseKey),
  );
  const stageUtil = stageTotal > 0 ? Math.round((stageOccupied / stageTotal) * 1000) / 10 : 0;

  const ambientTotal = Math.max(0, totalBins - coldTotal - stageTotal);
  const ambientOccupied = Math.max(0, occupiedBins - coldOccupied - stageOccupied);
  const ambientUtil = ambientTotal > 0 ? Math.round((ambientOccupied / ambientTotal) * 1000) / 10 : 0;

  return {
    inboundQueue,
    outboundQueue,
    inventoryHealth,
    criticalAlerts,
    capacityUtilization: { bins: binsUtil, coldStorage: coldUtil, stage: stageUtil, ambient: ambientUtil },
  };
}

export async function getWarehouseMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const metrics = await getMetrics(req.locationKey);
    res.status(200).json({ success: true, data: metrics });
  } catch (err) {
    next(err);
  }
}

export async function getOrderFlow(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picklists = await Picklist.find(mergeWarehouseFilter(ACTIVE_PICKLIST_FILTER, req.locationKey))
      .sort({ updatedAt: -1 })
      .limit(20)
      .lean();
    const orderByKey = await loadOrdersForPicklists(req.locationKey, picklists as unknown as Record<string, unknown>[]);
    const flow = (picklists as unknown as Record<string, unknown>[]).map((p) => mapPicklistToFlowEntry(p, orderByKey));
    res.status(200).json({ success: true, data: flow, meta: { count: flow.length } });
  } catch (err) {
    next(err);
  }
}

export async function getDailyReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const warehouseKey = req.locationKey;
    const date =
      (req.query.date ? parseIstDateOnly(String(req.query.date)) : null) ||
      startOfIstDay(new Date());
    const start = startOfIstDay(date);
    const end = endOfIstDayExclusive(start);

    const totalGRNsProcessed = await GRN.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, warehouseKey));
    const totalOrdersPicked = await Picklist.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, warehouseKey));
    const totalItemsAdjusted = await InventoryAdjustment.countDocuments(mergeWarehouseFilter({ timestamp: { $gte: start, $lt: end } }, warehouseKey));

    const qcTotal = await QCInspection.countDocuments(mergeWarehouseFilter({ date: { $gte: start, $lt: end } }, warehouseKey));
    const qcPassed = qcTotal > 0
      ? await QCInspection.countDocuments(mergeWarehouseFilter({ date: { $gte: start, $lt: end }, status: 'passed' }, warehouseKey))
      : 0;
    const qcPassRate = qcTotal > 0 ? `${Math.round((qcPassed / qcTotal) * 1000) / 10}%` : 'N/A';

    const activeStaff = await Staff.countDocuments(mergeWarehouseFilter({ status: { $in: ['active', 'Active'] } }, warehouseKey));

    const topPerformers = await Picklist.aggregate([
      { $match: mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, warehouseKey) },
      { $group: { _id: '$picker', tasks: { $sum: 1 } } },
      { $sort: { tasks: -1 } },
      { $limit: 5 },
      { $project: { name: '$_id', tasks: 1, _id: 0 } },
    ]);

    res.status(200).json({
      success: true,
      data: {
        date: start.toISOString().split('T')[0],
        stats: { totalGRNsProcessed, totalOrdersPicked, totalItemsAdjusted, qcPassRate, activeStaff },
        topPerformers,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getOperationsView(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const warehouseKey = req.locationKey;
    const lastUpdate = new Date().toISOString();
    const metrics = await getMetrics(warehouseKey);

    const picklists = await Picklist.find(mergeWarehouseFilter(ACTIVE_PICKLIST_FILTER, warehouseKey))
      .sort({ updatedAt: -1 })
      .limit(20)
      .lean();
    const orderByKey = await loadOrdersForPicklists(warehouseKey, picklists as unknown as Record<string, unknown>[]);
    const recentOrders = (picklists as unknown as Record<string, unknown>[]).map((p) => mapPicklistToFlowEntry(p, orderByKey));
    const orderFlowCounts = await countOrderFlowByStatus(warehouseKey);

    const openExceptions = await WarehouseException.countDocuments(
      mergeWarehouseFilter({ status: { $in: ['open', 'investigating'] } }, warehouseKey),
    );
    const activeStaff = await Staff.countDocuments(mergeWarehouseFilter({ status: { $in: ['active', 'Active'] } }, warehouseKey));

    const zonesAgg = await StorageLocation.aggregate([
      { $match: warehouseKeyMatch(warehouseKey) },
      {
        $group: {
          _id: '$zone',
          total: { $sum: 1 },
          occupied: { $sum: { $cond: [{ $eq: ['$status', 'occupied'] }, 1, 0] } },
        },
      },
      {
        $project: {
          id: '$_id',
          name: '$_id',
          utilization: { $cond: [{ $gt: ['$total', 0] }, { $multiply: [{ $divide: ['$occupied', '$total'] }, 100] }, 0] },
          total: 1,
          occupied: 1,
        },
      },
      { $sort: { utilization: -1 } },
      { $limit: 12 },
    ]);

    const zones = zonesAgg.map((z) => ({
      id: z.id || 'unknown',
      name: z.name || 'unknown',
      utilization: Math.round((z.utilization || 0) * 10) / 10,
      total: z.total || 0,
      occupied: z.occupied || 0,
    }));

    const equipmentAgg = await WarehouseEquipment.aggregate([
      { $match: warehouseKeyMatch(warehouseKey) },
      {
        $group: {
          _id: '$type',
          total: { $sum: 1 },
          active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
          maintenance: { $sum: { $cond: [{ $eq: ['$status', 'maintenance'] }, 1, 0] } },
        },
      },
    ]);
    const equipmentStatus: Record<string, { total: number; active: number; maintenance: number }> = {};
    for (const e of equipmentAgg) {
      const key = (e._id as string) || 'other';
      equipmentStatus[key] = { total: e.total, active: e.active, maintenance: e.maintenance };
    }

    const { status: operationalStatus, message: statusMessage } = deriveOperationalStatus(
      metrics as unknown as Record<string, unknown>,
      openExceptions,
    );

    res.status(200).json({
      success: true,
      data: {
        lastUpdate,
        operationalStatus,
        statusMessage,
        metrics,
        orderFlow: {
          total: orderFlowCounts.total,
          byStatus: { picking: orderFlowCounts.picking, pending: orderFlowCounts.pending, dispatching: orderFlowCounts.dispatching },
          recent: recentOrders,
        },
        zones,
        equipmentStatus,
        openExceptions,
        activeStaff,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function getAnalytics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const warehouseKey = req.locationKey;
    const weeklyData = [];
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const now = new Date();

    for (let i = 6; i >= 0; i--) {
      const start = addIstDays(now, -i);
      const end = endOfIstDayExclusive(start);

      const inbound = await GRN.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, warehouseKey));
      const outbound = await Picklist.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, warehouseKey));

      const istDow = new Date(start.getTime() + IST_OFFSET_MS).getUTCDay();
      weeklyData.push({ day: days[istDow], inbound, outbound, productivity: 85 + (inbound + outbound) });
    }

    const totalLocations = await StorageLocation.countDocuments(warehouseKeyMatch(warehouseKey));
    const occupied = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'occupied' }, warehouseKey));
    const restricted = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'restricted' }, warehouseKey));
    const empty = totalLocations - occupied - restricted;

    const storageData = [
      { name: 'Occupied', value: totalLocations > 0 ? Math.round((occupied / totalLocations) * 100) : 0, color: '#0891b2' },
      { name: 'Empty', value: totalLocations > 0 ? Math.round((empty / totalLocations) * 100) : 0, color: '#64748B' },
      { name: 'Restricted', value: totalLocations > 0 ? Math.round((restricted / totalLocations) * 100) : 0, color: '#EF4444' },
    ];

    const inventoryByCategory = await InventoryItem.aggregate([
      { $match: warehouseKeyMatch(warehouseKey) },
      { $group: { _id: '$category', value: { $sum: '$currentStock' } } },
      { $project: { category: '$_id', value: 1, _id: 0 } },
      { $sort: { value: -1 } },
      { $limit: 5 },
    ]);

    const totalStaff = await Staff.countDocuments(warehouseKeyMatch(warehouseKey));
    const activeStaff = await Staff.countDocuments(mergeWarehouseFilter({ status: 'Active' }, warehouseKey));
    const attendanceRate = totalStaff > 0 ? Math.round((activeStaff / totalStaff) * 100) : 0;

    const totalSKUs = await InventoryItem.countDocuments(warehouseKeyMatch(warehouseKey));
    const stockouts = await InventoryItem.countDocuments(mergeWarehouseFilter({ $expr: { $lte: ['$currentStock', 0] } }, warehouseKey));

    const metricsPayload = {
      inboundTurnaround: '94%',
      outboundOnTime: '92%',
      pickingSpeed: '88',
      accuracy: '99.8%',
      shrinkage: '0.15%',
      turnoverRate: '14 days',
      avgUPH: '92',
      errorRate: '2%',
      attendance: `${attendanceRate}%`,
      totalStaff: String(totalStaff),
      activeStaff: String(activeStaff),
      totalSKUs: String(totalSKUs),
      stockouts: String(stockouts),
      expiringSoon: '0',
    };

    res.status(200).json({
      success: true,
      data: { weeklyData, storageData, inventoryData: inventoryByCategory, metrics: metricsPayload },
    });
  } catch (err) {
    next(err);
  }
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function getLiveAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const today = startOfIstDay();
    const checkedIn = await WarehouseAttendance.find(
      mergeWarehouseFilter({ status: 'check-in', timestamp: { $gte: today } }, wk),
    ).lean();
    const staffIds = checkedIn.map((a) => (a as Record<string, unknown>).staffId);
    const staffList = staffIds.length
      ? await Staff.find(mergeWarehouseFilter({ id: { $in: staffIds } }, wk)).lean()
      : [];
    res.json({ success: true, data: { count: staffList.length, staff: staffList } });
  } catch (err) {
    next(err);
  }
}

// ─── Devices ──────────────────────────────────────────────────────────────────

export async function listDevices(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const devices = await HSDDevice.find(mergeWarehouseFilter({ type: 'hsd-device' }, wk)).lean();
    res.json({ success: true, data: devices });
  } catch (err) {
    next(err);
  }
}

export async function createDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `DEV-${Date.now()}`;
    const device = await HSDDevice.create({ ...req.body, id, type: 'hsd-device', ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: device });
  } catch (err) {
    next(err);
  }
}

export async function patchDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const device = await HSDDevice.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: updates },
      { new: true },
    ).lean();
    if (!device) { res.status(404).json({ success: false, message: 'Device not found' }); return; }
    res.json({ success: true, data: device });
  } catch (err) {
    next(err);
  }
}

// ─── Equipment ────────────────────────────────────────────────────────────────

export async function getEquipmentDevices(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const devices = await WarehouseEquipment.find(mergeWarehouseFilter({ type: 'hsd-device' }, wk)).lean();
    res.json({ success: true, data: devices });
  } catch (err) {
    next(err);
  }
}

export async function getEquipmentDeviceDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const device = await WarehouseEquipment.findOne(mergeWarehouseFilter({ id: req.params.id, type: 'hsd-device' }, wk)).lean();
    if (!device) { res.status(404).json({ success: false, message: 'Device not found' }); return; }
    res.json({ success: true, data: device });
  } catch (err) {
    next(err);
  }
}

export async function getMachinery(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const machinery = await WarehouseEquipment.find(
      mergeWarehouseFilter({ type: { $nin: ['hsd-device'] } }, wk),
    ).lean();
    res.json({ success: true, data: machinery });
  } catch (err) {
    next(err);
  }
}

export async function addMachinery(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `EQ-${Date.now()}`;
    const item = await WarehouseEquipment.create({ ...req.body, id, ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function getMachineryDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const item = await WarehouseEquipment.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Equipment not found' }); return; }
    const issues = await EquipmentIssue.find(mergeWarehouseFilter({ equipmentId: req.params.id }, wk)).lean();
    res.json({ success: true, data: { ...item as Record<string, unknown>, issues } });
  } catch (err) {
    next(err);
  }
}

export async function reportEquipmentIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `EI-${Date.now()}`;
    const issue = await EquipmentIssue.create({
      ...req.body,
      id,
      equipmentId: req.params.id,
      reportedBy: req.user!.userId,
      reportedAt: new Date(),
      status: 'open',
      ...warehouseFieldsForCreate(wk),
    });
    res.status(201).json({ success: true, data: issue });
  } catch (err) {
    next(err);
  }
}

export async function resolveEquipmentIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const issue = await EquipmentIssue.findOneAndUpdate(
      mergeWarehouseFilter({ equipmentId: req.params.id, status: { $ne: 'resolved' } }, wk),
      { $set: { status: 'resolved', resolvedAt: new Date(), resolutionNotes: req.body.notes || '' } },
      { new: true },
    ).lean();
    res.json({ success: true, data: issue });
  } catch (err) {
    next(err);
  }
}

export async function exportEquipment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await WarehouseEquipment.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

// ─── Exceptions ───────────────────────────────────────────────────────────────

export async function getExceptions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.category) filter.category = req.query.category;
    const exceptions = await WarehouseException.find(mergeWarehouseFilter(filter, wk)).sort({ reportedAt: -1 }).lean();
    res.json({ success: true, data: exceptions, meta: { count: exceptions.length } });
  } catch (err) {
    next(err);
  }
}

export async function reportException(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `EXC-${Date.now()}`;
    const exc = await WarehouseException.create({
      ...req.body,
      id,
      reportedBy: req.user!.userId,
      reportedAt: new Date(),
      status: 'open',
      ...warehouseFieldsForCreate(wk),
    });
    res.status(201).json({ success: true, data: exc });
  } catch (err) {
    next(err);
  }
}

export async function exportExceptions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await WarehouseException.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function getExceptionDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const exc = await WarehouseException.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!exc) { res.status(404).json({ success: false, message: 'Exception not found' }); return; }
    res.json({ success: true, data: exc });
  } catch (err) {
    next(err);
  }
}

export async function updateExceptionStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const exc = await WarehouseException.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: req.body.status, resolutionNotes: req.body.notes, resolvedAt: req.body.status === 'resolved' ? new Date() : undefined } },
      { new: true },
    ).lean();
    if (!exc) { res.status(404).json({ success: false, message: 'Exception not found' }); return; }
    res.json({ success: true, data: exc });
  } catch (err) {
    next(err);
  }
}

export async function rejectShipment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const exc = await WarehouseException.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: 'resolved', resolutionNotes: `Shipment rejected: ${req.body.reason || ''}`, resolvedAt: new Date() } },
      { new: true },
    ).lean();
    res.json({ success: true, data: exc });
  } catch (err) {
    next(err);
  }
}

export async function acceptPartial(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const exc = await WarehouseException.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: 'resolved', resolutionNotes: `Partial acceptance: ${req.body.notes || ''}`, resolvedAt: new Date() } },
      { new: true },
    ).lean();
    res.json({ success: true, data: exc });
  } catch (err) {
    next(err);
  }
}

// ─── Inbound ──────────────────────────────────────────────────────────────────

export async function getInboundSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const pending = await GRN.countDocuments(mergeWarehouseFilter({ status: 'pending' }, wk));
    const inProgress = await GRN.countDocuments(mergeWarehouseFilter({ status: 'in-progress' }, wk));
    const completed = await GRN.countDocuments(mergeWarehouseFilter({ status: 'completed' }, wk));
    const discrepancy = await GRN.countDocuments(mergeWarehouseFilter({ status: 'discrepancy' }, wk));
    const docks = await DockSlot.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data: { pending, inProgress, completed, discrepancy, totalDocks: docks.length, docks } });
  } catch (err) {
    next(err);
  }
}

export async function getGRNs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    const grns = await GRN.find(mergeWarehouseFilter(filter, wk)).sort({ timestamp: -1 }).lean();
    res.json({ success: true, data: grns, meta: { count: grns.length } });
  } catch (err) {
    next(err);
  }
}

export async function createGRN(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `GRN-${Date.now()}`;
    const grn = await GRN.create({ ...req.body, id, status: 'pending', timestamp: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: grn });
  } catch (err) {
    next(err);
  }
}

export async function exportGRNs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await GRN.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function getGRNDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const grn = await GRN.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!grn) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json({ success: true, data: grn });
  } catch (err) {
    next(err);
  }
}

export async function startGRN(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const grn = await GRN.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: 'in-progress' } },
      { new: true },
    ).lean();
    if (!grn) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json({ success: true, data: grn });
  } catch (err) {
    next(err);
  }
}

export async function completeGRN(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const grn = await GRN.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: 'completed' } },
      { new: true },
    ).lean();
    if (!grn) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json({ success: true, data: grn });
  } catch (err) {
    next(err);
  }
}

export async function logGRNDiscrepancy(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const grn = await GRN.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: 'discrepancy', discrepancyNotes: req.body.notes, discrepancyType: req.body.type } },
      { new: true },
    ).lean();
    if (!grn) { res.status(404).json({ success: false, message: 'GRN not found' }); return; }
    res.json({ success: true, data: grn });
  } catch (err) {
    next(err);
  }
}

export async function getDocks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const docks = await DockSlot.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data: docks });
  } catch (err) {
    next(err);
  }
}

export async function updateDock(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const dock = await DockSlot.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: updates },
      { new: true },
    ).lean();
    if (!dock) { res.status(404).json({ success: false, message: 'Dock not found' }); return; }
    res.json({ success: true, data: dock });
  } catch (err) {
    next(err);
  }
}

// ─── Inventory ────────────────────────────────────────────────────────────────

export async function getInventorySummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const totalSKUs = await InventoryItem.countDocuments(warehouseKeyMatch(wk));
    const lowStock = await InventoryItem.countDocuments(mergeWarehouseFilter({ $expr: { $lt: ['$currentStock', '$minStock'] } }, wk));
    const outOfStock = await InventoryItem.countDocuments(mergeWarehouseFilter({ $expr: { $lte: ['$currentStock', 0] } }, wk));
    const totalLocations = await StorageLocation.countDocuments(warehouseKeyMatch(wk));
    const occupied = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'occupied' }, wk));
    const totalAlerts = await StockAlert.countDocuments(warehouseKeyMatch(wk));
    res.json({ success: true, data: { totalSKUs, lowStock, outOfStock, totalLocations, occupied, emptyLocations: totalLocations - occupied, totalAlerts } });
  } catch (err) {
    next(err);
  }
}

export async function getInventoryMeta(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const categories = await InventoryItem.distinct('category', warehouseKeyMatch(wk));
    const zones = await StorageLocation.distinct('zone', warehouseKeyMatch(wk));
    res.json({ success: true, data: { categories, zones } });
  } catch (err) {
    next(err);
  }
}

export async function listInventoryItems(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.category) filter.category = req.query.category;
    if (req.query.search) filter.$or = [{ sku: { $regex: req.query.search, $options: 'i' } }, { productName: { $regex: req.query.search, $options: 'i' } }];
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Number(req.query.limit) || 20);
    const items = await InventoryItem.find(mergeWarehouseFilter(filter, wk)).sort({ productName: 1 }).skip((page - 1) * limit).limit(limit).lean();
    const total = await InventoryItem.countDocuments(mergeWarehouseFilter(filter, wk));
    res.json({ success: true, data: items, meta: { total, page, limit, pages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function getInventoryItemById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const item = await InventoryItem.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Item not found' }); return; }
    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function updateInventoryItem(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const item = await InventoryItem.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { ...req.body, lastUpdated: new Date() } },
      { new: true },
    ).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Item not found' }); return; }
    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function listStorageLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.zone) filter.zone = req.query.zone;
    const locations = await StorageLocation.find(mergeWarehouseFilter(filter, wk)).lean();
    res.json({ success: true, data: locations, meta: { count: locations.length } });
  } catch (err) {
    next(err);
  }
}

export async function getStorageLocationById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const loc = await StorageLocation.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!loc) { res.status(404).json({ success: false, message: 'Location not found' }); return; }
    res.json({ success: true, data: loc });
  } catch (err) {
    next(err);
  }
}

export async function listAdjustments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const adjustments = await InventoryAdjustment.find(warehouseKeyMatch(wk)).sort({ timestamp: -1 }).limit(100).lean();
    res.json({ success: true, data: adjustments });
  } catch (err) {
    next(err);
  }
}

export async function createAdjustment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `ADJ-${Date.now()}`;
    const adj = await InventoryAdjustment.create({ ...req.body, id, user: req.user!.userId, timestamp: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: adj });
  } catch (err) {
    next(err);
  }
}

export async function listCycleCounts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const counts = await CycleCount.find(warehouseKeyMatch(wk)).sort({ scheduledDate: -1 }).lean();
    res.json({ success: true, data: counts });
  } catch (err) {
    next(err);
  }
}

export async function getCycleCountById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const count = await CycleCount.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!count) { res.status(404).json({ success: false, message: 'Cycle count not found' }); return; }
    res.json({ success: true, data: count });
  } catch (err) {
    next(err);
  }
}

export async function createCycleCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `CC-${Date.now()}`;
    const countId = `CNT-${Date.now()}`;
    const cc = await CycleCount.create({ ...req.body, id, countId, status: 'scheduled', itemsTotal: 0, itemsCounted: 0, discrepancies: 0, items: [], ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: cc });
  } catch (err) {
    next(err);
  }
}

export async function updateCycleCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const cc = await CycleCount.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: updates }, { new: true }).lean();
    if (!cc) { res.status(404).json({ success: false, message: 'Cycle count not found' }); return; }
    res.json({ success: true, data: cc });
  } catch (err) {
    next(err);
  }
}

export async function startCycleCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const cc = await CycleCount.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: { status: 'in-progress' } }, { new: true }).lean();
    if (!cc) { res.status(404).json({ success: false, message: 'Cycle count not found' }); return; }
    res.json({ success: true, data: cc });
  } catch (err) {
    next(err);
  }
}

export async function completeCycleCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const cc = await CycleCount.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: { status: 'completed', ...req.body } }, { new: true }).lean();
    if (!cc) { res.status(404).json({ success: false, message: 'Cycle count not found' }); return; }
    res.json({ success: true, data: cc });
  } catch (err) {
    next(err);
  }
}

export async function listInternalTransfers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const transfers = await InternalTransfer.find(warehouseKeyMatch(wk)).sort({ timestamp: -1 }).lean();
    res.json({ success: true, data: transfers });
  } catch (err) {
    next(err);
  }
}

export async function getInternalTransferById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const t = await InternalTransfer.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!t) { res.status(404).json({ success: false, message: 'Transfer not found' }); return; }
    res.json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function createInternalTransfer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `IT-${Date.now()}`;
    const transferId = `TRF-${Date.now()}`;
    const t = await InternalTransfer.create({ ...req.body, id, transferId, initiatedBy: req.user!.userId, status: 'pending', timestamp: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function updateTransferStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const t = await InternalTransfer.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: req.body.status, completedAt: req.body.status === 'completed' ? new Date() : null } },
      { new: true },
    ).lean();
    if (!t) { res.status(404).json({ success: false, message: 'Transfer not found' }); return; }
    res.json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function listStockAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const alerts = await StockAlert.find(warehouseKeyMatch(wk)).sort({ priority: 1, lastUpdated: -1 }).lean();
    res.json({ success: true, data: alerts });
  } catch (err) {
    next(err);
  }
}

export async function generateStockAlerts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const lowItems = await InventoryItem.find(mergeWarehouseFilter({ $expr: { $lt: ['$currentStock', '$minStock'] } }, wk)).lean();
    const created: unknown[] = [];
    for (const item of lowItems as Record<string, unknown>[]) {
      const existing = await StockAlert.findOne(mergeWarehouseFilter({ sku: item.sku as string, type: 'low-stock' }, wk)).lean();
      if (!existing) {
        const id = `SA-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const alert = await StockAlert.create({
          id, sku: item.sku, productName: item.productName, type: 'low-stock',
          currentLevel: item.currentStock, threshold: item.minStock,
          priority: (item.currentStock as number) === 0 ? 'high' : 'medium',
          lastUpdated: new Date(), ...warehouseFieldsForCreate(wk),
        });
        created.push(alert);
      }
    }
    res.json({ success: true, data: { generated: created.length, alerts: created } });
  } catch (err) {
    next(err);
  }
}

export async function createReorderRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `RO-${Date.now()}`;
    const reorder = await ReorderRequest.create({ ...req.body, id, requestedBy: req.user!.userId, timestamp: new Date(), status: 'pending', ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: reorder });
  } catch (err) {
    next(err);
  }
}

export async function exportInventory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await InventoryItem.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function listNotifications(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const userId = req.user!.userId;
    const limit = Math.min(100, Number(req.query.limit) || 30);
    const notifications = await WarehouseNotification.find(warehouseKeyMatch(wk)).sort({ createdAt: -1 }).limit(limit).lean();
    const result = (notifications as Record<string, unknown>[]).map((n) => ({
      ...n,
      read: Array.isArray(n.readByUserIds) && (n.readByUserIds as string[]).includes(userId),
    }));
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

export async function markNotificationRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const userId = req.user!.userId;
    const n = await WarehouseNotification.findOneAndUpdate(
      mergeWarehouseFilter({ _id: req.params.id }, wk),
      { $addToSet: { readByUserIds: userId } },
      { new: true },
    ).lean();
    if (!n) { res.status(404).json({ success: false, message: 'Notification not found' }); return; }
    res.json({ success: true, data: n });
  } catch (err) {
    next(err);
  }
}

export async function markAllNotificationsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const userId = req.user!.userId;
    await WarehouseNotification.updateMany(warehouseKeyMatch(wk), { $addToSet: { readByUserIds: userId } });
    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) {
    next(err);
  }
}

// ─── Orders ───────────────────────────────────────────────────────────────────

export async function listOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    const orders = await WarehouseOrder.find(mergeWarehouseFilter(filter, wk)).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ success: true, data: orders, meta: { count: orders.length } });
  } catch (err) {
    next(err);
  }
}

export async function assignOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const order = await WarehouseOrder.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.orderId }, wk),
      { $set: { riderId: req.body.riderId, status: 'assigned' } },
      { new: true },
    ).lean();
    if (!order) { res.status(404).json({ success: false, message: 'Order not found' }); return; }
    res.json({ success: true, data: order });
  } catch (err) {
    next(err);
  }
}

export async function alertOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const order = await WarehouseOrder.findOne(mergeWarehouseFilter({ id: req.params.orderId }, wk)).lean();
    if (!order) { res.status(404).json({ success: false, message: 'Order not found' }); return; }
    const id = `NOT-${Date.now()}`;
    const notif = await WarehouseNotification.create({
      title: `Alert: Order ${req.params.orderId}`,
      body: req.body.message || 'Alert raised for order',
      category: 'outbound',
      channel: 'in-app',
      refType: 'order',
      refId: req.params.orderId,
      readByUserIds: [],
      ...warehouseFieldsForCreate(wk),
    });
    void id;
    res.json({ success: true, data: notif });
  } catch (err) {
    next(err);
  }
}

// ─── Outbound ─────────────────────────────────────────────────────────────────

export async function getPicklists(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    const picklists = await Picklist.find(mergeWarehouseFilter(filter, wk)).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: picklists, meta: { count: picklists.length } });
  } catch (err) {
    next(err);
  }
}

export async function getPicklistDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const pl = await Picklist.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!pl) { res.status(404).json({ success: false, message: 'Picklist not found' }); return; }
    res.json({ success: true, data: pl });
  } catch (err) {
    next(err);
  }
}

export async function assignPicker(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const pl = await Picklist.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { pickerId: req.body.pickerId, picker: req.body.pickerName, status: 'assigned' } },
      { new: true },
    ).lean();
    if (!pl) { res.status(404).json({ success: false, message: 'Picklist not found' }); return; }
    res.json({ success: true, data: pl });
  } catch (err) {
    next(err);
  }
}

export async function listBatches(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const batches = await PickingBatch.find(warehouseKeyMatch(wk)).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: batches });
  } catch (err) {
    next(err);
  }
}

export async function createBatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `BATCH-${Date.now()}`;
    const batch = await PickingBatch.create({ ...req.body, id, status: 'pending', ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: batch });
  } catch (err) {
    next(err);
  }
}

export async function getBatchDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const batch = await PickingBatch.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!batch) { res.status(404).json({ success: false, message: 'Batch not found' }); return; }
    res.json({ success: true, data: batch });
  } catch (err) {
    next(err);
  }
}

export async function getPickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const pickers = await Staff.find(mergeWarehouseFilter({ role: 'Picker' }, wk)).lean();
    res.json({ success: true, data: pickers });
  } catch (err) {
    next(err);
  }
}

export async function getPickerOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const picklists = await Picklist.find(mergeWarehouseFilter({ pickerId: req.params.id, status: { $nin: ['completed'] } }, wk)).lean();
    res.json({ success: true, data: picklists });
  } catch (err) {
    next(err);
  }
}

export async function getActiveRoutes(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const orders = await WarehouseOrder.find(mergeWarehouseFilter({ status: { $in: ['assigned', 'in_transit', 'picked_up'] } }, wk))
      .select('id riderId zone pickupLocation dropLocation status delivery')
      .lean();
    res.json({ success: true, data: { routes: orders } });
  } catch (err) {
    next(err);
  }
}

export async function getRouteMap(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const order = await WarehouseOrder.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!order) { res.status(404).json({ success: false, message: 'Route not found' }); return; }
    res.json({ success: true, data: order });
  } catch (err) {
    next(err);
  }
}

export async function getConsolidatedPicks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const batches = await PickingBatch.find(mergeWarehouseFilter({ status: { $nin: ['completed'] } }, wk)).lean();
    res.json({ success: true, data: batches });
  } catch (err) {
    next(err);
  }
}

// ─── QC ───────────────────────────────────────────────────────────────────────

export async function getInspections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    const items = await QCInspection.find(mergeWarehouseFilter(filter, wk)).sort({ date: -1 }).lean();
    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

export async function createInspection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `QC-${Date.now()}`;
    const inspectionId = `INS-${Date.now()}`;
    const item = await QCInspection.create({ ...req.body, id, inspectionId, status: 'pending', date: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function getInspectionDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const item = await QCInspection.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Inspection not found' }); return; }
    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function updateInspection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const item = await QCInspection.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: updates }, { new: true }).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Inspection not found' }); return; }
    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function getTemperatureLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const logs = await TemperatureLog.find(warehouseKeyMatch(wk)).sort({ timestamp: -1 }).limit(100).lean();
    res.json({ success: true, data: logs });
  } catch (err) {
    next(err);
  }
}

export async function createTemperatureLog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `TL-${Date.now()}`;
    const log = await TemperatureLog.create({ ...req.body, id, timestamp: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: log });
  } catch (err) {
    next(err);
  }
}

export async function getTempChart(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const log = await TemperatureLog.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!log) { res.status(404).json({ success: false, message: 'Log not found' }); return; }
    const zone = (log as Record<string, unknown>).zone as string;
    const history = await TemperatureLog.find(mergeWarehouseFilter({ zone }, wk)).sort({ timestamp: -1 }).limit(24).lean();
    res.json({ success: true, data: { log, history } });
  } catch (err) {
    next(err);
  }
}

export async function getRejections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const items = await BatchRejection.find(warehouseKeyMatch(wk)).sort({ rejectedAt: -1 }).lean();
    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

export async function logRejection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `REJ-${Date.now()}`;
    const item = await BatchRejection.create({ ...req.body, id, rejectedBy: req.user!.userId, rejectedAt: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

export async function getComplianceDocs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const docs = await ComplianceDoc.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data: docs });
  } catch (err) {
    next(err);
  }
}

export async function getComplianceDoc(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const doc = await ComplianceDoc.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!doc) { res.status(404).json({ success: false, message: 'Document not found' }); return; }
    res.json({ success: true, data: doc });
  } catch (err) {
    next(err);
  }
}

export async function getSamples(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const samples = await SampleTest.find(warehouseKeyMatch(wk)).sort({ testDate: -1 }).lean();
    res.json({ success: true, data: samples });
  } catch (err) {
    next(err);
  }
}

export async function createSample(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `ST-${Date.now()}`;
    const sampleId = `SMP-${Date.now()}`;
    const sample = await SampleTest.create({ ...req.body, id, sampleId, result: 'pending', testDate: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: sample });
  } catch (err) {
    next(err);
  }
}

export async function updateSample(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const sample = await SampleTest.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: updates }, { new: true }).lean();
    if (!sample) { res.status(404).json({ success: false, message: 'Sample not found' }); return; }
    res.json({ success: true, data: sample });
  } catch (err) {
    next(err);
  }
}

export async function getComplianceChecks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const checks = await ComplianceCheck.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data: checks });
  } catch (err) {
    next(err);
  }
}

export async function toggleComplianceCheck(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const check = await ComplianceCheck.findOne(mergeWarehouseFilter({ id: req.params.id }, wk));
    if (!check) { res.status(404).json({ success: false, message: 'Check not found' }); return; }
    check.completed = !check.completed;
    if (check.completed) { check.completedAt = new Date(); check.completedBy = req.user!.userId; }
    await check.save();
    res.json({ success: true, data: check });
  } catch (err) {
    next(err);
  }
}

// ─── Staff ────────────────────────────────────────────────────────────────────

export async function getStaffSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const total = await Staff.countDocuments(warehouseKeyMatch(wk));
    const active = await Staff.countDocuments(mergeWarehouseFilter({ status: 'Active' }, wk));
    const onBreak = await Staff.countDocuments(mergeWarehouseFilter({ status: 'Break' }, wk));
    const offline = await Staff.countDocuments(mergeWarehouseFilter({ status: 'Offline' }, wk));
    const byRole = await Staff.aggregate([{ $match: warehouseKeyMatch(wk) }, { $group: { _id: '$role', count: { $sum: 1 } } }]);
    res.json({ success: true, data: { total, active, onBreak, offline, byRole } });
  } catch (err) {
    next(err);
  }
}

export async function listStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.status) filter.status = req.query.status;
    const staff = await Staff.find(mergeWarehouseFilter(filter, wk)).lean();
    res.json({ success: true, data: staff });
  } catch (err) {
    next(err);
  }
}

export async function listShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const filter: Record<string, unknown> = {};
    if (req.query.date) filter.date = { $gte: new Date(req.query.date as string) };
    const shifts = await Shift.find(mergeWarehouseFilter(filter, wk)).sort({ date: -1 }).lean();
    res.json({ success: true, data: shifts });
  } catch (err) {
    next(err);
  }
}

export async function createShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `SHF-${Date.now()}`;
    const shift = await Shift.create({ ...req.body, id, ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: shift });
  } catch (err) {
    next(err);
  }
}

export async function getShiftById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const shift = await Shift.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!shift) { res.status(404).json({ success: false, message: 'Shift not found' }); return; }
    res.json({ success: true, data: shift });
  } catch (err) {
    next(err);
  }
}

export async function updateShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const updates = stripImmutableWarehouseFields(req.body as Record<string, unknown>);
    const shift = await Shift.findOneAndUpdate(mergeWarehouseFilter({ id: req.params.id }, wk), { $set: updates }, { new: true }).lean();
    if (!shift) { res.status(404).json({ success: false, message: 'Shift not found' }); return; }
    res.json({ success: true, data: shift });
  } catch (err) {
    next(err);
  }
}

export async function getShiftCoverage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const today = startOfIstDay();
    const end = addIstDays(today, 7);
    const slots = await WarehouseShiftSlot.find(mergeWarehouseFilter({ date: { $gte: today, $lt: end } }, wk)).lean();
    res.json({ success: true, data: slots });
  } catch (err) {
    next(err);
  }
}

export async function getWeeklyRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const today = startOfIstDay();
    const end = addIstDays(today, 7);
    const shifts = await Shift.find(mergeWarehouseFilter({ date: { $gte: today, $lt: end } }, wk)).sort({ date: 1 }).lean();
    res.json({ success: true, data: shifts });
  } catch (err) {
    next(err);
  }
}

export async function publishWeeklyRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'Weekly roster published', publishedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function listAbsences(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const absences = await Absence.find(warehouseKeyMatch(wk)).sort({ date: -1 }).lean();
    res.json({ success: true, data: absences });
  } catch (err) {
    next(err);
  }
}

export async function logAbsence(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `ABS-${Date.now()}`;
    const absence = await Absence.create({ ...req.body, id, date: req.body.date ? new Date(req.body.date) : new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: absence });
  } catch (err) {
    next(err);
  }
}

export async function autoAssignShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'Auto-assign completed', assigned: 0 });
  } catch (err) {
    next(err);
  }
}

export async function getStaffPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const staff = await Staff.find(warehouseKeyMatch(wk)).select('id name role performance productivity status').lean();
    res.json({ success: true, data: staff });
  } catch (err) {
    next(err);
  }
}

export async function getIncentiveCriteria(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({
      success: true,
      data: {
        criteria: [
          { label: 'Orders Completed', target: 50, bonus: 500 },
          { label: 'Attendance', target: '100%', bonus: 300 },
          { label: 'Zero Errors', target: true, bonus: 200 },
        ],
      },
    });
  } catch (err) {
    next(err);
  }
}

// ─── Transfers (Inter-Warehouse) ──────────────────────────────────────────────

export async function listInterWarehouseTransfers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const transfers = await InterWarehouseTransfer.find(warehouseKeyMatch(wk)).sort({ requestedAt: -1 }).lean();
    res.json({ success: true, data: transfers });
  } catch (err) {
    next(err);
  }
}

export async function requestInterWarehouseTransfer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `IWT-${Date.now()}`;
    const t = await InterWarehouseTransfer.create({ ...req.body, id, status: 'pending', progress: 0, requestedBy: req.user!.userId, requestedAt: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function getInterWarehouseTransferDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const t = await InterWarehouseTransfer.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!t) { res.status(404).json({ success: false, message: 'Transfer not found' }); return; }
    res.json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function getInterWarehouseTransferItems(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const t = await InterWarehouseTransfer.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!t) { res.status(404).json({ success: false, message: 'Transfer not found' }); return; }
    res.json({ success: true, data: { transferId: req.params.id, items: [] } });
  } catch (err) {
    next(err);
  }
}

export async function updateInterWarehouseTransferStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const t = await InterWarehouseTransfer.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: req.body.status } },
      { new: true },
    ).lean();
    if (!t) { res.status(404).json({ success: false, message: 'Transfer not found' }); return; }
    res.json({ success: true, data: t });
  } catch (err) {
    next(err);
  }
}

export async function exportInterWarehouseTransfers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await InterWarehouseTransfer.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

// ─── WD Transfer Requests (Warehouse → Darkstore) ────────────────────────────

export async function getWDTransferRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, warehouseId } = req.query;
    const filter: Record<string, unknown> = {};
    // Location scope: a warehouse only sees goods requests addressed to it.
    const allowed = await ownWarehouseCandidates(req);
    if (warehouseId) {
      if (allowed !== null) await assertWarehouseAccess(req, 'write', String(warehouseId));
      filter.warehouse_id = warehouseId;
    } else if (allowed !== null) {
      const ids = allowed.filter((v) => mongoose.Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v));
      filter.warehouse_id = { $in: [...ids, ...ids.map((id) => new mongoose.Types.ObjectId(id))] };
    }
    if (status) filter.status = status;
    const requests = await WDTransferRequest.find(filter).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: requests });
  } catch (err) { next(err); }
}

export async function getWDTransferRequestById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const request = await WDTransferRequest.findOne({ transfer_id: req.params.id }).lean();
    if (!request) { res.status(404).json({ success: false, message: 'Transfer request not found' }); return; }
    await assertWarehouseAccess(req, 'write', String(request.warehouse_id));
    res.json({ success: true, data: request });
  } catch (err) { next(err); }
}

export async function getWDTransferLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const owner = await WDTransferRequest.findOne({ transfer_id: req.params.id }).select('warehouse_id').lean();
    if (!owner) { res.status(404).json({ success: false, message: 'Transfer request not found' }); return; }
    await assertWarehouseAccess(req, 'write', String(owner.warehouse_id));
    const logs = await WDTransferLog.find({ transfer_id: req.params.id }).sort({ createdAt: 1 }).lean();
    res.json({ success: true, data: logs });
  } catch (err) { next(err); }
}

type WDRequestDoc = mongoose.HydratedDocument<IWDTransferRequest>;
type WDItem = {
  product_id?: mongoose.Types.ObjectId;
  product_name: string;
  sku: string;
  requested_qty: number;
  approved_qty: number;
  packed_qty: number;
  received_qty: number;
};

function wdActor(req: Request): string {
  return req.user?.userId || req.user?.email || 'system';
}

async function loadWDRequest(req: Request, id: string, expected: WDRequestDoc['status'], verb: string): Promise<WDRequestDoc> {
  const request = await WDTransferRequest.findOne({ transfer_id: id });
  if (!request) throw AppError.notFound('Transfer request not found');
  // Only the warehouse the request is addressed to may act on it.
  await assertWarehouseAccess(req, 'write', String(request.warehouse_id));
  if (request.status !== expected) throw AppError.conflict(`Cannot ${verb} a request that is ${request.status}`);
  return request;
}

function wdItems(request: WDRequestDoc): WDItem[] {
  return (request.toObject().items as WDItem[]).map((i) => ({ ...i }));
}

/** Fills in missing product_id from the catalogue so stock can be matched by product. */
async function withProductIds(items: WDItem[]): Promise<WDItem[]> {
  const missing = items.filter((i) => !i.product_id && i.sku).map((i) => i.sku);
  if (missing.length === 0) return items;
  const products = await CustomerProduct.find({ sku: { $in: missing } }).select('_id sku').lean();
  const bySku = new Map(products.map((p) => [String(p.sku), p._id as mongoose.Types.ObjectId]));
  return items.map((i) => (i.product_id ? i : { ...i, product_id: bySku.get(i.sku) }));
}

/** Units the warehouse can still promise: on hand − reserved − approved/packed on other open requests. */
async function findStockShortages(
  warehouseId: mongoose.Types.ObjectId,
  lines: Array<{ sku: string; productId?: mongoose.Types.ObjectId; qty: number }>,
  excludeId: unknown,
): Promise<Array<{ sku: string; available: number }>> {
  const wanted = lines.filter((l) => l.qty > 0);
  const unlinked = wanted.find((l) => !l.productId);
  if (unlinked) throw AppError.badRequest(`SKU ${unlinked.sku} isn't linked to a catalogue product`);
  const ids = wanted.map((l) => l.productId as mongoose.Types.ObjectId);
  const [stock, committed] = await Promise.all([
    WarehouseInventory.find({ warehouseId, productId: { $in: ids } }).select('productId quantity reservedQty').lean(),
    WDTransferRequest.aggregate<{ _id: mongoose.Types.ObjectId; qty: number }>([
      { $match: { warehouse_id: warehouseId, status: { $in: ['accepted', 'packed'] }, stock_deducted: { $ne: true }, _id: { $ne: excludeId } } },
      { $unwind: '$items' },
      { $match: { 'items.product_id': { $in: ids } } },
      {
        $group: {
          _id: '$items.product_id',
          qty: { $sum: { $cond: [{ $eq: ['$status', 'packed'] }, '$items.packed_qty', '$items.approved_qty'] } },
        },
      },
    ]),
  ]);
  const onHand = new Map(stock.map((s) => [String(s.productId), s.quantity - (s.reservedQty ?? 0)]));
  const promised = new Map(committed.map((c) => [String(c._id), c.qty]));
  return wanted.flatMap((l) => {
    const key = String(l.productId);
    const available = Math.max(0, (onHand.get(key) ?? 0) - (promised.get(key) ?? 0));
    return l.qty > available ? [{ sku: l.sku, available }] : [];
  });
}

function auditWD(
  req: Request,
  action: string,
  request: WDRequestDoc,
  details: Record<string, unknown>,
  severity: 'info' | 'warning' = 'info',
) {
  return recordAuditLog({
    module: 'wh-approvals',
    action,
    entityType: 'WDTransferRequest',
    entityId: request.transfer_id,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { darkStore: request.dark_store_id, warehouseId: String(request.warehouse_id), ...details },
  });
}

const sumBy = (items: WDItem[], key: 'requested_qty' | 'approved_qty' | 'packed_qty') =>
  items.reduce((s, i) => s + (i[key] || 0), 0);

export async function acceptWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { items, note } = req.body as AcceptWDTransferInput;
    const request = await loadWDRequest(req, String(req.params.id), 'pending', 'approve');
    const current = wdItems(request);

    const approvedBySku = new Map((items ?? []).map((i) => [i.sku, i.approved_qty]));
    const unknown = [...approvedBySku.keys()].find((sku) => !current.some((i) => i.sku === sku));
    if (unknown) throw AppError.badRequest(`SKU ${unknown} is not part of this request`);

    const nextItems = await withProductIds(
      current.map((i) => ({ ...i, approved_qty: approvedBySku.get(i.sku) ?? i.requested_qty })),
    );
    const over = nextItems.find((i) => i.approved_qty > i.requested_qty);
    if (over) throw AppError.badRequest(`Approved quantity for ${over.sku} can't exceed the ${over.requested_qty} requested`);
    const totalApproved = sumBy(nextItems, 'approved_qty');
    const totalRequested = sumBy(nextItems, 'requested_qty');
    if (totalApproved === 0) throw AppError.badRequest('Approve at least one unit, or reject the request instead');
    const partial = totalApproved < totalRequested;
    if (partial && !note) throw AppError.badRequest('Add a note explaining why quantities were reduced');

    const shortages = await findStockShortages(
      request.warehouse_id,
      nextItems.map((i) => ({ sku: i.sku, productId: i.product_id, qty: i.approved_qty })),
      request._id,
    );
    if (shortages.length > 0) {
      throw AppError.conflict(
        `Not enough warehouse stock: ${shortages.map((s) => `${s.sku} (${s.available} available)`).join(', ')}`,
      );
    }

    const actor = wdActor(req);
    const updated = await WDTransferRequest.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'accepted', items: nextItems, accepted_by: actor } },
      { new: true },
    );
    if (!updated) throw AppError.conflict('This request was already actioned by someone else');

    const summary = partial
      ? `Partially approved: ${totalApproved} of ${totalRequested} units. ${note}`
      : `Approved all ${totalApproved} units.${note ? ` ${note}` : ''}`;
    await WDTransferLog.create({ transfer_id: updated.transfer_id, action: 'accepted', performed_by: actor, note: summary, snapshot: { items: nextItems } });
    emitOpsUpdate('darkstore', { event: 'goods_request_accepted', transferId: updated.transfer_id });
    await auditWD(req, partial ? 'wd_partial_approve' : 'wd_approve', updated, {
      totalRequested,
      totalApproved,
      note,
      changes: nextItems
        .filter((i) => i.approved_qty !== i.requested_qty)
        .map((i) => ({ sku: i.sku, from: i.requested_qty, to: i.approved_qty })),
    });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function rejectWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason } = req.body as { reason: string };
    const request = await loadWDRequest(req, String(req.params.id), 'pending', 'reject');
    const actor = wdActor(req);
    const updated = await WDTransferRequest.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'rejected', rejected_by: actor, reject_reason: reason } },
      { new: true },
    );
    if (!updated) throw AppError.conflict('This request was already actioned by someone else');
    await WDTransferLog.create({ transfer_id: updated.transfer_id, action: 'rejected', performed_by: actor, note: reason });
    emitOpsUpdate('darkstore', { event: 'goods_request_rejected', transferId: updated.transfer_id });
    await auditWD(req, 'wd_reject', updated, { reason, totalRequested: sumBy(wdItems(updated), 'requested_qty') }, 'warning');
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function packWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { items } = req.body as PackWDTransferInput;
    const request = await loadWDRequest(req, String(req.params.id), 'accepted', 'pack');
    const current = wdItems(request);

    const packedBySku = new Map((items ?? []).map((i) => [i.sku, i.packed_qty]));
    const unknown = [...packedBySku.keys()].find((sku) => !current.some((i) => i.sku === sku));
    if (unknown) throw AppError.badRequest(`SKU ${unknown} is not part of this request`);

    const nextItems = current.map((i) => ({ ...i, packed_qty: packedBySku.get(i.sku) ?? i.approved_qty }));
    const over = nextItems.find((i) => i.packed_qty > i.approved_qty);
    if (over) throw AppError.badRequest(`Packed quantity for ${over.sku} can't exceed the ${over.approved_qty} approved`);
    const totalPacked = sumBy(nextItems, 'packed_qty');
    if (totalPacked === 0) throw AppError.badRequest('Pack at least one unit before marking the request packed');

    const actor = wdActor(req);
    const updated = await WDTransferRequest.findOneAndUpdate(
      { _id: request._id, status: 'accepted' },
      { $set: { status: 'packed', items: nextItems } },
      { new: true },
    );
    if (!updated) throw AppError.conflict('This request was already packed');
    await WDTransferLog.create({ transfer_id: updated.transfer_id, action: 'packed', performed_by: actor, note: `${totalPacked} units packed`, snapshot: { items: nextItems } });
    await auditWD(req, 'wd_pack', updated, {
      totalPacked,
      shortPacked: nextItems
        .filter((i) => i.packed_qty !== i.approved_qty)
        .map((i) => ({ sku: i.sku, from: i.approved_qty, to: i.packed_qty })),
    });
    emitOpsUpdate('darkstore', { event: 'goods_request_packed', transferId: updated.transfer_id });
    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

export async function dispatchWDTransferRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { driver_name, driver_phone, vehicle_no, notes } = req.body as DispatchWDTransferInput;
    const request = await loadWDRequest(req, String(req.params.id), 'packed', 'dispatch');
    const items = await withProductIds(wdItems(request));
    const toShip = items.filter((i) => i.packed_qty > 0);
    const unlinked = toShip.find((i) => !i.product_id);
    if (unlinked) throw AppError.badRequest(`SKU ${unlinked.sku} isn't linked to a catalogue product`);

    const actor = wdActor(req);
    let updated: WDRequestDoc | null = null;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        updated = await WDTransferRequest.findOneAndUpdate(
          { _id: request._id, status: 'packed' },
          {
            $set: {
              status: 'dispatched',
              dispatch_date: new Date(),
              driver_name,
              driver_phone,
              vehicle_no,
              items,
              stock_deducted: true,
            },
          },
          { new: true, session },
        );
        if (!updated) throw AppError.conflict('This request was already dispatched');
        for (const item of toShip) {
          const filter = { warehouseId: request.warehouse_id, productId: item.product_id };
          const result = await WarehouseInventory.updateOne(
            { ...filter, quantity: { $gte: item.packed_qty } },
            { $inc: { quantity: -item.packed_qty } },
            { session },
          );
          if (result.modifiedCount !== 1) {
            const row = await WarehouseInventory.findOne(filter).session(session).select('quantity').lean();
            throw AppError.conflict(
              `Only ${row?.quantity ?? 0} units of ${item.sku} are in the warehouse — can't dispatch ${item.packed_qty}`,
            );
          }
        }
      });
    } finally {
      await session.endSession();
    }
    const dispatched = updated as WDRequestDoc | null;
    if (!dispatched) throw AppError.conflict('This request was already dispatched');

    const totalUnits = sumBy(toShip, 'packed_qty');
    await WDTransferLog.create({
      transfer_id: dispatched.transfer_id,
      action: 'dispatched',
      performed_by: actor,
      note: `${totalUnits} units dispatched. Driver: ${driver_name} (${driver_phone}), Vehicle: ${vehicle_no}.${notes ? ` ${notes}` : ''} Warehouse stock decreased.`,
    });
    await auditWD(req, 'wd_dispatch', dispatched, {
      totalUnits,
      driver: driver_name,
      vehicle: vehicle_no,
      stockDeducted: toShip.map((i) => ({ sku: i.sku, qty: i.packed_qty })),
    });
    emitOpsUpdate('darkstore', { event: 'goods_request_dispatched', transferId: dispatched.transfer_id });
    emitOpsUpdate('inventory', { event: 'warehouse_stock_dispatch', transferId: dispatched.transfer_id });
    res.json({ success: true, data: dispatched });
  } catch (err) { next(err); }
}

// ─── Utilities ────────────────────────────────────────────────────────────────

export async function getZones(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const requested = String(req.query.warehouseId || '').trim();
    if (requested && !mongoose.Types.ObjectId.isValid(requested)) throw AppError.badRequest('Invalid warehouseId');
    const allowed = await warehouseCandidates(req);
    const allowedSet = allowed === null ? null : new Set(allowed.map((value) => value.toLowerCase()));

    let warehouses = await WarehouseLocation.find({ type: 'warehouse' })
      .select('name code')
      .sort({ name: 1 })
      .lean();
    if (allowedSet) {
      warehouses = warehouses.filter((warehouse) =>
        allowedSet.has(String(warehouse._id).toLowerCase()) || allowedSet.has(String(warehouse.code || '').toLowerCase()),
      );
    }
    const options = warehouses.map((warehouse) => ({
      id: String(warehouse._id),
      name: warehouse.name,
      code: warehouse.code,
    }));
    if (requested) {
      if (!options.some((warehouse) => warehouse.id === requested)) {
        throw AppError.forbidden('You do not have access to this warehouse.', 'SCOPE_VIOLATION');
      }
      warehouses = warehouses.filter((warehouse) => String(warehouse._id) === requested);
    }

    const warehouseIds = warehouses.map((warehouse) => warehouse._id);
    const codes = warehouses.map((warehouse) => String(warehouse.code || '').toUpperCase()).filter(Boolean);
    const stockRows = warehouseIds.length
      ? await WarehouseInventory.find({ warehouseId: { $in: warehouseIds } })
          .select('warehouseId productId quantity reservedQty isAvailable lowStockThreshold')
          .lean()
      : [];
    const productIds = [...new Set(stockRows.map((row) => String(row.productId)))];
    const products = productIds.length
      ? await CustomerProduct.find({ _id: { $in: productIds } }).select('name sku').lean()
      : [];
    const productById = new Map(products.map((product) => [String(product._id), product]));

    const binQuery: Record<string, unknown> = codes.length ? { warehouseKey: { $in: codes } } : { _id: { $exists: false } };
    if (typeof req.locationKey === 'string' && req.locationKey) Object.assign(binQuery, warehouseKeyMatch(req.locationKey));
    const bins = await StorageLocation.find(binQuery)
      .select('warehouseKey zone aisle rack shelf status sku quantity')
      .lean();

    type StockItem = { sku: string; name: string; qty: number; reserved: number; status: string };
    type RackRow = { id: string; bins: number; used: number; skus: number; note: string; items: StockItem[] };
    const ITEM_CAP = 120;

    const stockByWarehouse = new Map<string, typeof stockRows>();
    for (const row of stockRows) {
      const key = String(row.warehouseId);
      const list = stockByWarehouse.get(key) ?? [];
      list.push(row);
      stockByWarehouse.set(key, list);
    }
    const binsByCode = new Map<string, typeof bins>();
    for (const bin of bins) {
      const key = String(bin.warehouseKey || '').toUpperCase();
      const list = binsByCode.get(key) ?? [];
      list.push(bin);
      binsByCode.set(key, list);
    }

    const toItem = (row: (typeof stockRows)[number]): StockItem => {
      const product = productById.get(String(row.productId));
      const qty = Number(row.quantity) || 0;
      const reserved = Number(row.reservedQty) || 0;
      const threshold = Number(row.lowStockThreshold) || 0;
      const status = qty <= 0 ? 'Out' : qty <= threshold ? 'Low' : reserved > 0 ? 'Reserved' : 'On hand';
      return {
        sku: String(product?.sku || ''),
        name: String(product?.name || 'Product'),
        qty,
        reserved,
        status,
      };
    };
    const rackFrom = (id: string, note: string, items: StockItem[], used: number): RackRow => ({
      id,
      bins: items.length,
      used,
      skus: items.length,
      note,
      items: items.slice(0, ITEM_CAP),
    });

    const zones = warehouses.flatMap((warehouse) => {
      const warehouseId = String(warehouse._id);
      const code = String(warehouse.code || '').toUpperCase();
      const rows = stockByWarehouse.get(warehouseId) ?? [];
      const items = rows.map(toItem).sort((a, b) => a.sku.localeCompare(b.sku));
      const onHand = items.filter((item) => item.qty > 0);
      const low = items.filter((item) => item.status === 'Low');
      const out = items.filter((item) => item.status === 'Out');
      const reserved = items.filter((item) => item.reserved > 0);
      const liveZone = {
        name: `${warehouse.name} · Live stock`,
        warehouseId,
        warehouseName: warehouse.name,
        warehouseCode: warehouse.code,
        description: `${items.length} SKUs on the warehouse book`,
        capacity: items.length,
        used: onHand.length,
        racks: [
          rackFrom('On hand', 'Quantity in stock', onHand, onHand.length),
          rackFrom('Low stock', 'At or under the low-stock line', low, low.length),
          rackFrom('Reserved', 'Units held for transfers', reserved, reserved.length),
          rackFrom('Out of stock', 'No units available', out, 0),
        ].filter((rack) => rack.bins > 0),
      };

      const locationBins = binsByCode.get(code) ?? [];
      const physical = new Map<string, Map<string, { bins: number; used: number; skus: Set<string>; items: StockItem[] }>>();
      for (const bin of locationBins) {
        const zoneName = bin.zone || `Aisle ${bin.aisle}`;
        if (!physical.has(zoneName)) physical.set(zoneName, new Map());
        const rackId = `${bin.aisle}-${String(bin.rack).padStart(2, '0')}`;
        const racks = physical.get(zoneName)!;
        if (!racks.has(rackId)) racks.set(rackId, { bins: 0, used: 0, skus: new Set(), items: [] });
        const rack = racks.get(rackId)!;
        rack.bins += 1;
        if (bin.status === 'occupied') rack.used += 1;
        if (bin.sku) {
          rack.skus.add(bin.sku);
          if (rack.items.length < ITEM_CAP) {
            rack.items.push({
              sku: bin.sku,
              name: bin.sku,
              qty: Number(bin.quantity) || 0,
              reserved: 0,
              status: bin.status === 'occupied' ? 'Occupied' : bin.status === 'restricted' ? 'Restricted' : 'Empty',
            });
          }
        }
      }
      const physicalZones = [...physical.entries()].map(([name, racks]) => {
        const rackRows = [...racks.entries()].map(([id, rack]) => ({
          id,
          bins: rack.bins,
          used: rack.used,
          skus: rack.skus.size,
          note: `${rack.bins} bins`,
          items: rack.items,
        }));
        return {
          name: `${warehouse.code} · ${name}`,
          warehouseId,
          warehouseName: warehouse.name,
          warehouseCode: warehouse.code,
          description: `${rackRows.length} racks`,
          capacity: rackRows.reduce((sum, rack) => sum + rack.bins, 0),
          used: rackRows.reduce((sum, rack) => sum + rack.used, 0),
          racks: rackRows,
        };
      });
      return [...physicalZones, ...(liveZone.racks.length ? [liveZone] : [])];
    });

    const units = stockRows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);
    const reserved = stockRows.reduce((sum, row) => sum + (Number(row.reservedQty) || 0), 0);
    const lowStock = stockRows.filter((row) => {
      const qty = Number(row.quantity) || 0;
      return qty > 0 && qty <= (Number(row.lowStockThreshold) || 0);
    }).length;
    const outOfStock = stockRows.filter((row) => (Number(row.quantity) || 0) <= 0).length;

    res.json({
      success: true,
      data: {
        warehouses: options,
        live: { skus: stockRows.length, units, reserved, lowStock, outOfStock },
        zones,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function uploadSKUs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'SKU upload processed', processed: 0, errors: [] });
  } catch (err) {
    next(err);
  }
}

export async function getLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const logs = await AccessLog.find(warehouseKeyMatch(wk)).sort({ timestamp: -1 }).limit(100).lean();
    res.json({ success: true, data: logs });
  } catch (err) {
    next(err);
  }
}

export async function generateLabels(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'Labels generated', labels: [], generatedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function reassignBins(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'Bin reassignment completed', reassigned: 0 });
  } catch (err) {
    next(err);
  }
}

export async function printBarcodes(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, message: 'Barcodes sent to printer', count: 0 });
  } catch (err) {
    next(err);
  }
}

// ─── Reports ──────────────────────────────────────────────────────────────────

export async function getOperationalSLAs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const total = await WarehouseOrder.countDocuments(warehouseKeyMatch(wk));
    const onTime = await WarehouseOrder.countDocuments(mergeWarehouseFilter({ status: 'delivered' }, wk));
    res.json({ success: true, data: { total, onTime, missed: total - onTime, slaRate: total > 0 ? Math.round((onTime / total) * 100) : 0 } });
  } catch (err) {
    next(err);
  }
}

export async function exportSLAMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await WarehouseOrder.find(warehouseKeyMatch(wk)).select('id status slaDeadline completedAt').lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function getInventoryHealth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const total = await InventoryItem.countDocuments(warehouseKeyMatch(wk));
    const healthy = total > 0 ? await InventoryItem.countDocuments(mergeWarehouseFilter({ $expr: { $gte: ['$currentStock', '$minStock'] } }, wk)) : 0;
    const lowStock = total - healthy;
    const outOfStock = await InventoryItem.countDocuments(mergeWarehouseFilter({ $expr: { $lte: ['$currentStock', 0] } }, wk));
    res.json({ success: true, data: { total, healthy, lowStock, outOfStock, healthRate: total > 0 ? Math.round((healthy / total) * 100) : 0 } });
  } catch (err) {
    next(err);
  }
}

export async function exportInventoryHealth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await InventoryItem.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function getProductivity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const totalStaff = await Staff.countDocuments(warehouseKeyMatch(wk));
    const completed = await Picklist.countDocuments(mergeWarehouseFilter({ status: 'completed' }, wk));
    res.json({ success: true, data: { totalStaff, ordersCompleted: completed, avgOrdersPerStaff: totalStaff > 0 ? Math.round((completed / totalStaff) * 10) / 10 : 0 } });
  } catch (err) {
    next(err);
  }
}

export async function exportProductivity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await Staff.find(warehouseKeyMatch(wk)).select('id name role performance productivity').lean();
    res.json({ success: true, data, exportedAt: new Date().toISOString() });
  } catch (err) {
    next(err);
  }
}

export async function getStorageUtilization(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const total = await StorageLocation.countDocuments(warehouseKeyMatch(wk));
    const occupied = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'occupied' }, wk));
    const empty = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'empty' }, wk));
    const restricted = await StorageLocation.countDocuments(mergeWarehouseFilter({ status: 'restricted' }, wk));
    res.json({ success: true, data: { total, occupied, empty, restricted, utilizationRate: total > 0 ? Math.round((occupied / total) * 100) : 0 } });
  } catch (err) {
    next(err);
  }
}

export async function getOutputTrends(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const days = 7;
    const trends = [];
    for (let i = days - 1; i >= 0; i--) {
      const start = addIstDays(new Date(), -i);
      const end = endOfIstDayExclusive(start);
      const inbound = await GRN.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, wk));
      const outbound = await Picklist.countDocuments(mergeWarehouseFilter({ status: 'completed', updatedAt: { $gte: start, $lt: end } }, wk));
      trends.push({ date: istDayKey(start), inbound, outbound });
    }
    res.json({ success: true, data: trends });
  } catch (err) {
    next(err);
  }
}

export async function getInventoryByCategory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const data = await InventoryItem.aggregate([
      { $match: warehouseKeyMatch(wk) },
      { $group: { _id: '$category', totalStock: { $sum: '$currentStock' }, skuCount: { $sum: 1 } } },
      { $project: { category: '$_id', totalStock: 1, skuCount: 1, _id: 0 } },
      { $sort: { totalStock: -1 } },
    ]);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

// ─── Workforce ────────────────────────────────────────────────────────────────

export async function getWorkforceStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const staff = await Staff.find(warehouseKeyMatch(wk)).lean();
    res.json({ success: true, data: staff });
  } catch (err) {
    next(err);
  }
}

export async function addWorkforceStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `STF-${Date.now()}`;
    const member = await Staff.create({ ...req.body, id, ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: member });
  } catch (err) {
    next(err);
  }
}

export async function getWorkforceStaffDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const member = await Staff.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!member) { res.status(404).json({ success: false, message: 'Staff not found' }); return; }
    const recentShifts = await Shift.find(mergeWarehouseFilter({ staffId: req.params.id }, wk)).sort({ date: -1 }).limit(10).lean();
    res.json({ success: true, data: { ...member as Record<string, unknown>, recentShifts } });
  } catch (err) {
    next(err);
  }
}

export async function getWorkforceSchedule(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const scheduleId = req.params.id;
    if (scheduleId) {
      const slot = await WarehouseShiftSlot.findOne(mergeWarehouseFilter({ id: scheduleId }, wk)).lean();
      if (!slot) { res.status(404).json({ success: false, message: 'Schedule not found' }); return; }
      res.json({ success: true, data: slot });
      return;
    }
    const slots = await WarehouseShiftSlot.find(warehouseKeyMatch(wk)).sort({ date: 1 }).lean();
    res.json({ success: true, data: slots });
  } catch (err) {
    next(err);
  }
}

export async function createWorkforceSchedule(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `SCH-${Date.now()}`;
    const slot = await WarehouseShiftSlot.create({ ...req.body, id, assignedStaff: [], ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: slot });
  } catch (err) {
    next(err);
  }
}

export async function assignWorkforceStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const slot = await WarehouseShiftSlot.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $addToSet: { assignedStaff: req.body.staffId } },
      { new: true },
    ).lean();
    if (!slot) { res.status(404).json({ success: false, message: 'Schedule not found' }); return; }
    res.json({ success: true, data: slot });
  } catch (err) {
    next(err);
  }
}

export async function getWorkforceAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const today = startOfIstDay();
    const records = await WarehouseAttendance.find(mergeWarehouseFilter({ timestamp: { $gte: today } }, wk)).lean();
    res.json({ success: true, data: records });
  } catch (err) {
    next(err);
  }
}

export async function getWorkforcePerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const staff = await Staff.find(warehouseKeyMatch(wk)).select('id name role performance productivity').lean();
    res.json({ success: true, data: staff });
  } catch (err) {
    next(err);
  }
}

export async function getLeaveRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const requests = await LeaveRequest.find(warehouseKeyMatch(wk)).sort({ createdAt: -1 }).lean();
    res.json({ success: true, data: requests });
  } catch (err) {
    next(err);
  }
}

export async function createLeaveRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `LR-${Date.now()}`;
    const lr = await LeaveRequest.create({ ...req.body, id, status: 'pending', ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: lr });
  } catch (err) {
    next(err);
  }
}

export async function updateLeaveStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const lr = await LeaveRequest.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $set: { status: req.body.status } },
      { new: true },
    ).lean();
    if (!lr) { res.status(404).json({ success: false, message: 'Leave request not found' }); return; }
    res.json({ success: true, data: lr });
  } catch (err) {
    next(err);
  }
}

export async function getTrainings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const trainings = await WarehouseTraining.find(warehouseKeyMatch(wk)).sort({ date: -1 }).lean();
    res.json({ success: true, data: trainings });
  } catch (err) {
    next(err);
  }
}

export async function createTraining(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `TRN-${Date.now()}`;
    const trainingId = `TRNID-${Date.now()}`;
    const training = await WarehouseTraining.create({ ...req.body, id, trainingId, enrolled: 0, enrolledStaff: [], ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: training });
  } catch (err) {
    next(err);
  }
}

export async function getTrainingDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const training = await WarehouseTraining.findOne(mergeWarehouseFilter({ id: req.params.id }, wk)).lean();
    if (!training) { res.status(404).json({ success: false, message: 'Training not found' }); return; }
    res.json({ success: true, data: training });
  } catch (err) {
    next(err);
  }
}

export async function enrollStaff(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const training = await WarehouseTraining.findOneAndUpdate(
      mergeWarehouseFilter({ id: req.params.id }, wk),
      { $addToSet: { enrolledStaff: req.body.staffId }, $inc: { enrolled: 1 } },
      { new: true },
    ).lean();
    if (!training) { res.status(404).json({ success: false, message: 'Training not found' }); return; }
    res.json({ success: true, data: training });
  } catch (err) {
    next(err);
  }
}

export async function logWorkforceAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const wk = req.locationKey;
    const id = `ATT-${Date.now()}`;
    const record = await WarehouseAttendance.create({ ...req.body, id, timestamp: new Date(), ...warehouseFieldsForCreate(wk) });
    res.status(201).json({ success: true, data: record });
  } catch (err) {
    next(err);
  }
}

export async function getReportsDaily(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { date: new Date().toISOString().split('T')[0], summary: {}, items: [] } });
  } catch (err) { next(err); }
}

export async function getReportsOperationsView(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { activeOrders: 0, pendingOrders: 0, completedOrders: 0, staff: 0 } });
  } catch (err) { next(err); }
}
