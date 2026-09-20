import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { StagingRack } from './dark-store.model';
import { DarkStore } from './dark-store.model';
import { HHDRack } from '../hhd/hhd.models';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateRackId(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 5).toUpperCase();
  return `SR-${ts}-${rand}`;
}

function generateBarcode(storeCode: string, rackIdentifier: string): string {
  return `RACK-${storeCode.toUpperCase()}-${rackIdentifier.toUpperCase()}`;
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
    const { darkStoreId, status, zone, page: pageQ, limit: limitQ } = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(pageQ, 10) || 1);
    const limit = Math.min(100, parseInt(limitQ, 10) || 50);

    const filter: Record<string, unknown> = {};
    if (darkStoreId) filter.darkStoreId = new mongoose.Types.ObjectId(darkStoreId);
    if (status) filter.status = status;
    if (zone) filter.zone = { $regex: zone, $options: 'i' };

    const [racks, total] = await Promise.all([
      StagingRack.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      StagingRack.countDocuments(filter),
    ]);

    // Enrich occupied slots from live HHDRack data
    const identifiers = (racks as IStagingRackLean[]).map((r) => r.rackIdentifier);
    const hhdRacks = identifiers.length
      ? await HHDRack.find({ rackIdentifier: { $in: identifiers }, isAvailable: false }).lean()
      : [];
    const occupiedByIdentifier: Record<string, number> = {};
    for (const h of hhdRacks as IHHDRackLean[]) {
      occupiedByIdentifier[h.rackIdentifier] = (occupiedByIdentifier[h.rackIdentifier] ?? 0) + 1;
    }

    const data = (racks as IStagingRackLean[]).map((r) => {
      const occ = occupiedByIdentifier[r.rackIdentifier] ?? r.occupiedSlots ?? 0;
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
    const rack = await StagingRack.findById(req.params.id).lean() as IStagingRackLean | null;
    if (!rack) throw new AppError('Staging rack not found', 404, 'NOT_FOUND');
    res.json(ResponseFormatter.success(rack));
  } catch (err) {
    next(err);
  }
}

// ─── Create ───────────────────────────────────────────────────────────────────

export async function createStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { darkStoreId, name, zone, bagSlots, rackIdentifier } = req.body as {
      darkStoreId: string;
      name: string;
      zone: string;
      bagSlots: number;
      rackIdentifier: string;
    };

    if (!darkStoreId || !name?.trim() || !zone?.trim() || !rackIdentifier?.trim()) {
      throw new AppError('darkStoreId, name, zone, and rackIdentifier are required', 400, 'VALIDATION_ERROR');
    }
    if (!mongoose.Types.ObjectId.isValid(darkStoreId)) {
      throw new AppError('Invalid darkStoreId', 400, 'VALIDATION_ERROR');
    }

    const store = await DarkStore.findById(darkStoreId).lean() as IDarkStoreLean | null;
    if (!store) throw new AppError('Dark store not found', 404, 'NOT_FOUND');

    const identifier = rackIdentifier.trim().toUpperCase();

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
      name: name.trim(),
      rackIdentifier: identifier,
      darkStoreId: new mongoose.Types.ObjectId(darkStoreId),
      darkStoreName: store.name,
      darkStoreCode: store.code,
      zone: zone.trim(),
      bagSlots: Math.max(1, Math.min(50, Number(bagSlots) || 10)),
      status: 'active',
      barcode,
      labelPrinted: false,
      occupiedSlots: 0,
    });

    res.status(201).json(ResponseFormatter.success(serializeRack(rack), 'Staging rack created'));
  } catch (err) {
    next(err);
  }
}

// ─── Update ───────────────────────────────────────────────────────────────────

export async function updateStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const allowed: Record<string, unknown> = {};
    const body = req.body as Record<string, unknown>;

    if (body.name !== undefined) allowed.name = String(body.name).trim();
    if (body.zone !== undefined) allowed.zone = String(body.zone).trim();
    if (body.bagSlots !== undefined) allowed.bagSlots = Math.max(1, Math.min(50, Number(body.bagSlots)));
    if (body.status !== undefined && ['active', 'inactive'].includes(String(body.status))) {
      allowed.status = body.status;
    }

    const rack = await StagingRack.findByIdAndUpdate(
      req.params.id,
      { $set: allowed },
      { new: true },
    );
    if (!rack) throw new AppError('Staging rack not found', 404, 'NOT_FOUND');
    res.json(ResponseFormatter.success(serializeRack(rack)));
  } catch (err) {
    next(err);
  }
}

// ─── Mark label printed ───────────────────────────────────────────────────────

export async function markLabelPrinted(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rack = await StagingRack.findByIdAndUpdate(
      req.params.id,
      { $set: { labelPrinted: true } },
      { new: true },
    );
    if (!rack) throw new AppError('Staging rack not found', 404, 'NOT_FOUND');
    res.json(ResponseFormatter.success(serializeRack(rack), 'Label marked as printed'));
  } catch (err) {
    next(err);
  }
}

// ─── Delete ───────────────────────────────────────────────────────────────────

export async function deleteStagingRack(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rack = await StagingRack.findById(req.params.id).lean() as IStagingRackLean | null;
    if (!rack) throw new AppError('Staging rack not found', 404, 'NOT_FOUND');

    const inUse = await HHDRack.findOne({ rackIdentifier: rack.rackIdentifier, isAvailable: false }).lean();
    if (inUse) {
      throw new AppError('Cannot delete a rack that has occupied slots', 409, 'RACK_IN_USE');
    }

    await StagingRack.findByIdAndDelete(req.params.id);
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
      matchStage.darkStoreId = new mongoose.Types.ObjectId(darkStoreId);
    }

    const racks = await StagingRack.find(matchStage).lean() as IStagingRackLean[];

    // Live occupancy from HHDRack
    const identifiers = racks.map((r) => r.rackIdentifier);
    const hhdRacks = identifiers.length
      ? await HHDRack.find({ rackIdentifier: { $in: identifiers } }).lean() as IHHDRackLean[]
      : [];

    const hhdByIdentifier: Record<string, IHHDRackLean[]> = {};
    for (const h of hhdRacks) {
      if (!hhdByIdentifier[h.rackIdentifier]) hhdByIdentifier[h.rackIdentifier] = [];
      hhdByIdentifier[h.rackIdentifier].push(h);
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
      const hhdSlots = hhdByIdentifier[r.rackIdentifier] ?? [];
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

interface IHHDRackLean {
  rackIdentifier: string;
  isAvailable: boolean;
}

interface IDarkStoreLean {
  _id: mongoose.Types.ObjectId;
  name: string;
  code: string;
}
