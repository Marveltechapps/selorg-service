import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { StagingRack } from './dark-store.model';
import { DarkStore } from './dark-store.model';
import { HHDCompletedOrder, HHDOrder, HHDRack, HHDUser, ensurePerStoreRackSlots } from '../hhd/hhd.models';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { releaseCollectedDispatchRacks } from '../orders/fulfillment.service';
import { assertDarkStoreAccess, darkStoreCandidates } from '../admin/staff-scope';
import { recordAuditLog } from '../../services/audit.service';
import type { CreateStagingRackInput, UpdateStagingRackInput } from './staging-racks.validation';

/** Mongo filter limiting racks to the caller's dark stores, or null for a global caller. */
async function rackScopeFilter(req: Request): Promise<Record<string, unknown> | null> {
  const candidates = await darkStoreCandidates(req);
  if (candidates === null) return null;
  const ids = candidates.filter((c) => /^[a-f0-9]{24}$/i.test(c)).map((c) => new mongoose.Types.ObjectId(c));
  return { $or: [{ darkStoreId: { $in: ids } }, { darkStoreCode: { $in: candidates } }] };
}

async function loadScopedRack(req: Request): Promise<IStagingRackLean> {
  const rack = await StagingRack.findById(req.params.id).lean() as IStagingRackLean | null;
  if (!rack) throw AppError.notFound('Staging rack');
  await assertDarkStoreAccess(req, String(rack.darkStoreId), rack.darkStoreCode);
  return rack;
}

function auditRack(req: Request, action: string, rack: IStagingRackLean, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'racks',
    action,
    entityType: 'StagingRack',
    entityId: String(rack._id),
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { rack: `${rack.darkStoreCode}-${rack.rackIdentifier}`, name: rack.name, ...details },
  });
}

const DISPATCH_RACK_COUNT = 100;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateRackId(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 5).toUpperCase();
  return `SR-${ts}-${rand}`;
}

/** R001–R100 are recreated by ensureDispatchRackPool, so deleting one would not stick. */
function isDispatchPoolRack(rackIdentifier: string): boolean {
  if (!/^\d{3}$/.test(rackIdentifier)) return false;
  const n = Number(rackIdentifier);
  return n >= 1 && n <= DISPATCH_RACK_COUNT;
}

function generateBarcode(storeCode: string, rackIdentifier: string): string {
  return `RACK-${storeCode.toUpperCase()}-${rackIdentifier.toUpperCase()}`;
}

/** Create R001–R100 at each active dark store when those dispatch racks are missing. */
async function ensureDispatchRackPool(): Promise<void> {
  const stores = await DarkStore.find({ isActive: { $ne: false } })
    .select('_id name code')
    .lean();
  for (const store of stores) {
    const code = String(store.code || '').trim().toUpperCase();
    if (!code) continue;
    const identifiers = Array.from({ length: DISPATCH_RACK_COUNT }, (_, index) =>
      String(index + 1).padStart(3, '0'),
    );
    const existing = await StagingRack.find({
      darkStoreId: store._id,
      rackIdentifier: { $in: identifiers },
    })
      .select('rackIdentifier')
      .lean();
    const have = new Set(existing.map((rack) => String(rack.rackIdentifier).toUpperCase()));
    const missing = identifiers
      .filter((id) => !have.has(id))
      .map((id) => ({
        rackId: `SR-${code}-${id}`,
        name: `Rack ${id}`,
        rackIdentifier: id,
        darkStoreId: store._id,
        darkStoreName: store.name,
        darkStoreCode: code,
        zone: 'Zone A',
        bagSlots: 10,
        status: 'active' as const,
        barcode: generateBarcode(code, id),
        labelPrinted: false,
        occupiedSlots: 0,
      }));
    if (missing.length) {
      try {
        await StagingRack.insertMany(missing, { ordered: false });
      } catch (err) {
        const bulk = err as { code?: number; writeErrors?: { code?: number }[] };
        const onlyDuplicates =
          bulk.code === 11000 ||
          (Array.isArray(bulk.writeErrors) &&
            bulk.writeErrors.length > 0 &&
            bulk.writeErrors.every((write) => write.code === 11000));
        if (!onlyDuplicates) throw err;
      }
    }
  }
}

/** Keep every dark store's printed barcode as RACK-{store code}-{rack id}. */
async function ensureStagingBarcodes(): Promise<void> {
  const racks = await StagingRack.find()
    .select('_id darkStoreCode rackIdentifier barcode')
    .lean();
  await Promise.all(
    racks.map((rack) => {
      const expected = generateBarcode(
        String(rack.darkStoreCode || 'STORE'),
        String(rack.rackIdentifier || 'RACK'),
      );
      if (String(rack.barcode || '').toUpperCase() === expected) return null;
      return StagingRack.updateOne({ _id: rack._id }, { $set: { barcode: expected } });
    }),
  );
}

function serializeRack(r: InstanceType<typeof StagingRack>) {
  const slots = Number(r.bagSlots ?? 0);
  const occ = Number(r.occupiedSlots ?? 0);
  return {
    _id: String(r._id),
    rackId: r.rackId,
    name: r.name,
    rackIdentifier: r.rackIdentifier,
    darkStoreId: String(r.darkStoreId),
    darkStoreName: r.darkStoreName,
    darkStoreCode: r.darkStoreCode,
    zone: r.zone,
    bagSlots: slots,
    occupiedSlots: occ,
    availableSlots: Math.max(0, slots - occ),
    status: r.status,
    barcode: r.barcode,
    labelPrinted: r.labelPrinted,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// ─── List ─────────────────────────────────────────────────────────────────────

export async function listStagingRacks(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await ensureDispatchRackPool();
    await ensurePerStoreRackSlots();
    await releaseCollectedDispatchRacks();
    await ensureStagingBarcodes();
    const { darkStoreId, status, zone, page: pageQ, limit: limitQ } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(pageQ, 10) || 1);
    const limit = Math.min(2000, parseInt(limitQ, 10) || 50);

    const filter: Record<string, unknown> = {};
    if (darkStoreId) {
      if (!mongoose.Types.ObjectId.isValid(darkStoreId)) throw AppError.badRequest('Invalid darkStoreId');
      await assertDarkStoreAccess(req, darkStoreId);
      filter.darkStoreId = new mongoose.Types.ObjectId(darkStoreId);
    }
    if (status) filter.status = status;
    if (zone) filter.zone = { $regex: zone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const scope = await rackScopeFilter(req);
    if (scope) Object.assign(filter, scope);

    const [racks, total] = await Promise.all([
      StagingRack.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StagingRack.countDocuments(filter),
    ]);

    // Occupied slots come from the live rack scan (HHDRack.isAvailable = false).
    const identifiers = [
      ...new Set((racks as IStagingRackLean[]).map((r) => String(r.rackIdentifier || '').toUpperCase()).filter(Boolean)),
    ];
    const storeCodes = [
      ...new Set((racks as IStagingRackLean[]).map((r) => String(r.darkStoreCode || '').toUpperCase()).filter(Boolean)),
    ];
    const hhdRacks = identifiers.length && storeCodes.length
      ? await HHDRack.find({
          isAvailable: false,
          storeCode: { $in: storeCodes },
          rackIdentifier: { $in: identifiers },
        })
          .select('storeCode rackIdentifier rackCode slotNumber currentOrderId')
          .lean()
      : [];
    const occupiedRows = hhdRacks as IHHDRackLean[];
    const orderIds = [...new Set(occupiedRows.map((h) => String(h.currentOrderId || '').trim()).filter(Boolean))];
    const [liveOrders, completedOrders] = await Promise.all([
      orderIds.length
        ? HHDOrder.find({ orderId: { $in: orderIds } }).select('orderId userId').lean()
        : [],
      orderIds.length
        ? HHDCompletedOrder.find({ orderId: { $in: orderIds } }).select('orderId userId').lean()
        : [],
    ]);
    const orderById = new Map<string, { userId?: unknown }>();
    for (const order of [...completedOrders, ...liveOrders]) {
      orderById.set(String(order.orderId), order);
    }
    const pickerIds = [
      ...new Set(
        [...orderById.values()]
          .map((order) => (order.userId ? String(order.userId) : ''))
          .filter((id) => mongoose.Types.ObjectId.isValid(id)),
      ),
    ];
    const pickers = pickerIds.length
      ? await HHDUser.find({ _id: { $in: pickerIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name')
          .lean()
      : [];
    const pickerName = new Map(pickers.map((user) => [String(user._id), user.name || '—']));

    const occupiedByStoreRack: Record<string, number> = {};
    const placementsByStoreRack: Record<string, RackPlacement[]> = {};
    for (const slot of occupiedRows) {
      const key = `${String(slot.storeCode || '').toUpperCase()}|${String(slot.rackIdentifier || '').toUpperCase()}`;
      occupiedByStoreRack[key] = (occupiedByStoreRack[key] ?? 0) + 1;
      const order = orderById.get(String(slot.currentOrderId || ''));
      const pickerId = order?.userId ? String(order.userId) : '';
      const list = placementsByStoreRack[key] ?? [];
      list.push({
        rackCode: String(slot.rackCode || ''),
        slotNumber: Number(slot.slotNumber) || 1,
        orderId: String(slot.currentOrderId || ''),
        pickerId,
        picker: pickerId ? pickerName.get(pickerId) || '—' : '—',
      });
      placementsByStoreRack[key] = list;
    }

    const data = (racks as IStagingRackLean[]).map((r) => {
      const key = `${String(r.darkStoreCode || '').toUpperCase()}|${String(r.rackIdentifier || '').toUpperCase()}`;
      const occ = occupiedByStoreRack[key] ?? 0;
      const slots = r.bagSlots ?? 0;
      return {
        _id: String(r._id),
        rackId: r.rackId,
        name: r.name,
        rackIdentifier: r.rackIdentifier,
        darkStoreId: String(r.darkStoreId),
        darkStoreName: r.darkStoreName,
        darkStoreCode: r.darkStoreCode,
        zone: r.zone,
        bagSlots: slots,
        occupiedSlots: occ,
        availableSlots: Math.max(0, slots - occ),
        status: r.status,
        barcode: r.barcode,
        labelPrinted: r.labelPrinted,
        placements: placementsByStoreRack[key] ?? [],
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });

    res.json(ResponseFormatter.success({ data, pagination: { page, limit, total } }));
  } catch (err) {
    next(err);
  }
}

// ─── Get single ───────────────────────────────────────────────────────────────

export async function getStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rack = await loadScopedRack(req);
    res.json(ResponseFormatter.success(rack));
  } catch (err) {
    next(err);
  }
}

// ─── Create ───────────────────────────────────────────────────────────────────

export async function createStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { darkStoreId, name, zone, bagSlots, rackIdentifier } = req.body as CreateStagingRackInput;

    const store = await DarkStore.findById(darkStoreId).lean() as IDarkStoreLean | null;
    if (!store) throw AppError.notFound('Dark store');
    await assertDarkStoreAccess(req, darkStoreId, store.code);

    const identifier = rackIdentifier;

    const existing = await StagingRack.findOne({
      rackIdentifier: identifier,
      darkStoreId: new mongoose.Types.ObjectId(darkStoreId),
    }).lean();
    if (existing) {
      throw new AppError(`Rack identifier "${identifier}" already exists in this dark store`, 409, 'CONFLICT');
    }

    const rackId = generateRackId();
    const barcode = generateBarcode(store.code, identifier);

    const rack = await StagingRack.create({
      rackId,
      name,
      rackIdentifier: identifier,
      darkStoreId: new mongoose.Types.ObjectId(darkStoreId),
      darkStoreName: store.name,
      darkStoreCode: store.code,
      zone,
      bagSlots,
      status: 'active',
      barcode,
      labelPrinted: false,
      occupiedSlots: 0,
    });

    await auditRack(req, 'rack_create', rack.toObject() as unknown as IStagingRackLean, { zone, bagSlots });
    res.status(201).json(ResponseFormatter.success(serializeRack(rack), 'Staging rack created'));
  } catch (err) {
    next(err);
  }
}

// ─── Update ───────────────────────────────────────────────────────────────────

export async function updateStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = req.body as UpdateStagingRackInput;
    const existing = await loadScopedRack(req);

    if (input.bagSlots !== undefined && input.bagSlots < existing.bagSlots) {
      const blocking = await HHDRack.find({
        storeCode: String(existing.darkStoreCode || '').toUpperCase(),
        rackIdentifier: String(existing.rackIdentifier || '').toUpperCase(),
        isAvailable: false,
        slotNumber: { $gt: input.bagSlots },
      })
        .select('slotNumber')
        .lean();
      if (blocking.length) {
        const slots = blocking.map((s) => Number(s.slotNumber)).sort((a, b) => a - b);
        throw AppError.conflict(
          `Slot${slots.length === 1 ? '' : 's'} ${slots.join(', ')} still hold${slots.length === 1 ? 's' : ''} a bag. ` +
            `Clear ${slots.length === 1 ? 'it' : 'them'} before reducing this rack to ${input.bagSlots} slot${input.bagSlots === 1 ? '' : 's'}.`,
        );
      }
    }

    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(input) as (keyof UpdateStagingRackInput)[]) {
      if (input[key] !== existing[key]) changes[key] = { from: existing[key], to: input[key] };
    }

    const rack = await StagingRack.findByIdAndUpdate(
      existing._id,
      { $set: input },
      { new: true, runValidators: true },
    );
    if (!rack) throw AppError.notFound('Staging rack');
    if (Object.keys(changes).length) {
      const action = Object.keys(changes).length === 1 && changes.status ? 'rack_status' : 'rack_update';
      await auditRack(req, action, existing, { changes });
    }
    res.json(ResponseFormatter.success(serializeRack(rack)));
  } catch (err) {
    next(err);
  }
}

// ─── Mark label printed ───────────────────────────────────────────────────────

export async function markLabelPrinted(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await loadScopedRack(req);
    const rack = await StagingRack.findByIdAndUpdate(
      req.params.id,
      { $set: { labelPrinted: true } },
      { new: true },
    );
    if (!rack) throw AppError.notFound('Staging rack');
    res.json(ResponseFormatter.success(serializeRack(rack), 'Label marked as printed'));
  } catch (err) {
    next(err);
  }
}

// ─── Delete ───────────────────────────────────────────────────────────────────

export async function deleteStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rack = await loadScopedRack(req);
    if (isDispatchPoolRack(rack.rackIdentifier)) {
      throw AppError.conflict(
        `Rack ${rack.rackIdentifier} is one of the store's standard dispatch racks (001–${String(DISPATCH_RACK_COUNT).padStart(3, '0')}) and can't be deleted. Set it inactive instead.`,
      );
    }
    const slotFilter = {
      storeCode: String(rack.darkStoreCode || '').toUpperCase(),
      rackIdentifier: String(rack.rackIdentifier || '').toUpperCase(),
    };

    const occupied = await HHDRack.countDocuments({ ...slotFilter, isAvailable: false });
    if (occupied) {
      throw new AppError(
        `This rack still holds ${occupied} bag${occupied === 1 ? '' : 's'}. Clear ${occupied === 1 ? 'it' : 'them'} before deleting.`,
        409,
        'RACK_IN_USE',
      );
    }

    await StagingRack.deleteOne({ _id: rack._id });
    const slots = await HHDRack.deleteMany({ ...slotFilter, isAvailable: true });
    await auditRack(req, 'rack_delete', rack, { zone: rack.zone, bagSlots: rack.bagSlots, slotRowsRemoved: slots.deletedCount }, 'warning');
    res.json(ResponseFormatter.success(null, 'Staging rack deleted'));
  } catch (err) {
    next(err);
  }
}

// ─── Report ───────────────────────────────────────────────────────────────────

export async function getStagingRacksReport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { darkStoreId } = req.query as { darkStoreId?: string };

    const matchStage: Record<string, unknown> = {};
    if (darkStoreId && mongoose.Types.ObjectId.isValid(darkStoreId)) {
      await assertDarkStoreAccess(req, darkStoreId);
      matchStage.darkStoreId = new mongoose.Types.ObjectId(darkStoreId);
    }
    const scope = await rackScopeFilter(req);
    if (scope) Object.assign(matchStage, scope);

    const racks = await StagingRack.find(matchStage).lean() as IStagingRackLean[];

    // Live occupancy from HHDRack
    const identifiers = racks.map((r) => String(r.rackIdentifier || '').toUpperCase()).filter(Boolean);
    const storeCodes = [...new Set(racks.map((r) => String(r.darkStoreCode || '').toUpperCase()).filter(Boolean))];
    const hhdRacks = identifiers.length
      ? await HHDRack.find({
          rackIdentifier: { $in: identifiers },
          ...(storeCodes.length ? { storeCode: { $in: storeCodes } } : {}),
        }).lean() as IHHDRackLean[]
      : [];

    const hhdByStoreRack: Record<string, IHHDRackLean[]> = {};
    for (const h of hhdRacks) {
      const key = `${String(h.storeCode || '').toUpperCase()}|${String(h.rackIdentifier || '').toUpperCase()}`;
      if (!hhdByStoreRack[key]) hhdByStoreRack[key] = [];
      hhdByStoreRack[key].push(h);
    }

    const totalRacks = racks.length;
    const activeRacks = racks.filter((r) => r.status === 'active').length;
    const inactiveRacks = racks.filter((r) => r.status === 'inactive').length;
    const labelsPrinted = racks.filter((r) => r.labelPrinted).length;

    let totalSlots = 0;
    let totalOccupied = 0;
    const byStore: Record<string, { storeName: string; storeCode: string; racks: number; slots: number; occupied: number; available: number }> = {};
    const byZone: Record<string, { zone: string; racks: number; slots: number; occupied: number }> = {};
    const rackRows: Array<{
      rackId: string; name: string; darkStoreName: string; zone: string;
      bagSlots: number; occupiedSlots: number; availableSlots: number;
      utilPct: number; status: string; labelPrinted: boolean; barcode: string;
    }> = [];

    for (const r of racks) {
      const key = `${String(r.darkStoreCode || '').toUpperCase()}|${String(r.rackIdentifier || '').toUpperCase()}`;
      const hhdSlots = hhdByStoreRack[key] ?? [];
      const occ = hhdSlots.filter((h) => !h.isAvailable).length;
      const slots = r.bagSlots;
      const avail = Math.max(0, slots - occ);
      const utilPct = slots > 0 ? Math.round((occ / slots) * 100) : 0;

      totalSlots += slots;
      totalOccupied += occ;

      const storeKey = String(r.darkStoreId);
      if (!byStore[storeKey]) {
        byStore[storeKey] = { storeName: r.darkStoreName, storeCode: r.darkStoreCode, racks: 0, slots: 0, occupied: 0, available: 0 };
      }
      byStore[storeKey].racks += 1;
      byStore[storeKey].slots += slots;
      byStore[storeKey].occupied += occ;
      byStore[storeKey].available += avail;

      const zoneKey = `${storeKey}::${r.zone}`;
      if (!byZone[zoneKey]) byZone[zoneKey] = { zone: r.zone, racks: 0, slots: 0, occupied: 0 };
      byZone[zoneKey].racks += 1;
      byZone[zoneKey].slots += slots;
      byZone[zoneKey].occupied += occ;

      rackRows.push({
        rackId: r.rackId,
        name: r.name,
        darkStoreName: r.darkStoreName,
        zone: r.zone,
        bagSlots: slots,
        occupiedSlots: occ,
        availableSlots: avail,
        utilPct,
        status: r.status,
        labelPrinted: r.labelPrinted,
        barcode: r.barcode,
      });
    }

    const overallUtil = totalSlots > 0 ? Math.round((totalOccupied / totalSlots) * 100) : 0;

    res.json(ResponseFormatter.success({
      summary: {
        totalRacks,
        activeRacks,
        inactiveRacks,
        labelsPrinted,
        totalSlots,
        totalOccupied,
        totalAvailable: Math.max(0, totalSlots - totalOccupied),
        overallUtilPct: overallUtil,
      },
      byStore: Object.values(byStore),
      byZone: Object.values(byZone),
      racks: rackRows,
    }));
  } catch (err) {
    next(err);
  }
}

// ─── Local lean-type stubs (avoid importing full mongoose doc types) ──────────

interface IStagingRackLean {
  _id: mongoose.Types.ObjectId;
  rackId: string;
  name: string;
  rackIdentifier: string;
  darkStoreId: mongoose.Types.ObjectId;
  darkStoreName: string;
  darkStoreCode: string;
  zone: string;
  bagSlots: number;
  occupiedSlots: number;
  status: string;
  barcode: string;
  labelPrinted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface RackPlacement {
  rackCode: string;
  slotNumber: number;
  orderId: string;
  pickerId: string;
  picker: string;
}

interface IHHDRackLean {
  storeCode?: string;
  rackIdentifier: string;
  rackCode?: string;
  slotNumber?: number;
  currentOrderId?: string;
  isAvailable: boolean;
}

interface IDarkStoreLean {
  _id: mongoose.Types.ObjectId;
  name: string;
  code: string;
}
