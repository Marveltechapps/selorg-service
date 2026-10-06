import mongoose from 'mongoose';
import { DarkStore } from '../store/dark-store.model';
import { PickerShiftAssignment, PickerUser, PickerWorkLocation } from '../picker/picker.models';
import { HHDAssignmentLog, HHDOrder, HHDUser } from './hhd.models';
import { notifyHhdOrderAssignment } from './hhd.notification.service';

const ACTIVE_ASSIGNED = ['received', 'bag_scanned', 'picking', 'photo_verified', 'rack_assigned'];

export type OnShiftPicker = {
  hhdUserId: string;
  name: string;
  hubKeys: Set<string>;
};

function addAlias(set: Set<string>, value?: unknown): void {
  const text = String(value || '').trim().toLowerCase();
  if (text) set.add(text);
}

/** Store code, store id, and shift warehouse key for the same darkstore. */
export async function hubAliasSet(raw?: string | null): Promise<Set<string>> {
  const set = new Set<string>();
  const value = String(raw || '').trim();
  if (!value) return set;
  addAlias(set, value);

  const idClause = mongoose.isValidObjectId(value) ? [{ _id: value }] : [];
  const store = await DarkStore.findOne({ $or: [{ code: value }, ...idClause] })
    .select('_id code name')
    .lean();
  if (store) {
    addAlias(set, store._id);
    addAlias(set, store.code);
    addAlias(set, store.name);
  }

  const locOr: Record<string, unknown>[] = [{ warehouseKey: value }];
  if (store) {
    locOr.push({ warehouseKey: String(store._id) }, { warehouseKey: store.code }, { name: store.name });
  }
  if (mongoose.isValidObjectId(value)) locOr.push({ _id: value });
  const locations = await PickerWorkLocation.find({ $or: locOr }).select('warehouseKey name').lean();
  for (const loc of locations) {
    addAlias(set, loc.warehouseKey);
    addAlias(set, loc.name);
  }
  return set;
}

function hubsOverlap(a: Set<string>, b: Set<string>): boolean {
  for (const key of a) {
    if (b.has(key)) return true;
  }
  return false;
}

export async function loadOnShiftPickers(): Promise<OnShiftPicker[]> {
  const assignments = await PickerShiftAssignment.find({ status: 'STARTED' })
    .select('userId warehouseKey')
    .lean();
  if (!assignments.length) return [];

  const users = await PickerUser.find({
    _id: { $in: assignments.map((row) => row.userId) },
    isOnline: true,
    onBreak: { $ne: true },
    hhdUserId: { $ne: null },
    workforceRole: { $ne: 'rider' },
    status: { $in: ['ACTIVE', 'active'] },
  })
    .select('name hhdUserId currentLocationId')
    .lean();
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const hhdIds = users.map((user) => user.hhdUserId).filter(Boolean);
  const hhdUsers = hhdIds.length
    ? await HHDUser.find({ _id: { $in: hhdIds }, isActive: { $ne: false } }).select('_id').lean()
    : [];
  const activeHhd = new Set(hhdUsers.map((user) => String(user._id)));

  const pickers: OnShiftPicker[] = [];
  for (const assignment of assignments) {
    const user = byId.get(String(assignment.userId));
    if (!user?.hhdUserId || !activeHhd.has(String(user.hhdUserId))) continue;
    const hubKeys = await hubAliasSet(String(assignment.warehouseKey || user.currentLocationId || ''));
    pickers.push({
      hhdUserId: String(user.hhdUserId),
      name: String(user.name || 'Picker'),
      hubKeys,
    });
  }
  return pickers;
}

async function leastBusy(pickers: OnShiftPicker[]): Promise<OnShiftPicker | null> {
  if (!pickers.length) return null;
  const ids = pickers.map((picker) => new mongoose.Types.ObjectId(picker.hhdUserId));
  const counts = await HHDOrder.aggregate([
    { $match: { userId: { $in: ids }, status: { $in: ACTIVE_ASSIGNED } } },
    { $group: { _id: '$userId', count: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((row) => [String(row._id), Number(row.count) || 0]));
  return [...pickers].sort(
    (a, b) =>
      (countMap.get(a.hhdUserId) ?? 0) - (countMap.get(b.hhdUserId) ?? 0) ||
      a.name.localeCompare(b.name),
  )[0];
}

/**
 * The picker who should receive this order in the HSD app.
 * Match the order's store first. If nobody at that store is on shift and only
 * one picker is on shift anywhere, that picker gets it.
 */
export async function chooseOnShiftHhdPicker(orderHub?: string | null): Promise<OnShiftPicker | null> {
  const pickers = await loadOnShiftPickers();
  if (!pickers.length) return null;
  const aliases = await hubAliasSet(orderHub);
  const matched = aliases.size ? pickers.filter((picker) => hubsOverlap(picker.hubKeys, aliases)) : pickers;
  const pool = matched.length ? matched : pickers.length === 1 ? pickers : [];
  return leastBusy(pool);
}

export async function isHhdUserOnShift(hhdUserId: string): Promise<boolean> {
  const pickers = await loadOnShiftPickers();
  return pickers.some((picker) => picker.hhdUserId === String(hhdUserId));
}

/** Pending or just-received tickets held by someone who is not on shift go back to the pool. */
export async function releaseOffShiftPending(): Promise<void> {
  const pickers = await loadOnShiftPickers();
  const onShiftIds = pickers.map((picker) => new mongoose.Types.ObjectId(picker.hhdUserId));
  await HHDOrder.updateMany(
    {
      status: { $in: ['pending', 'received'] },
      userId: { $ne: null, $nin: onShiftIds },
    },
    { $set: { userId: null, status: 'pending', assignedAt: null } },
  );
}

/** Give unassigned tickets to the picker who is actually on shift. */
export async function assignOpenTicketsToShiftPickers(): Promise<void> {
  const open = await HHDOrder.find({
    status: { $in: ['pending', 'received'] },
    $or: [{ userId: null }, { userId: { $exists: false } }],
  });
  for (const order of open) {
    const picker = await chooseOnShiftHhdPicker(order.hubKey);
    if (!picker) continue;
    const updated = await HHDOrder.findOneAndUpdate(
      {
        _id: order._id,
        status: { $in: ['pending', 'received'] },
        $or: [{ userId: null }, { userId: { $exists: false } }],
      },
      {
        $set: {
          userId: new mongoose.Types.ObjectId(picker.hhdUserId),
          status: 'received',
          assignedAt: new Date(),
        },
      },
      { new: true },
    );
    if (!updated) continue;
    await HHDAssignmentLog.create({
      orderId: updated.orderId,
      hubKey: updated.hubKey,
      action: 'auto_assigned',
      toPickerId: new mongoose.Types.ObjectId(picker.hhdUserId),
      toPickerName: picker.name,
      note: 'Assigned to the picker who is on shift',
    });
    await notifyHhdOrderAssignment(updated.orderId, picker.hhdUserId);
  }
}
