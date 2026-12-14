import { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { DarkStore, DarkStoreStaff, StagingRack } from './dark-store.model';
import { HHDRack, HHDUser } from '../hhd/hhd.models';
import { PickerUser } from '../picker/picker.models';
import { deactivateDarkStoreWorkLocation, syncDarkStoreWorkLocation } from '../picker/work-location-sync';
import { DashboardLoginUser } from '../admin/admin-login.model';
import { normalizeRoleKey } from '../../config/permissions';
import { toScopeKey } from '../locations/location-registry.service';
import { Order } from '../orders/order.model';
import { StoreInventory } from '../products/store-inventory.model';
import { assertDarkStoreAccess, darkStoreCandidates } from '../admin/staff-scope';
import { ContainerStall } from '../stall-managers/stall.model';
import { StallArea } from '../stall-network/stall-network.models';
import {
  DARKSTORE_SPACING_KM,
  STALLS_PER_DARKSTORE,
  assertDarkStoreDeletable,
  assertDarkStoreSpacing,
  matchServingDarkStore,
  provisionStallArea,
  readStorePoint,
  syncStallAreaStore,
} from './darkstore-network';

type StaffLite = {
  _id?: unknown;
  darkStoreId: unknown;
  name: string;
  email?: string;
  phone?: string;
  role: string;
  shift?: string;
  isActive: boolean;
};

export interface StoreTeamMember {
  id: string;
  name: string;
  role: 'manager' | 'picker' | 'rider';
  source: 'login' | 'store_staff' | 'picker_app' | 'handheld';
  contact: string;
  shift: string | null;
  active: boolean;
  online: boolean;
  onBreak: boolean;
}

function contactKey(value?: string | null): string {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('@')) return raw;
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

const MANAGER_ROLES = new Set(['darkstore', 'dark_store', 'store_manager', 'dark_store_manager', 'darkstore_manager']);

/**
 * People working at each dark store, merged from every place they are recorded: manager
 * logins (assigned by store id or code), Store Users, picker-app accounts and handheld users.
 */
export async function buildStoreTeams(
  stores: Array<{ _id: unknown; code?: string }>,
  staffRows: StaffLite[],
): Promise<Map<string, StoreTeamMember[]>> {
  const teams = new Map<string, StoreTeamMember[]>();
  if (!stores.length) return teams;

  const keyToId = new Map<string, string>();
  for (const store of stores) {
    const id = String(store._id);
    keyToId.set(toScopeKey(id), id);
    if (store.code) keyToId.set(toScopeKey(store.code), id);
  }
  const storeFor = (...refs: unknown[]): string | undefined => {
    for (const ref of refs) {
      const id = keyToId.get(toScopeKey(String(ref ?? '')));
      if (id) return id;
    }
    return undefined;
  };
  const rawKeys = stores.flatMap((s) => [String(s._id), s.code ?? '']).filter(Boolean);
  const keyPattern = rawKeys.map((k) => new RegExp(`^${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));
  const objectIds = stores.map((s) => s._id);

  type LoginRow = { _id: unknown; name?: string; email: string; role?: string; hubKey?: string; primaryStoreId?: string; assignedStores?: string[] };
  type PickerRow = {
    _id: unknown;
    name?: string;
    phone?: string;
    workforceRole?: string;
    status?: string;
    isOnline?: boolean;
    onBreak?: boolean;
    storeId?: unknown;
    currentLocationId?: string;
    hhdUserId?: unknown;
  };
  type HandheldRow = { _id: unknown; name?: string; mobile?: string; email?: string; darkstore?: string; isActive?: boolean; sessionToken?: string | null };

  const [logins, pickerUsers, handhelds] = await Promise.all([
    DashboardLoginUser.find({
      $or: [{ primaryStoreId: { $in: keyPattern } }, { hubKey: { $in: keyPattern } }, { assignedStores: { $in: keyPattern } }],
    })
      .select('name email role hubKey primaryStoreId assignedStores')
      .lean<LoginRow[]>(),
    PickerUser.find({
      workforceRole: { $in: ['picker', 'rider'] },
      status: { $nin: ['REJECTED', 'BLOCKED', 'DELETION_PENDING'] },
      $or: [{ storeId: { $in: objectIds } }, { currentLocationId: { $in: keyPattern } }],
    })
      .select('name phone workforceRole status isOnline onBreak storeId currentLocationId hhdUserId')
      .lean<PickerRow[]>(),
    HHDUser.find({ darkstore: { $in: keyPattern }, role: 'picker' })
      .select('name mobile email darkstore isActive sessionToken')
      .lean<HandheldRow[]>(),
  ]);

  const push = (storeId: string | undefined, member: StoreTeamMember) => {
    if (!storeId) return;
    const list = teams.get(storeId) ?? [];
    list.push(member);
    teams.set(storeId, list);
  };

  const presenceByContact = new Map<string, { online: boolean; onBreak: boolean }>();
  const rememberPresence = (contact: string | undefined, presence: { online: boolean; onBreak: boolean }) => {
    const key = contactKey(contact);
    if (!key) return;
    const prev = presenceByContact.get(key);
    if (!prev || presence.online || (presence.onBreak && !prev.online)) presenceByContact.set(key, presence);
  };
  for (const user of pickerUsers) {
    const presence = {
      online: Boolean(user.isOnline) && !user.onBreak,
      onBreak: Boolean(user.isOnline) && Boolean(user.onBreak),
    };
    rememberPresence(user.phone, presence);
  }
  for (const user of handhelds) {
    if (user.sessionToken) rememberPresence(user.mobile, { online: true, onBreak: false });
    if (user.sessionToken) rememberPresence(user.email, { online: true, onBreak: false });
  }

  for (const login of logins) {
    if (!MANAGER_ROLES.has(normalizeRoleKey(login.role))) continue;
    const refs = [login.primaryStoreId, login.hubKey, ...(login.assignedStores ?? [])];
    const storeIds = new Set(refs.map((ref) => storeFor(ref)).filter((v): v is string => Boolean(v)));
    for (const storeId of storeIds) {
      push(storeId, {
        id: String(login._id),
        name: login.name || login.email,
        role: 'manager',
        source: 'login',
        contact: login.email,
        shift: null,
        active: true,
        online: false,
        onBreak: false,
      });
    }
  }

  for (const member of staffRows) {
    const role = member.role === 'manager' ? 'manager' : member.role === 'delivery_boy' ? 'rider' : 'picker';
    const phoneHit = member.isActive ? presenceByContact.get(contactKey(member.phone)) : undefined;
    const matched = member.isActive
      ? phoneHit || presenceByContact.get(contactKey(member.email))
      : undefined;
    push(storeFor(member.darkStoreId), {
      id: String(member._id ?? `${member.darkStoreId}-${member.name}`),
      name: member.name,
      role,
      source: 'store_staff',
      contact: phoneHit ? (member.phone || member.email || '') : (member.email || member.phone || ''),
      shift: member.shift ?? null,
      active: member.isActive,
      online: Boolean(matched?.online),
      onBreak: Boolean(matched?.onBreak),
    });
  }

  const linkedHandhelds = new Set<string>();
  for (const user of pickerUsers) {
    if (user.hhdUserId) linkedHandhelds.add(String(user.hhdUserId));
    push(storeFor(user.storeId, user.currentLocationId), {
      id: String(user._id),
      name: user.name || user.phone || 'Unnamed',
      role: user.workforceRole === 'rider' ? 'rider' : 'picker',
      source: 'picker_app',
      contact: user.phone || '',
      shift: null,
      active: user.status === 'ACTIVE',
      online: Boolean(user.isOnline) && !user.onBreak,
      onBreak: Boolean(user.isOnline) && Boolean(user.onBreak),
    });
  }

  for (const user of handhelds) {
    if (linkedHandhelds.has(String(user._id))) continue;
    push(storeFor(user.darkstore), {
      id: String(user._id),
      name: user.name || user.mobile || user.email || 'Handheld user',
      role: 'picker',
      source: 'handheld',
      contact: user.mobile || user.email || '',
      shift: null,
      active: user.isActive !== false,
      online: Boolean(user.sessionToken),
      onBreak: false,
    });
  }

  const roleOrder = { manager: 0, picker: 1, rider: 2 } as const;
  for (const list of teams.values()) {
    list.sort((a, b) => roleOrder[a.role] - roleOrder[b.role] || Number(b.online) - Number(a.online) || Number(b.onBreak) - Number(a.onBreak) || a.name.localeCompare(b.name));
  }
  return teams;
}

/**
 * POST /store/assign
 * The customer is served by the dark store whose 5 km radius covers this pin.
 */
export async function assignStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { latitude, longitude } = req.body as { latitude?: number; longitude?: number };
    if (latitude == null || longitude == null || Number.isNaN(Number(latitude)) || Number.isNaN(Number(longitude))) {
      return next(new AppError('latitude and longitude are required', 400, 'BAD_REQUEST'));
    }

    const store = await matchServingDarkStore(Number(latitude), Number(longitude));
    if (!store) {
      res.status(200).json({
        success: true,
        serviceable: false,
        message: `This location is outside every dark store's ${DARKSTORE_SPACING_KM} km area`,
      });
      return;
    }

    res.status(200).json({
      success: true,
      serviceable: true,
      store: {
        id: store.id,
        name: store.name,
        code: store.code,
        distanceKm: store.distanceKm,
        avgPickPackTime: store.avgPickPackTime,
        operatingHours: store.operatingHours,
        areaId: store.areaId,
        areaCode: store.areaCode,
        areaName: store.areaName,
      },
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /store/:storeId/inventory
 * List available inventory for a specific store.
 */
export async function getStoreInventory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { storeId } = req.params;
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
    const inventory = await StoreInventory.find({ storeId, isAvailable: true, quantity: { $gt: 0 } })
      .skip((page - 1) * limit)
      .limit(limit)
      .select('productId quantity')
      .lean();
    res.status(200).json({ success: true, data: { inventory } });
  } catch (error) {
    next(error);
  }
}

/**
 * Admin merch: list stores
 */
export async function listStoresAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Location scope: a store-scoped caller lists only its own dark stores.
    const allowed = await darkStoreCandidates(req);
    const filter = allowed === null
      ? {}
      : { $or: [{ code: { $in: allowed } }, { _id: { $in: allowed.filter((v) => /^[a-f0-9]{24}$/i.test(v)) } }] };
    const data = await DarkStore.find(filter).sort({ createdAt: -1 }).lean();
    const ids = data.map((store) => store._id);
    const codes = data.map((store) => store.code).filter(Boolean);
    type StockRow = { _id: unknown; skus: number; outOfStock: number; lowStock: number };
    type RackRow = { _id: unknown; slots: number };
    type OccupiedRow = { _id: string; occupied: number };
    type LiveOrder = { storeId?: unknown; offerHubKey?: string | null; status?: string; preparationStage?: string | null };
    const [stockRows, rackRows, occupiedRows, liveOrders, staffRows]: [
      StockRow[],
      RackRow[],
      OccupiedRow[],
      LiveOrder[],
      StaffLite[],
    ] = ids.length
      ? await Promise.all([
          StoreInventory.aggregate<StockRow>([
            { $match: { storeId: { $in: ids } } },
            {
              $group: {
                _id: '$storeId',
                skus: { $sum: 1 },
                outOfStock: { $sum: { $cond: [{ $lte: ['$quantity', 0] }, 1, 0] } },
                lowStock: {
                  $sum: {
                    $cond: [{ $and: [{ $gt: ['$quantity', 0] }, { $lte: ['$quantity', { $ifNull: ['$lowStockThreshold', 5] }] }] }, 1, 0],
                  },
                },
              },
            },
          ]),
          StagingRack.aggregate<RackRow>([
            { $match: { darkStoreId: { $in: ids }, status: 'active' } },
            { $group: { _id: '$darkStoreId', slots: { $sum: '$bagSlots' } } },
          ]),
          HHDRack.aggregate<OccupiedRow>([
            { $match: { storeCode: { $in: codes }, isAvailable: false } },
            { $group: { _id: '$storeCode', occupied: { $sum: 1 } } },
          ]),
          Order.find({
            status: { $nin: ['delivered', 'cancelled'] },
            $or: [{ storeId: { $in: ids } }, ...(codes.length ? [{ offerHubKey: { $in: codes } }] : [])],
          })
            .select('storeId offerHubKey status preparationStage')
            .lean(),
          DarkStoreStaff.find({ darkStoreId: { $in: ids } }).select('darkStoreId name email phone role shift isActive').lean(),
        ])
      : ([[], [], [], [], []] as [StockRow[], RackRow[], OccupiedRow[], LiveOrder[], StaffLite[]]);
    const idSet = new Set(ids.map((id) => String(id)));
    const codeToId = new Map(data.filter((store) => store.code).map((store) => [store.code, String(store._id)]));
    type OrderBucket = { activeOrders: number; picking: number; packing: number; delivering: number };
    const ordersByStore = new Map<string, OrderBucket>();
    const orderBucket = (id: string): OrderBucket => {
      let bucket = ordersByStore.get(id);
      if (!bucket) {
        bucket = { activeOrders: 0, picking: 0, packing: 0, delivering: 0 };
        ordersByStore.set(id, bucket);
      }
      return bucket;
    };
    for (const order of liveOrders as LiveOrder[]) {
      const storeId = order.storeId ? String(order.storeId) : '';
      const id = idSet.has(storeId) ? storeId : codeToId.get(String(order.offerHubKey || '')) || '';
      if (!id) continue;
      const bucket = orderBucket(id);
      bucket.activeOrders += 1;
      const status = order.status || '';
      const stage = order.preparationStage || '';
      if (status === 'on-the-way' || status === 'arrived') bucket.delivering += 1;
      else if (stage === 'packed' || stage === 'ready_for_pickup' || status === 'getting-packed') bucket.packing += 1;
      else bucket.picking += 1;
    }
    const teamByStore = await buildStoreTeams(data, staffRows as StaffLite[]);
    const stockByStore = new Map(stockRows.map((row) => [String(row._id), row]));
    const racksByStore = new Map(rackRows.map((row) => [String(row._id), row]));
    const occupiedByCode = new Map(occupiedRows.map((row) => [String(row._id), row.occupied]));
    type StallCount = { _id: unknown; open: number; active: number };
    const [stallCountRows, stallAreas] = ids.length
      ? await Promise.all([
          ContainerStall.aggregate<StallCount>([
            { $match: { darkStoreId: { $in: ids } } },
            {
              $group: {
                _id: '$darkStoreId',
                open: { $sum: { $cond: [{ $ne: ['$status', 'inactive'] }, 1, 0] } },
                active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
              },
            },
          ]),
          StallArea.find({ darkStoreId: { $in: ids } }).select('darkStoreId targetStalls code').lean(),
        ])
      : [[], []] as [StallCount[], Array<{ darkStoreId: unknown; targetStalls: number; code: string }>];
    const stallsByStore = new Map(stallCountRows.map((row) => [String(row._id), row]));
    const areaByStore = new Map(stallAreas.map((area) => [String(area.darkStoreId), area]));
    const withLive = data.map((store) => {
      const id = String(store._id);
      const stock = stockByStore.get(id);
      const racks = racksByStore.get(id);
      const orders = ordersByStore.get(id);
      const team = teamByStore.get(id) ?? [];
      const managers = team.filter((m) => m.role === 'manager');
      const pickers = team.filter((m) => m.role === 'picker');
      const riders = team.filter((m) => m.role === 'rider');
      const slots = racks?.slots ?? 0;
      const occupied = Math.min(occupiedByCode.get(store.code) ?? 0, slots);
      const stallCount = stallsByStore.get(id);
      const area = areaByStore.get(id);
      let inventory: 'Healthy' | 'Low stock' | 'Out of stock' | 'No stock' = 'No stock';
      if (stock && stock.skus > 0) {
        if (stock.outOfStock >= stock.skus) inventory = 'Out of stock';
        else if (stock.outOfStock > 0 || stock.lowStock > 0) inventory = 'Low stock';
        else inventory = 'Healthy';
      }
      return {
        ...store,
        liveStats: {
          activeOrders: orders?.activeOrders ?? 0,
          picking: orders?.picking ?? 0,
          packing: orders?.packing ?? 0,
          delivering: orders?.delivering ?? 0,
          capacityPct: slots > 0 ? Math.round((occupied / slots) * 100) : null,
          skuCount: stock?.skus ?? 0,
          inventory,
          staff: team.length,
          pickers: pickers.length,
          pickersOnline: pickers.filter((m) => m.online).length,
          deliveryBoys: riders.length,
          ridersOnline: riders.filter((m) => m.online).length,
          managerName: managers.map((m) => m.name).join(', ') || null,
          team,
        },
        containerStalls: {
          open: stallCount?.open ?? 0,
          active: stallCount?.active ?? 0,
          target: area?.targetStalls ?? STALLS_PER_DARKSTORE,
          areaCode: area?.code ?? null,
        },
      };
    });
    res.status(200).json({ success: true, data: withLive });
  } catch (error) { next(error); }
}

export async function createStoreAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if ((await darkStoreCandidates(req)) !== null) {
      throw AppError.forbidden('Only network-wide roles can create a dark store.', 'SCOPE_VIOLATION');
    }
    const point = readStorePoint(req.body?.location);
    if (!point) throw AppError.badRequest('Latitude and longitude are required.');
    await assertDarkStoreSpacing(point.lat, point.lng);
    const item = await DarkStore.create({ ...req.body, serviceRadius: DARKSTORE_SPACING_KM });
    try {
      await provisionStallArea(item);
    } catch (areaError) {
      await DarkStore.findByIdAndDelete(item._id);
      throw areaError;
    }
    await syncDarkStoreWorkLocation(item.toObject());
    res.status(201).json({ success: true, data: item });
  } catch (error) { next(error); }
}

export async function updateStoreAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = { ...req.body };
    delete body._id;
    const current = await DarkStore.findById(req.params.id).select('code').lean();
    if (!current) { res.status(404).json({ success: false, message: 'Store not found' }); return; }
    await assertDarkStoreAccess(req, String(current._id), current.code);
    // A scoped manager cannot re-point its store to another code or warehouse.
    if ((await darkStoreCandidates(req)) !== null) {
      delete body.code;
      delete body.warehouseId;
    }
    if (body.location) {
      const point = readStorePoint(body.location);
      if (!point) throw AppError.badRequest('Latitude and longitude are required.');
      await assertDarkStoreSpacing(point.lat, point.lng, String(current._id));
    }
    if (body.serviceRadius != null && Number(body.serviceRadius) !== DARKSTORE_SPACING_KM) {
      throw AppError.badRequest(
        `Service radius is fixed at ${DARKSTORE_SPACING_KM} km so each dark store covers its own ${DARKSTORE_SPACING_KM} km.`,
      );
    }
    if (body.location || body.serviceRadius != null) body.serviceRadius = DARKSTORE_SPACING_KM;
    const item = await DarkStore.findByIdAndUpdate(req.params.id, { $set: body }, { new: true }).lean();
    if (!item) { res.status(404).json({ success: false, message: 'Store not found' }); return; }
    await syncStallAreaStore(item);
    // Push the new name / address / pin to the rider and picker apps now.
    await syncDarkStoreWorkLocation(item, { notify: true });
    res.status(200).json({ success: true, data: item });
  } catch (error) { next(error); }
}

export async function deleteStoreAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if ((await darkStoreCandidates(req)) !== null) {
      throw AppError.forbidden('Only network-wide roles can delete a dark store.', 'SCOPE_VIOLATION');
    }
    const current = await DarkStore.findById(req.params.id).select('name').lean();
    if (!current) { res.status(404).json({ success: false, message: 'Store not found' }); return; }
    await assertDarkStoreDeletable(current._id, current.name);
    await DarkStore.findByIdAndDelete(current._id);
    await deactivateDarkStoreWorkLocation(current._id);
    res.status(200).json({ success: true, message: 'Store deleted' });
  } catch (error) { next(error); }
}

/**
 * Admin merch: inventory management
 */
export async function updateStoreInventoryAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { storeId } = req.params;
    const { productId, quantity, isAvailable } = req.body as { productId: string; quantity: number; isAvailable?: boolean };
    const item = await StoreInventory.findOneAndUpdate(
      { storeId, productId },
      { $set: { quantity, ...(isAvailable !== undefined ? { isAvailable } : {}) } },
      { new: true, upsert: true },
    ).lean();
    res.status(200).json({ success: true, data: item });
  } catch (error) { next(error); }
}

export async function syncStoreInventoryAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, message: 'Inventory sync queued', storeId: req.params.storeId });
  } catch (error) { next(error); }
}

export async function getStoreInventoryHistoryAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { StoreInventory } = await import('../products/store-inventory.model');
    const { storeId } = req.params;
    const items = await StoreInventory.find({ storeId }).sort({ updatedAt: -1 }).limit(200).lean();
    res.status(200).json({ success: true, data: items });
  } catch (error) { next(error); }
}

export async function triggerStoreReplenishmentAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, message: 'Replenishment triggered', storeId: req.params.storeId });
  } catch (error) { next(error); }
}
