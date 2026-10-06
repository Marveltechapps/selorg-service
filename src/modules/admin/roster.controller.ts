import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { PickerShift, PickerShiftAssignment, PickerUser, PickerWorkLocation } from '../picker/picker.models';
import { hubDateKey, hubDayEnd, hubDayStart, parseHubDate, timeRangeDisplay } from '../picker/picker.format';
import { SHIFT_STATUS_EVENT, selectShift } from '../picker/picker.shift.service';
import { emitToPicker } from '../../services/realtime.service';
import { recordAuditLog } from '../../services/audit.service';
import { AppError } from '../../utils/AppError';
import { assertDarkStoreAccess, darkStoreStaffFilter } from './staff-scope';
import { notifyWorker, parseOrThrow } from './worker-approval.service';
import {
  availablePickersQuerySchema,
  rosterAssignSchema,
  rosterListQuerySchema,
  rosterRemindSchema,
  rosterRemoveSchema,
  rosterSwapSchema,
} from './roster.validation';

/**
 * Admin roster on the same slots (`picker_shifts`) and bookings
 * (`picker_shift_assignments`) the picker app reads, so an admin assignment
 * shows up in the picker's "My shifts" and counts against slot capacity.
 */

const HOLDING = ['ASSIGNED', 'STARTED', 'COMPLETED'];
const OPEN_SLOT = ['SCHEDULED', 'ACTIVE'];

type Slot = { _id: mongoose.Types.ObjectId; name: string; warehouseKey?: string; date?: Date; startTime?: string; endTime?: string; time?: string; capacity?: number; status: string; templateId?: mongoose.Types.ObjectId };

function pickerLabel(p: { _id: unknown; name?: string; phone?: string; phoneIsPlaceholder?: boolean }) {
  const raw = String(p.name ?? '').trim();
  const generic = !raw || ['unknown', 'automation picker'].includes(raw.toLowerCase());
  const phone = !p.phoneIsPlaceholder && p.phone ? String(p.phone) : null;
  return { name: generic ? phone ?? `Picker ···${String(p._id).slice(-4).toUpperCase()}` : raw, phone };
}

const slotHours = (s: Slot) => timeRangeDisplay(s.startTime, s.endTime, s.time);
const slotWhen = (s: Slot) => `${s.date ? hubDateKey(new Date(s.date)) : 'recurring'} ${slotHours(s)}`;

async function hubNameMap(keys: Array<string | undefined>) {
  const wanted = [...new Set(keys.filter(Boolean))] as string[];
  const hubs = (await PickerWorkLocation.find({ warehouseKey: { $in: wanted } }).select('warehouseKey name').lean()) as Array<{ warehouseKey: string; name?: string }>;
  return new Map(hubs.map((h) => [h.warehouseKey, String(h.name ?? h.warehouseKey).trim()]));
}

async function loadSlot(req: Request, shiftId: string, opts: { open?: boolean } = {}): Promise<Slot> {
  const slot = (await PickerShift.findById(shiftId).lean()) as Slot | null;
  if (!slot) throw AppError.notFound('Shift slot', shiftId);
  await assertDarkStoreAccess(req, slot.warehouseKey);
  if (opts.open && !OPEN_SLOT.includes(String(slot.status).toUpperCase())) {
    throw AppError.conflict(`This shift is ${String(slot.status).toLowerCase()} and cannot be changed`);
  }
  return slot;
}

async function loadRosterablePicker(pickerId: string, slot: Slot) {
  const picker = (await PickerUser.findById(pickerId).select('name phone phoneIsPlaceholder status workforceRole currentLocationId').lean()) as any;
  if (!picker || picker.workforceRole === 'rider') throw AppError.notFound('Picker', pickerId);
  if (String(picker.status).toUpperCase() !== 'ACTIVE') throw AppError.conflict('Only active pickers can be rostered');
  if (slot.warehouseKey && picker.currentLocationId !== slot.warehouseKey) {
    throw AppError.conflict('This picker works at a different store. Change their store in the Picker Directory first.');
  }
  return picker;
}

function auditRoster(req: Request, action: string, slot: Slot, details: Record<string, unknown>, severity?: 'warning') {
  return recordAuditLog({
    module: 'roster',
    action,
    entityType: 'PickerShift',
    entityId: String(slot._id),
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
    severity,
    details: { shift: slot.name, when: slotWhen(slot), store: slot.warehouseKey, ...details },
  });
}

/** Admin booking: the picker app's own booking rules (capacity, overlap, not started) plus a clear 409 for duplicates. */
async function bookFor(pickerId: string, slot: Slot) {
  const held = await PickerShiftAssignment.exists({ userId: pickerId, shiftId: slot._id, status: { $in: HOLDING } });
  if (held) throw AppError.conflict('This picker is already on this shift');
  return selectShift(pickerId, String(slot._id));
}

// ─── GET /admin/picker/roster?date= ──────────────────────────────────────────

export async function listPickerRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { date } = parseOrThrow(rosterListQuerySchema, req.query);
    const day = parseHubDate(date) ?? hubDayStart();
    const scope = await darkStoreStaffFilter(req, ['warehouseKey']);
    const slots = (await PickerShift.find({
      date: { $gte: hubDayStart(day), $lte: hubDayEnd(day) },
      status: { $in: ['SCHEDULED', 'ACTIVE', 'COMPLETED'] },
      workforceRole: { $ne: 'rider' },
      ...(scope ?? {}),
    }).sort({ startTime: 1 }).lean()) as Slot[];

    const bookings = (await PickerShiftAssignment.find({ shiftId: { $in: slots.map((s) => s._id) }, status: { $in: [...HOLDING, 'NO_SHOW'] } })
      .select('shiftId userId status')
      .lean()) as Array<{ shiftId: mongoose.Types.ObjectId; userId: mongoose.Types.ObjectId; status: string }>;
    const users = (await PickerUser.find({ _id: { $in: bookings.map((b) => b.userId) } }).select('name phone phoneIsPlaceholder').lean()) as any[];
    const userById = new Map(users.map((u) => [String(u._id), u]));
    const hubs = await hubNameMap(slots.map((s) => s.warehouseKey));

    const entries = slots.map((slot) => {
      const mine = bookings.filter((b) => String(b.shiftId) === String(slot._id));
      const holding = mine.filter((b) => HOLDING.includes(b.status));
      const confirmed = holding.filter((b) => b.status !== 'ASSIGNED').length;
      const noShows = mine.filter((b) => b.status === 'NO_SHOW').length;
      const target = slot.capacity ?? 1;
      const gap = Math.max(0, target - holding.length);
      const status = String(slot.status).toUpperCase();
      const label = status === 'COMPLETED' ? 'Completed' : status === 'ACTIVE' ? 'In progress' : gap > 2 ? 'Understaffed' : gap > 0 ? 'Short staffed' : 'Fully staffed';
      const tone = status === 'COMPLETED' ? 'grey' : gap > 2 ? 'red' : gap > 0 ? 'amber' : 'green';
      const pickers = holding.map((b) => {
        const u = userById.get(String(b.userId));
        return { id: String(b.userId), name: u ? pickerLabel(u).name : 'Unknown picker', status: b.status };
      });
      return {
        id: String(slot._id),
        shiftId: String(slot._id),
        shift: slot.name,
        location: hubs.get(slot.warehouseKey ?? '') ?? slot.warehouseKey ?? '—',
        warehouseKey: slot.warehouseKey ?? null,
        assigned: String(holding.length),
        target: String(target),
        confirmed: String(confirmed),
        noShows: String(noShows),
        gap: String(gap),
        starts: slot.startTime ?? '—',
        hours: slotHours(slot),
        days: hubDateKey(day),
        status: { label, tone },
        slotStatus: status,
        editable: OPEN_SLOT.includes(status),
        pickers,
        pickerNames: pickers.map((p) => p.name),
        tab: 'Today',
      };
    });
    entries.sort((a, b) => (a.status.tone === 'red' ? -1 : 0) - (b.status.tone === 'red' ? -1 : 0) || a.starts.localeCompare(b.starts));

    const sum = (k: 'assigned' | 'confirmed' | 'gap' | 'noShows' | 'target') => entries.reduce((s, e) => s + Number(e[k]), 0);
    const target = sum('target');
    res.json({
      success: true,
      data: {
        entries,
        kpis: {
          rosteredToday: sum('assigned'),
          confirmed: sum('confirmed'),
          unfilled: sum('gap'),
          noShows: sum('noShows'),
          slots: entries.length,
          fillRate: target > 0 ? Math.round((sum('assigned') / target) * 100) : 0,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

// ─── GET /admin/picker/roster/available-pickers?shiftId= ─────────────────────

export async function listAvailablePickersForShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { shiftId } = parseOrThrow(availablePickersQuerySchema, req.query);
    const slot = await loadSlot(req, shiftId);
    const pickers = (await PickerUser.find({ status: 'ACTIVE', workforceRole: { $ne: 'rider' }, currentLocationId: slot.warehouseKey })
      .select('name phone phoneIsPlaceholder currentLocationId')
      .lean()) as any[];
    const day = slot.date ? new Date(slot.date) : hubDayStart();
    const sameDay = (await PickerShiftAssignment.find({
      userId: { $in: pickers.map((p) => p._id) },
      status: { $in: ['ASSIGNED', 'STARTED'] },
      date: { $gte: hubDayStart(day), $lte: hubDayEnd(day) },
    }).populate('shiftId', 'name startTime endTime time').lean()) as any[];
    const hubs = await hubNameMap([slot.warehouseKey]);

    const data = pickers.map((p) => {
      const mine = sameDay.filter((a) => String(a.userId) === String(p._id));
      const here = mine.find((a) => String(a.shiftId?._id) === String(slot._id));
      const elsewhere = mine.find((a) => a.shiftId && String(a.shiftId._id) !== String(slot._id) && a.status === 'ASSIGNED');
      const { name, phone } = pickerLabel(p);
      return {
        id: String(p._id),
        name,
        phone,
        location: hubs.get(p.currentLocationId) ?? p.currentLocationId,
        alreadyAssigned: Boolean(here),
        currentShift: elsewhere ? `${elsewhere.shiftId.name} (${timeRangeDisplay(elsewhere.shiftId.startTime, elsewhere.shiftId.endTime, elsewhere.shiftId.time)})` : null,
        currentShiftId: elsewhere ? String(elsewhere.shiftId._id) : null,
        busy: !here && mine.some((a) => a.status === 'STARTED'),
      };
    });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

// ─── POST /admin/picker/roster/assign ─────────────────────────────────────────

export async function assignPickerToShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { shiftId, pickerId } = parseOrThrow(rosterAssignSchema, req.body ?? {});
    const slot = await loadSlot(req, shiftId, { open: true });
    const picker = await loadRosterablePicker(pickerId, slot);
    const { assignmentId } = await bookFor(pickerId, slot);
    notifyWorker(pickerId, {
      type: 'shift_assigned',
      title: 'New shift assigned',
      body: `You have been rostered for ${slot.name} on ${slotWhen(slot)}.`,
      data: { shiftId, assignmentId },
    });
    await auditRoster(req, 'roster_assign', slot, { pickerId, picker: pickerLabel(picker).name, assignmentId });
    res.json({ success: true, data: { pickerId, shiftId, assignmentId }, message: `${pickerLabel(picker).name} assigned to ${slot.name}` });
  } catch (error) {
    next(error);
  }
}

// ─── POST /admin/picker/roster/swap ───────────────────────────────────────────

export async function swapPickerShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, fromShiftId, toShiftId } = parseOrThrow(rosterSwapSchema, req.body ?? {});
    const from = await loadSlot(req, fromShiftId, { open: true });
    const to = await loadSlot(req, toShiftId, { open: true });
    const picker = await loadRosterablePicker(pickerId, to);
    const current = await PickerShiftAssignment.findOne({ userId: pickerId, shiftId: fromShiftId, status: { $in: HOLDING } });
    if (!current) throw AppError.notFound('Booking on the current shift');
    if (current.status !== 'ASSIGNED') throw AppError.conflict('This picker has already started the current shift and cannot be moved');

    const released = await PickerShiftAssignment.findOneAndUpdate(
      { _id: current._id, status: 'ASSIGNED' },
      { $set: { status: 'CANCELLED', cancelledAt: new Date() } },
      { new: true },
    );
    if (!released) throw AppError.conflict('The current booking changed meanwhile. Refresh and try again.');
    let assignmentId: string;
    try {
      ({ assignmentId } = await bookFor(pickerId, to));
    } catch (err) {
      await PickerShiftAssignment.updateOne({ _id: current._id, status: 'CANCELLED' }, { $set: { status: 'ASSIGNED' }, $unset: { cancelledAt: 1 } });
      throw err;
    }
    emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId: fromShiftId, shiftStatus: null });
    notifyWorker(pickerId, {
      type: 'shift_changed',
      title: 'Your shift was changed',
      body: `Moved from ${from.name} (${slotWhen(from)}) to ${to.name} (${slotWhen(to)}).`,
      data: { fromShiftId, toShiftId, assignmentId },
    });
    await auditRoster(req, 'roster_swap', to, {
      pickerId,
      picker: pickerLabel(picker).name,
      from: { shiftId: fromShiftId, shift: from.name, when: slotWhen(from) },
      to: { shiftId: toShiftId, shift: to.name, when: slotWhen(to) },
    });
    res.json({ success: true, data: { pickerId, fromShiftId, toShiftId, assignmentId }, message: `${pickerLabel(picker).name} moved to ${to.name}` });
  } catch (error) {
    next(error);
  }
}

// ─── POST /admin/picker/roster/remove ─────────────────────────────────────────

export async function removePickerFromShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { shiftId, pickerId, reason } = parseOrThrow(rosterRemoveSchema, req.body ?? {});
    const slot = await loadSlot(req, shiftId);
    const booking = await PickerShiftAssignment.findOne({ userId: pickerId, shiftId, status: { $in: HOLDING } });
    if (!booking) throw AppError.notFound('Booking for this picker on this shift');
    if (booking.status !== 'ASSIGNED') throw AppError.conflict('This picker has already started this shift. End the shift instead of removing them.');
    const cancelled = await PickerShiftAssignment.findOneAndUpdate(
      { _id: booking._id, status: 'ASSIGNED' },
      { $set: { status: 'CANCELLED', cancelledAt: new Date() } },
      { new: true },
    );
    if (!cancelled) throw AppError.conflict('This picker has already started this shift. End the shift instead of removing them.');
    const picker = (await PickerUser.findById(pickerId).select('name phone phoneIsPlaceholder').lean()) as any;
    emitToPicker(pickerId, SHIFT_STATUS_EVENT, { shiftId, shiftStatus: null });
    notifyWorker(pickerId, {
      type: 'shift_removed',
      title: 'Shift cancelled',
      body: `You were removed from ${slot.name} on ${slotWhen(slot)}.${reason ? ` Reason: ${reason}` : ''}`,
      data: { shiftId },
    });
    await auditRoster(req, 'roster_remove', slot, { pickerId, picker: picker ? pickerLabel(picker).name : pickerId, reason: reason ?? null }, 'warning');
    res.json({ success: true, data: { pickerId, shiftId }, message: 'Picker removed from shift' });
  } catch (error) {
    next(error);
  }
}

// ─── POST /admin/picker/roster/remind ─────────────────────────────────────────

export async function remindShiftPickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { shiftId } = parseOrThrow(rosterRemindSchema, req.body ?? {});
    const slot = await loadSlot(req, shiftId, { open: true });
    const holders = (await PickerShiftAssignment.find({ shiftId, status: 'ASSIGNED' }).select('userId').lean()) as Array<{ userId: mongoose.Types.ObjectId }>;
    if (holders.length === 0) throw AppError.conflict('Nobody on this shift is waiting to start, so there is no one to remind');
    for (const h of holders) {
      notifyWorker(h.userId, {
        type: 'shift_reminder',
        title: 'Shift reminder',
        body: `Reminder: ${slot.name} on ${slotWhen(slot)}. Please be on time.`,
        data: { shiftId },
      });
    }
    await auditRoster(req, 'roster_remind', slot, { reminded: holders.length });
    res.json({ success: true, data: { reminded: holders.length }, message: `Reminder sent to ${holders.length} picker${holders.length === 1 ? '' : 's'}` });
  } catch (error) {
    next(error);
  }
}
