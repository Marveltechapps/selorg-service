import { Request, Response, NextFunction } from 'express';
import * as pickerService from '../picker/picker.service';
import mongoose from 'mongoose';
import {
  PickerUser,
  PickerAttendance,
  PickerWithdrawalRequest,
  PickerShift,
  PickerShiftAssignment,
  PickerDocument,
  PickerActionLog,
} from '../picker/picker.models';
import { hubDateKey, timeRangeDisplay } from '../picker/picker.format';
import { DashboardLoginUser } from './admin-login.model';
import { formatInr, loadPickerPayPolicy, otPayForMinutes } from '../picker/picker.pay';
import { ensurePublicIds, workforcePublicPrefix } from '../../utils/publicUserId';
import { assertDarkStoreAccess, darkStoreStaffFilter } from './staff-scope';
import { PickerOnboardingApplication } from '../picker/picker.rider.models';
import { isRiderOnboarding } from './rider-master-data.controller';
import { getAdminPickerActivity } from '../picker/picker.app.service';
import { allowanceSecondsOf } from '../picker/picker.break.service';

function logAdminAction(pickerId: string, action: string, details: Record<string, unknown>, req: Request) {
  const adminId = (req as any).admin?._id || (req as any).user?._id;
  PickerActionLog.create({
    userId: new mongoose.Types.ObjectId(pickerId),
    action,
    details: { ...details, adminId: adminId ? String(adminId) : undefined },
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  }).catch(() => { /* non-blocking */ });
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function toApprovalShape(p: any) {
  const status = String(p.status || 'PENDING');
  const tone =
    status === 'ACTIVE' ? 'green'
    : status === 'REJECTED' ? 'red'
    : status === 'SUSPENDED' ? 'orange'
    : status === 'DOCS_REQUIRED' ? 'red'
    : 'amber';
  return {
    id: String(p._id),
    applicant: p.name || 'Unknown',
    applied: p.createdAt ? new Date(p.createdAt).toISOString() : new Date().toISOString(),
    location: p.currentLocationId ? String(p.currentLocationId) : '—',
    verification: p.faceVerificationStatus || 'pending',
    detail: p.employment?.role || (p.workforceRole === 'rider' ? 'Rider' : 'Picker'),
    reviewer: p.approvedBy ? String(p.approvedBy) : '—',
    status: { label: status, tone },
    notes: p.rejectedReason ? [p.rejectedReason] : [],
  };
}

function toPickerShape(p: any) {
  const status = String(p.status || 'PENDING');
  const isOnline = Boolean(p.isOnline);
  const tab =
    status === 'PENDING' ? 'Under review'
    : status === 'SUSPENDED' || status === 'BLOCKED' ? 'Suspended'
    : status === 'REJECTED' ? 'Suspended'
    : status === 'INACTIVE' ? 'Offline'
    : isOnline ? 'Picking now'
    : 'Available';
  const tone =
    tab === 'Picking now' ? 'blue'
    : tab === 'Available' ? 'green'
    : tab === 'Suspended' ? 'red'
    : tab === 'Under review' ? 'amber'
    : 'grey';
  const rated = (p.onTimeDeliveries || 0) + (p.lateDeliveries || 0);
  const onTimePct = rated === 0 ? '—' : `${Math.round(((p.onTimeDeliveries || 0) / rated) * 100)}%`;
  const rating =
    (p.ratingCount || 0) >= 5
      ? `${(Math.round((p.ratingSum / p.ratingCount) * 10) / 10).toFixed(1)} ★`
      : '—';
  return {
    id: String(p._id),
    uniqueId: p.uniqueId || '',
    kind: p.workforceRole === 'rider' ? 'rider' : 'picker',
    name: p.name || 'Unknown',
    locationLabel: p.workforceRole === 'rider' ? 'Zone' : 'Dark store',
    location: p.currentLocationId ? String(p.currentLocationId) : '—',
    contactLabel: 'Phone',
    contact: p.phoneIsPlaceholder ? '—' : (p.phone || '—'),
    vehicle: p.vehicleRegistrationNumber
      ? `${p.vehicleType || 'bike'} · ${p.vehicleRegistrationNumber}`
      : (p.vehicleType || '—'),
    stats: p.workforceRole === 'rider'
      ? [
          { label: 'Deliveries', value: String(p.totalTrips || 0) },
          { label: 'On-time', value: onTimePct },
          { label: 'Rating', value: rating },
        ]
      : [
          { label: 'Orders', value: String(p.totalTrips || 0) },
          { label: 'On-time', value: onTimePct },
          { label: 'Rating', value: rating },
        ],
    status: { label: status, tone },
    tab,
  };
}

function todaysRosterShift(selectedShifts: unknown, today: string): { name?: string; time?: string } | null {
  if (!Array.isArray(selectedShifts)) return null;
  const list = selectedShifts.filter((shift) => shift && typeof shift === 'object') as Array<{ name?: string; time?: string; date?: string }>;
  return list.find((shift) => shift.date === today) ?? list.find((shift) => !shift.date) ?? null;
}

/** Shift window for pickers who are picking, plus the online clock start for every record. */
async function shapePickers(pickers: any[]) {
  const shaped = pickers.map(toPickerShape);
  if (pickers.length === 0) return shaped;

  const userIds = pickers.map((p) => p._id).filter(Boolean);
  const shiftIdSet = new Set<string>();
  for (const picker of pickers) {
    if (picker.activeShiftId && mongoose.isValidObjectId(String(picker.activeShiftId))) {
      shiftIdSet.add(String(picker.activeShiftId));
    }
  }

  const openAttendance = userIds.length
    ? await PickerAttendance.find({ userId: { $in: userIds }, punchOut: null })
        .select('userId punchIn shiftId status breaks breakAllowanceMinutes')
        .lean()
    : [];

  for (const row of openAttendance as any[]) {
    if (row.shiftId && mongoose.isValidObjectId(String(row.shiftId))) {
      shiftIdSet.add(String(row.shiftId));
    }
  }

  const shifts = shiftIdSet.size
    ? await PickerShift.find({ _id: { $in: [...shiftIdSet] } }).select('name startTime endTime time').lean()
    : [];
  const shiftById = new Map((shifts as any[]).map((shift) => [String(shift._id), shift]));
  const attendanceByUser = new Map((openAttendance as any[]).map((row) => [String(row.userId), row]));
  const today = hubDateKey();

  return shaped.map((row, index) => {
    const picker = pickers[index];
    const attendance = attendanceByUser.get(String(picker._id));
    const isOnline = Boolean(picker.isOnline);
    const onlineSinceDate = picker.onlineSince
      ? new Date(picker.onlineSince)
      : (isOnline && attendance?.punchIn ? new Date(attendance.punchIn) : null);

    let shiftName = '';
    let shiftTime = '';
    if (isOnline) {
      const active = picker.activeShiftId ? shiftById.get(String(picker.activeShiftId)) : undefined;
      const fromAttendance = attendance?.shiftId ? shiftById.get(String(attendance.shiftId)) : undefined;
      const shiftDoc = active || fromAttendance;
      if (shiftDoc) {
        shiftName = shiftDoc.name || '';
        shiftTime = timeRangeDisplay(shiftDoc.startTime, shiftDoc.endTime, shiftDoc.time) || '';
      }
      if (!shiftTime) {
        const rostered = todaysRosterShift(picker.selectedShifts, today);
        if (rostered) {
          shiftName = shiftName || rostered.name || '';
          shiftTime = rostered.time || '';
        }
      }
    }

    const breaks = (attendance?.breaks || []) as Array<{ startTime: Date; endTime?: Date }>;
    const openBreak = breaks.find((b) => !b.endTime) || null;
    const closedBreakSeconds = breaks.reduce((s, b) => (
      b.endTime ? s + Math.max(0, Math.floor((new Date(b.endTime).getTime() - new Date(b.startTime).getTime()) / 1000)) : s
    ), 0);
    const breakAllowanceSeconds = attendance ? allowanceSecondsOf(attendance) : 0;

    return {
      ...row,
      isOnline,
      onlineSince: isOnline && onlineSinceDate && !Number.isNaN(onlineSinceDate.getTime())
        ? onlineSinceDate.toISOString()
        : null,
      onBreak: Boolean(attendance && openBreak),
      breakStartedAt: openBreak ? new Date(openBreak.startTime).toISOString() : null,
      breakSecondsClosed: closedBreakSeconds,
      breakAllowanceSeconds,
      shiftName,
      shiftTime,
    };
  });
}

// ─── Picker Approvals & Profiles ─────────────────────────────────────────────

export async function listPickerApprovals(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickers = await PickerUser.find({ status: { $in: ['PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'UNDER_REVIEW', 'DOCS_REQUIRED'] }, workforceRole: { $ne: 'rider' } })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    const pickerIds = pickers.map((picker: any) => picker._id);
    const applications = pickerIds.length
      ? await PickerOnboardingApplication.find({ pickerId: { $in: pickerIds } })
          .select('pickerId stepsAtSubmission')
          .lean()
      : [];
    const applicationByUser = new Map(applications.map((app: any) => [String(app.pickerId), app]));
    const riderAccountIds: unknown[] = [];
    const pickerApplications = pickers.filter((picker: any) => {
      const application = applicationByUser.get(String(picker._id));
      if (application && isRiderOnboarding(application, picker)) {
        riderAccountIds.push(picker._id);
        return false;
      }
      return true;
    });
    if (riderAccountIds.length > 0) {
      await PickerUser.updateMany({ _id: { $in: riderAccountIds } }, { $set: { workforceRole: 'rider' } });
    }
    const data = pickerApplications.map(toApprovalShape);
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

export async function getPickerActionLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const logs = await PickerActionLog.find({ userId: new mongoose.Types.ObjectId(req.params.id) })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const data = logs.map((l: any) => ({
      id: String(l._id),
      action: l.action,
      details: l.details ?? {},
      createdAt: l.createdAt,
    }));
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

export async function getPickerTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findById(req.params.id).select('trainingProgress trainingCompleted trainingCompletedAt').lean() as any;
    res.status(200).json({ success: true, data: { pickerId: req.params.id, progress: picker?.trainingProgress || {}, completed: picker?.trainingCompleted || false } });
  } catch (error) {
    next(error);
  }
}

export async function getPickerFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findById(req.params.id).select('faceVerificationStatus faceImageUrl').lean() as any;
    res.status(200).json({ success: true, data: { pickerId: req.params.id, status: picker?.faceVerificationStatus || 'pending', faceImageUrl: picker?.faceImageUrl || null } });
  } catch (error) {
    next(error);
  }
}

export async function linkPickerHhd(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { hhdUserId } = req.body;
    await PickerUser.findByIdAndUpdate(req.params.id, { $set: { hhdUserId: hhdUserId ? new mongoose.Types.ObjectId(hhdUserId) : undefined } });
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'HHD linked' });
  } catch (error) {
    next(error);
  }
}

export async function unlinkPickerHhd(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await PickerUser.findByIdAndUpdate(req.params.id, { $unset: { hhdUserId: 1 } });
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'HHD unlinked' });
  } catch (error) {
    next(error);
  }
}

export async function reviewPickerDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { action, rejectionReason } = req.body as { action: 'approve' | 'reject'; rejectionReason?: string };
    const docId = req.params.docId;
    if (!docId) {
      res.status(400).json({ success: false, message: 'docId param required' });
      return;
    }
    if (action !== 'approve' && action !== 'reject') {
      res.status(400).json({ success: false, message: 'action must be approve or reject' });
      return;
    }
    const status = action === 'approve' ? 'approved' : 'rejected';
    const adminId = (req as any).admin?._id || (req as any).user?._id;
    const updated = await PickerDocument.findByIdAndUpdate(
      docId,
      { $set: { status, rejectionReason: rejectionReason || null, reviewedAt: new Date(), ...(adminId ? { reviewedBy: adminId } : {}) } },
      { new: true },
    ).lean();
    if (!updated) {
      res.status(404).json({ success: false, message: 'Document not found' });
      return;
    }
    res.status(200).json({ success: true, data: { pickerId: req.params.id, docId, status }, message: 'Document reviewed' });
  } catch (error) {
    next(error);
  }
}

export async function reviewPickerBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id, accountId: req.params.accountId }, message: 'Bank account reviewed' });
  } catch (error) {
    next(error);
  }
}

export async function overridePickerFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { action } = req.body;
    const status = action === 'reject' ? 'overridden_rejected' : 'overridden_approved';
    await PickerUser.findByIdAndUpdate(req.params.id, { $set: { faceVerificationStatus: status } });
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'Face verification overridden' });
  } catch (error) {
    next(error);
  }
}

export async function getPickerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findById(req.params.id)
      .select('-sessionToken -locationOtp -locationOtpForLocationId -locationOtpExpiresAt -locationOtpAttempts')
      .lean() as any;
    if (!picker || picker.workforceRole === 'rider') {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    await assertDarkStoreAccess(req, picker.currentLocationId);
    await ensurePublicIds(PickerUser, [picker], (p) => workforcePublicPrefix(p.workforceRole));
    const documents = await PickerDocument.find({ userId: picker._id, supersededBy: null })
      .select('_id type side url fileName status rejectionReason createdAt')
      .sort({ createdAt: 1 })
      .lean();
    const [shaped] = await shapePickers([picker]);
    res.status(200).json({
      success: true,
      data: {
        ...shaped,
        faceImageUrl: picker.faceImageUrl || null,
        faceVerificationStatus: picker.faceVerificationStatus || 'pending',
        documents,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getPickerActivity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.isValidObjectId(id)) {
      res.status(400).json({ success: false, message: 'Invalid picker id' });
      return;
    }
    const picker = await PickerUser.findById(id).select('workforceRole currentLocationId').lean() as any;
    if (!picker || picker.workforceRole === 'rider') {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    await assertDarkStoreAccess(req, picker.currentLocationId);
    const month = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : undefined;
    const data = await getAdminPickerActivity(id, month);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function getPickerDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findById(req.params.id).select('faceImageUrl faceVerificationStatus').lean() as any;
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    const documents = await PickerDocument.find({ userId: req.params.id, supersededBy: null })
      .select('_id type side url fileName status rejectionReason createdAt')
      .sort({ createdAt: 1 })
      .lean();
    res.status(200).json({
      success: true,
      data: {
        documents,
        faceImageUrl: picker.faceImageUrl || null,
        faceVerificationStatus: picker.faceVerificationStatus || 'pending',
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function updatePickerStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rawStatus = String(req.body?.status || req.body?.accountStatus || '').trim();
    if (!rawStatus) {
      res.status(400).json({ success: false, message: 'status is required' });
      return;
    }
    const status = rawStatus.toUpperCase().replace(/\s+/g, '_');
    const existing = await PickerUser.findById(req.params.id).select('currentLocationId').lean() as { currentLocationId?: string } | null;
    if (!existing) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    await assertDarkStoreAccess(req, existing.currentLocationId);
    const { note } = req.body;
    const update: Record<string, unknown> = { status };
    if (status === 'SUSPENDED' && note) update.rejectedReason = note;
    const picker = await PickerUser.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).lean();
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    logAdminAction(req.params.id, `STATUS_${status}`, { note: note || null }, req);
    res.status(200).json({ success: true, data: toPickerShape(picker), message: 'Status updated' });
  } catch (error) {
    next(error);
  }
}

export async function approvePickerApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { note } = req.body;
    const adminId = (req as any).admin?._id || (req as any).user?._id;
    const update: Record<string, unknown> = {
      status: 'ACTIVE',
      approvedAt: new Date(),
      ...(adminId ? { approvedBy: adminId } : {}),
    };
    const picker = await PickerUser.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).lean();
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    logAdminAction(req.params.id, 'APPROVED', { note: note || null }, req);
    res.status(200).json({ success: true, data: toApprovalShape(picker), message: 'Picker approved' });
  } catch (error) {
    next(error);
  }
}

export async function rejectPickerApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { note, reason } = req.body;
    const rejectedReason = reason || note || 'Application rejected';
    const picker = await PickerUser.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'REJECTED', rejectedReason, rejectedAt: new Date() } },
      { new: true },
    ).lean();
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    logAdminAction(req.params.id, 'REJECTED', { reason: rejectedReason }, req);
    res.status(200).json({ success: true, data: toApprovalShape(picker), message: 'Picker rejected' });
  } catch (error) {
    next(error);
  }
}

export async function requestPickerInformation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { items, message, note } = req.body as { items?: string[]; message?: string; note?: string };
    const infoMessage = message || note || '';
    const infoItems: string[] = Array.isArray(items) && items.length > 0 ? items : [];
    const picker = await PickerUser.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          status: 'DOCS_REQUIRED',
          infoRequest: { items: infoItems, message: infoMessage, requestedAt: new Date() },
        },
      },
      { new: true },
    ).lean();
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    logAdminAction(req.params.id, 'DOCS_REQUIRED', { items: infoItems, message: infoMessage }, req);
    res.status(200).json({ success: true, data: toApprovalShape(picker), message: 'Information requested' });
  } catch (error) {
    next(error);
  }
}

export async function getPickerAvailableReviewers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findById(req.params.id).select('currentLocationId').lean() as any;
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    const locationId = picker.currentLocationId;
    const filter: Record<string, unknown> = locationId
      ? { assignedStores: locationId }
      : {};
    const users = await DashboardLoginUser.find(filter)
      .select('_id name email role')
      .limit(100)
      .lean();
    const data = users.map((u: any) => ({
      id: String(u._id),
      name: u.name || u.email || String(u._id),
      email: u.email,
      role: u.role,
    }));
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function resubmitForReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await PickerUser.findByIdAndUpdate(
      req.params.id,
      { $set: { status: 'PENDING' }, $unset: { infoRequest: 1 } },
      { new: true },
    ).lean();
    if (!picker) {
      res.status(404).json({ success: false, message: 'Picker not found' });
      return;
    }
    res.status(200).json({ success: true, data: toApprovalShape(picker), message: 'Submitted for review' });
  } catch (error) {
    next(error);
  }
}

export async function listPickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, role, limit = '100', page = '1' } = req.query as Record<string, string>;
    const filter: Record<string, unknown> = {};
    if (status) filter.status = status;
    // Picker directory is picker accounts only. Callers that need riders pass ?role=rider.
    filter.workforceRole = role === 'rider' || role === 'picker' ? role : { $ne: 'rider' };
    const scoped = await darkStoreStaffFilter(req, ['currentLocationId']);
    if (scoped) Object.assign(filter, scoped);
    const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);
    const [pickers, total] = await Promise.all([
      PickerUser.find(filter)
        .select('-sessionToken -locationOtp -locationOtpForLocationId -locationOtpExpiresAt -locationOtpAttempts')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit, 10))
        .lean(),
      PickerUser.countDocuments(filter),
    ]);
    await ensurePublicIds(PickerUser, pickers, (p) => workforcePublicPrefix((p as { workforceRole?: string }).workforceRole));
    const data = await shapePickers(pickers);
    res.status(200).json({ success: true, data, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
  } catch (error) {
    next(error);
  }
}

export async function updatePickerAssignment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { action, storeId, shiftId } = req.body;
    const update: Record<string, unknown> = {};
    if (storeId) update.currentLocationId = storeId;
    if (shiftId) update.activeShiftId = new mongoose.Types.ObjectId(shiftId);
    if (action === 'fill-gap' && storeId) update.currentLocationId = storeId;
    await PickerUser.findByIdAndUpdate(req.params.pickerId, { $set: update });
    res.status(200).json({ success: true, data: { pickerId: req.params.pickerId }, message: 'Assignment updated' });
  } catch (error) {
    next(error);
  }
}

export async function pushPickerNotification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.pickerId }, message: 'Push notification sent' });
  } catch (error) {
    next(error);
  }
}

// ─── Picker Earnings ──────────────────────────────────────────────────────────

export async function listPickerEarnings(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Fetch all approved/active pickers — include phone as fallback display name
    const pickers = await PickerUser.find({ status: { $in: ['ACTIVE', 'active'] } })
      .select('_id name phone phoneIsPlaceholder currentLocationId totalTrips workforceRole employment')
      .lean() as any[];

    if (pickers.length === 0) {
      return res.status(200).json({ success: true, data: [], total: 0 }) as any;
    }

    const pickerIds = pickers.map((p: any) => p._id);
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);

    // Get wallets, withdrawals, and this month's overtime in parallel
    const [withdrawals, attendance, policy] = await Promise.all([
      PickerWithdrawalRequest.find({ userId: { $in: pickerIds } })
        .sort({ createdAt: -1 }).lean() as any,
      PickerAttendance.find({ userId: { $in: pickerIds }, punchIn: { $gte: monthStart } })
        .select('userId overtimeMinutes')
        .lean() as any,
      loadPickerPayPolicy(),
    ]);

    const otMinutesByUser: Record<string, number> = {};
    for (const row of attendance) {
      const uid = String(row.userId);
      otMinutesByUser[uid] = (otMinutesByUser[uid] ?? 0) + (row.overtimeMinutes || 0);
    }

    const withdrawalsByUser: Record<string, any[]> = {};
    for (const w of withdrawals) {
      const uid = String(w.userId);
      if (!withdrawalsByUser[uid]) withdrawalsByUser[uid] = [];
      withdrawalsByUser[uid].push(w);
    }

    const data: any[] = [];
    // Deduplicate pickers by _id (defensive guard against duplicate DB rows)
    const seenIds = new Set<string>();
    const uniquePickers = pickers.filter((p: any) => {
      const id = String(p._id);
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });

    for (const p of uniquePickers) {
      const uid = String(p._id);
      const userWithdrawals = withdrawalsByUser[uid] ?? [];
      const orders = p.totalTrips || 0;
      const store = p.currentLocationId ? String(p.currentLocationId) : '—';
      const otMinutes = otMinutesByUser[uid] ?? 0;
      const otHours = Math.round((otMinutes / 60) * 10) / 10;
      const otPay = otPayForMinutes(policy, otMinutes);
      const netPay = policy.salary + otPay;

      // Build display name: use stored name, fall back to phone, then ID suffix
      const rawName = (p.name || '').trim();
      const phoneDisplay = !p.phoneIsPlaceholder && p.phone ? String(p.phone) : null;
      const displayName = rawName || phoneDisplay || `Picker ···${uid.slice(-4).toUpperCase()}`;
      // Secondary line: show phone when name is available so rows with same name are distinguishable
      const personLine = (rawName && phoneDisplay) ? phoneDisplay : null;

      data.push({
        id: `${uid}-month`,
        kind: 'picker',
        ref: `ERN-${uid.slice(-6).toUpperCase()}`,
        person: displayName,
        personLine,
        metrics: [
          { label: 'Salary', value: formatInr(policy.salary) },
          { label: 'OT hours', value: `${otHours} h` },
          { label: 'OT pay', value: formatInr(otPay) },
          { label: 'Orders', value: String(orders) },
          { label: 'Store', value: store },
        ],
        net: formatInr(netPay),
        status: { label: otPay > 0 ? 'Salary + OT' : 'Salary', tone: 'green' },
        tab: 'This month',
      });

      // Withdrawal requests
      for (const wr of userWithdrawals) {
        const wStatus = String(wr.status || 'PENDING');
        if (wStatus === 'REJECTED') continue; // skip rejected withdrawals
        const tone = wStatus === 'PAID' ? 'green' : wStatus === 'APPROVED' ? 'blue' : 'amber';
        const tab = wStatus === 'PAID' ? 'Paid' : wStatus === 'APPROVED' ? 'Payout run' : 'Pending approval';
        data.push({
          id: String(wr._id),
          kind: 'picker',
          ref: `WD-${String(wr._id).slice(-6).toUpperCase()}`,
          person: displayName,
          personLine,
          metrics: [
            { label: 'Amount', value: `₹${(wr.amount || 0).toLocaleString('en-IN')}` },
            { label: 'Store', value: store },
            { label: 'Requested', value: new Date(wr.createdAt).toLocaleDateString('en-IN') },
          ],
          net: `₹${(wr.amount || 0).toLocaleString('en-IN')}`,
          status: { label: wStatus, tone },
          tab,
        });
      }
    }

    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

// ─── Agencies ─────────────────────────────────────────────────────────────────

export async function listAgencies(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function createAgency(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: {}, message: 'Agency created' });
  } catch (error) {
    next(error);
  }
}

export async function deactivateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { agencyId: req.params.agencyId }, message: 'Agency deactivated' });
  } catch (error) {
    next(error);
  }
}

export async function activateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { agencyId: req.params.agencyId }, message: 'Agency activated' });
  } catch (error) {
    next(error);
  }
}

// ─── Store Shift Slots ────────────────────────────────────────────────────────

export async function listStoreShiftSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function createStoreShiftSlot(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: { storeId: req.params.storeId }, message: 'Shift slot created' });
  } catch (error) {
    next(error);
  }
}

// ─── OT Requests ─────────────────────────────────────────────────────────────

export async function listOtRequests(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function decideOtRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { requestId: req.params.requestId }, message: 'OT request decision recorded' });
  } catch (error) {
    next(error);
  }
}

// ─── Shift Change Requests ────────────────────────────────────────────────────

export async function listShiftChangeRequests(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function decideShiftChangeRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { requestId: req.params.requestId }, message: 'Shift change decision recorded' });
  } catch (error) {
    next(error);
  }
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function listAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { warehouseKey, date, limit = '100', page = '1' } = req.query as Record<string, string>;
    const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

    const filter: Record<string, unknown> = {};
    if (warehouseKey) filter.warehouseKey = warehouseKey;
    if (date) {
      const d = new Date(date);
      const next = new Date(d);
      next.setDate(d.getDate() + 1);
      filter.punchIn = { $gte: d, $lt: next };
    } else {
      // Default: today
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      filter.punchIn = { $gte: today };
    }

    const [rows, total] = await Promise.all([
      PickerAttendance.find(filter)
        .sort({ punchIn: -1 })
        .skip(skip)
        .limit(parseInt(limit, 10))
        .populate('userId', 'name currentLocationId workforceRole')
        .lean(),
      PickerAttendance.countDocuments(filter),
    ]);

    const data = rows.map((a: any) => {
      const user = a.userId as any;
      const statusVal = String(a.status || 'present');
      const tone = statusVal === 'present' || statusVal === 'COMPLETED' ? 'green'
        : statusVal === 'half-day' ? 'amber'
        : statusVal === 'ON_DUTY' ? 'blue'
        : 'grey';
      return {
        id: String(a._id),
        shift: a.shiftId || '—',
        location: a.warehouseKey || user?.currentLocationId || '—',
        assigned: user?.name || 'Unknown',
        punchIn: a.punchIn ? new Date(a.punchIn).toISOString() : null,
        punchOut: a.punchOut ? new Date(a.punchOut).toISOString() : null,
        workedMinutes: a.totalWorkedMinutes || 0,
        ordersCompleted: a.ordersCompleted || 0,
        target: '—',
        confirmed: '—',
        gap: '—',
        starts: a.punchIn ? new Date(a.punchIn).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '—',
        status: { label: statusVal, tone },
        tab: statusVal === 'absent' ? 'Absent' : statusVal === 'present' || statusVal === 'COMPLETED' ? 'Present' : 'Active',
      };
    });

    res.status(200).json({ success: true, data, total, page: parseInt(page, 10), limit: parseInt(limit, 10) });
  } catch (error) {
    next(error);
  }
}

export async function exportAttendance(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { downloadUrl: '' }, message: 'Export queued' });
  } catch (error) {
    next(error);
  }
}

// ─── Roster (Picker Shift Assignment View) ────────────────────────────────────

export async function listPickerRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Optional date filter — defaults to today (YYYY-MM-DD)
    const dateParam = String(req.query.date || '');
    const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
    const targetDate = dateParam || localToday();

    // 1. All active pickers who have selected at least one shift on the target date
    const pickers = await PickerUser.find({
      status: { $in: ['ACTIVE', 'active'] },
      'selectedShifts.date': targetDate,
    }).select('_id name phone phoneIsPlaceholder selectedShifts currentLocationId isOnline').lean() as any[];

    // 2. Get shift templates for target headcount
    const ShiftTemplate = mongoose.connection.collection('admin_shift_templates');
    const templates = await ShiftTemplate.find({ appliesTo: 'Picker' }).toArray();
    const templateByName: Record<string, any> = {};
    for (const t of templates) templateByName[t.name] = t;

    // 3. Attendance for the target date (confirmed = punched in that day)
    const dayStart = new Date(targetDate + 'T00:00:00.000Z');
    const dayEnd = new Date(targetDate + 'T23:59:59.999Z');
    const todayAttendance = await PickerAttendance.find({
      punchIn: { $gte: dayStart, $lte: dayEnd },
    }).select('userId status').lean() as any[];
    const confirmedUserIds = new Set(todayAttendance.map((a: any) => String(a.userId)));
    const noShowUserIds = new Set(
      todayAttendance.filter((a: any) => a.status === 'absent').map((a: any) => String(a.userId))
    );

    // 4. Group pickers by their selected shift for the target date
    const shiftGroups: Record<string, { shift: any; pickers: any[] }> = {};
    for (const picker of pickers) {
      const shifts: any[] = (picker.selectedShifts || []).filter((s: any) => s.date === targetDate);
      for (const s of shifts) {
        const key = s.name || s.id || 'Unknown';
        if (!shiftGroups[key]) shiftGroups[key] = { shift: s, pickers: [] };
        shiftGroups[key].pickers.push(picker);
      }
    }

    // 5. Build roster entries
    const parseHeadcount = (val: string): number => {
      const m = String(val || '').match(/\d+/);
      return m ? parseInt(m[0], 10) : 0;
    };

    const parseStartTime = (time: string): string => {
      // time format examples: "06:00 – 14:00", "14:00", "14:00-22:00"
      const m = String(time || '').match(/(\d{2}:\d{2})/);
      return m ? m[1] : time || '—';
    };

    const data: any[] = [];

    for (const [shiftName, group] of Object.entries(shiftGroups)) {
      const template = templateByName[shiftName];
      const assignedPickers = group.pickers;
      const assigned = assignedPickers.length;
      const target = template ? parseHeadcount(template.headcountTarget) : assigned;
      const confirmed = assignedPickers.filter((p: any) => confirmedUserIds.has(String(p._id))).length;
      const noShows = assignedPickers.filter((p: any) => noShowUserIds.has(String(p._id))).length;
      const gap = Math.max(0, target - assigned);

      const starts = template?.hours ? parseStartTime(template.hours) : group.shift.time || '—';
      const location = template?.scope || 'All dark stores';
      const templateStatus = template?.statusLabel || 'Active';

      // Determine shift status
      const statusLabel = gap > 2 ? 'Understaffed'
        : gap > 0 ? 'Short staffed'
        : confirmed === assigned && assigned > 0 ? 'Fully staffed'
        : 'Awaiting confirm';
      const statusTone = gap > 2 ? 'red' : gap > 0 ? 'amber' : confirmed >= assigned && assigned > 0 ? 'green' : 'amber';

      // Picker summary — include id + name so frontend can show Remove button
      const pickers = assignedPickers.map((p: any) => {
        const uid = String(p._id);
        const raw = (p.name || '').trim();
        const isGeneric = !raw || raw.toLowerCase() === 'unknown' || raw.toLowerCase() === 'automation picker';
        const phone = !p.phoneIsPlaceholder && p.phone ? String(p.phone) : null;
        const displayName = isGeneric ? (phone ?? `Picker ···${uid.slice(-4).toUpperCase()}`) : raw;
        return { id: uid, name: displayName };
      });

      data.push({
        id: `roster-${shiftName.replace(/\s+/g, '-').toLowerCase()}`,
        shift: shiftName,
        location,
        assigned: String(assigned),
        target: String(target),
        confirmed: String(confirmed),
        noShows: String(noShows),
        gap: String(gap),
        starts,
        days: template?.days || 'Mon–Sun',
        hours: template?.hours || '',
        status: { label: statusLabel, tone: statusTone },
        templateStatus,
        pickers,
        pickerNames: pickers.map((p: any) => p.name), // keep for backward compat
        tab: 'Today',
      });
    }

    // Sort: understaffed first, then by shift start time
    data.sort((a, b) => {
      if (a.status.tone === 'red' && b.status.tone !== 'red') return -1;
      if (b.status.tone === 'red' && a.status.tone !== 'red') return 1;
      return a.starts.localeCompare(b.starts);
    });

    // KPI summary
    const totalAssigned = data.reduce((s, e) => s + parseInt(e.assigned, 10), 0);
    const totalConfirmed = data.reduce((s, e) => s + parseInt(e.confirmed, 10), 0);
    const totalTarget = data.reduce((s, e) => s + parseInt(e.target, 10), 0);
    const totalGap = data.reduce((s, e) => s + parseInt(e.gap, 10), 0);
    const totalNoShows = data.reduce((s, e) => s + parseInt(e.noShows, 10), 0);
    const fillRate = totalTarget > 0 ? Math.round((totalAssigned / totalTarget) * 100) : 0;

    res.status(200).json({
      success: true,
      data: {
        entries: data,
        kpis: {
          rosteredToday: totalAssigned,
          confirmed: totalConfirmed,
          unfilled: totalGap,
          noShows: totalNoShows,
          swapRequests: 0,
          fillRate,
        },
      },
    });
  } catch (error) {
    next(error);
  }
}

// ─── Roster: available pickers for a shift ────────────────────────────────────

export async function listAvailablePickersForShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const shiftName = String(req.query.shift || '');

    // Fix: include both ACTIVE and active (case variants in DB)
    const pickers = await PickerUser.find({ status: { $in: ['ACTIVE', 'active'] } })
      .select('_id name phone phoneIsPlaceholder selectedShifts currentLocationId')
      .lean() as any[];

    const data: any[] = [];

    for (const p of pickers) {
      const uid = String(p._id);
      const raw = (p.name || '').trim();
      const isGeneric = !raw || raw.toLowerCase() === 'unknown' || raw.toLowerCase() === 'automation picker';
      const phone = !p.phoneIsPlaceholder && p.phone ? String(p.phone) : null;
      const displayName = raw && !isGeneric ? raw : (phone ?? `Picker ···${uid.slice(-4).toUpperCase()}`);

      const assignedShifts: string[] = (p.selectedShifts || []).map((s: any) => s.name);
      const alreadyAssignedToThisShift = shiftName ? assignedShifts.includes(shiftName) : false;
      // If assigned to a different shift, note the shift name so admin can move them
      const currentShift = assignedShifts.find((s) => s !== shiftName) ?? null;

      data.push({
        id: uid,
        name: displayName,
        phone: phone || null,
        location: p.currentLocationId ? String(p.currentLocationId) : '—',
        alreadyAssigned: alreadyAssignedToThisShift,
        currentShift,
      });
    }

    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

// ─── Roster: assign picker to shift ──────────────────────────────────────────

export async function assignPickerToShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, shiftName, shiftTime, rosterDate } = req.body as { pickerId: string; shiftName: string; shiftTime?: string; rosterDate?: string };
    if (!pickerId || !shiftName) {
      res.status(400).json({ success: false, message: 'pickerId and shiftName are required' });
      return;
    }

    const picker = await PickerUser.findById(pickerId).lean() as any;
    if (!picker) { res.status(404).json({ success: false, message: 'Picker not found' }); return; }
    if (!['ACTIVE', 'active'].includes(picker.status)) {
      res.status(400).json({ success: false, message: 'Only ACTIVE pickers can be rostered' });
      return;
    }

    // Check if already assigned to this shift on this date
    const existing = (picker.selectedShifts || []).some(
      (s: any) => s.name === shiftName && (!rosterDate || s.date === rosterDate)
    );
    if (existing) {
      res.status(409).json({ success: false, message: 'Picker already assigned to this shift' });
      return;
    }

    const shiftEntry = {
      id: shiftName.toLowerCase().replace(/\s+/g, '-'),
      name: shiftName,
      time: shiftTime || '',
      date: rosterDate || (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; })(),
    };
    await PickerUser.findByIdAndUpdate(pickerId, { $push: { selectedShifts: shiftEntry } });

    logAdminAction(pickerId, 'SHIFT_ASSIGNED', { shiftName, rosterDate: shiftEntry.date }, req);
    res.status(200).json({ success: true, data: { pickerId, shiftName }, message: 'Picker assigned to shift' });
  } catch (error) {
    next(error);
  }
}

// ─── Roster: remove picker from shift ────────────────────────────────────────

export async function removePickerFromShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, shiftName } = req.body as { pickerId: string; shiftName: string };
    if (!pickerId || !shiftName) {
      res.status(400).json({ success: false, message: 'pickerId and shiftName are required' });
      return;
    }

    await PickerUser.findByIdAndUpdate(pickerId, { $pull: { selectedShifts: { name: shiftName } } });
    logAdminAction(pickerId, 'SHIFT_REMOVED', { shiftName }, req);
    res.status(200).json({ success: true, data: { pickerId, shiftName }, message: 'Picker removed from shift' });
  } catch (error) {
    next(error);
  }
}
