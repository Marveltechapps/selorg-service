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
import { formatInr } from '../picker/picker.pay';
import { computeForWorkers, currentMonthKey } from '../payroll/workforce-payroll.service';
import { ensurePublicIds, workforcePublicPrefix } from '../../utils/publicUserId';
import { assertDarkStoreAccess, darkStoreStaffFilter } from './staff-scope';
import { PickerOnboardingApplication } from '../picker/picker.rider.models';
import { isRiderOnboarding } from './rider-master-data.controller';
import { getAdminPickerActivity, punchOutApp } from '../picker/picker.app.service';
import { HHDOrder, HHDUser } from '../hhd/hhd.models';
import { auditAdminAction } from './admin-audit';
import type { WorkforceStatusInput } from './admin-people.validation';
import { allowanceSecondsOf } from '../picker/picker.break.service';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { assertChecksPassed, DECISION_COPY, logApproval, notifyWorker, openApprovalChecks, parseOrThrow } from './worker-approval.service';
import { approveWorkerSchema, rejectWorkerSchema, requestWorkerInfoSchema, workerIdParamsSchema } from './worker-approval.validation';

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
    reviewer: p.assignedReviewer?.name ?? '—',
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
    const pickerId = req.params.id;
    const { hhdUserId } = req.body as { hhdUserId?: string | null };
    if (!mongoose.isValidObjectId(pickerId)) {
      return next(new AppError('Invalid picker id', 400, 'BAD_REQUEST'));
    }
    if (!hhdUserId || !mongoose.isValidObjectId(hhdUserId)) {
      return next(new AppError('hhdUserId must be a valid ObjectId', 400, 'VALIDATION_ERROR'));
    }

    const picker = await PickerUser.findById(pickerId).select('workforceRole currentLocationId hhdUserId name').lean() as {
      workforceRole?: string;
      currentLocationId?: string;
      hhdUserId?: unknown;
      name?: string;
    } | null;
    if (!picker || picker.workforceRole === 'rider') {
      return next(new AppError('Picker not found', 404, 'NOT_FOUND'));
    }
    await assertDarkStoreAccess(req, picker.currentLocationId);

    const hhd = await HHDUser.findById(hhdUserId).select('name mobile isActive').lean() as {
      name?: string;
      mobile?: string;
      isActive?: boolean;
    } | null;
    if (!hhd) {
      return next(new AppError('HSD operator not found', 404, 'NOT_FOUND'));
    }
    if (hhd.isActive === false) {
      return next(new AppError('HSD operator account is inactive', 409, 'USER_INACTIVE'));
    }

    const conflict = await PickerUser.findOne({
      _id: { $ne: pickerId },
      hhdUserId: new mongoose.Types.ObjectId(hhdUserId),
    })
      .select('_id name')
      .lean() as { _id: unknown; name?: string } | null;
    if (conflict) {
      return next(
        new AppError(
          `This HSD operator is already linked to ${conflict.name || 'another picker'}`,
          409,
          'HHD_ALREADY_LINKED',
        ),
      );
    }

    const updated = await PickerUser.findByIdAndUpdate(
      pickerId,
      { $set: { hhdUserId: new mongoose.Types.ObjectId(hhdUserId) } },
      { new: true },
    ).select('_id hhdUserId').lean();
    if (!updated) {
      return next(new AppError('Picker not found', 404, 'NOT_FOUND'));
    }

    logAdminAction(pickerId, 'HHD_LINKED', { hhdUserId, previousHhdUserId: picker.hhdUserId ? String(picker.hhdUserId) : null }, req);
    res.status(200).json(
      ResponseFormatter.success(
        {
          pickerId,
          hhdUserId,
          hhdName: hhd.name || null,
          hhdMobile: hhd.mobile || null,
        },
        'HHD linked',
      ),
    );
  } catch (error) {
    next(error);
  }
}

export async function unlinkPickerHhd(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = req.params.id;
    if (!mongoose.isValidObjectId(pickerId)) {
      return next(new AppError('Invalid picker id', 400, 'BAD_REQUEST'));
    }
    const picker = await PickerUser.findById(pickerId).select('workforceRole currentLocationId hhdUserId').lean() as {
      workforceRole?: string;
      currentLocationId?: string;
      hhdUserId?: unknown;
    } | null;
    if (!picker || picker.workforceRole === 'rider') {
      return next(new AppError('Picker not found', 404, 'NOT_FOUND'));
    }
    await assertDarkStoreAccess(req, picker.currentLocationId);
    await PickerUser.findByIdAndUpdate(pickerId, { $unset: { hhdUserId: 1 } });
    logAdminAction(pickerId, 'HHD_UNLINKED', { previousHhdUserId: picker.hhdUserId ? String(picker.hhdUserId) : null }, req);
    res.status(200).json(ResponseFormatter.success({ pickerId, hhdUserId: null }, 'HHD unlinked'));
  } catch (error) {
    next(error);
  }
}

/** Active HSD operators available to link to a picker (excludes operators already linked elsewhere). */
export async function listLinkableHhdOperators(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = String(req.query.q || '').trim();
    const forPickerId = String(req.query.forPickerId || '').trim();

    let keepHhdId = '';
    if (forPickerId && mongoose.isValidObjectId(forPickerId)) {
      const current = await PickerUser.findById(forPickerId).select('hhdUserId').lean() as { hhdUserId?: unknown } | null;
      if (current?.hhdUserId) keepHhdId = String(current.hhdUserId);
    }

    const linked = await PickerUser.find({ hhdUserId: { $ne: null } }).select('hhdUserId').lean();
    const taken = new Set(
      linked
        .map((row) => (row.hhdUserId ? String(row.hhdUserId) : ''))
        .filter((id) => id && id !== keepHhdId),
    );

    const filter: Record<string, unknown> = { isActive: { $ne: false } };
    if (q) {
      const digits = q.replace(/\D/g, '').slice(-10);
      filter.$or = [
        { name: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
        ...(digits.length >= 4 ? [{ mobile: { $regex: `${digits}$` } }] : []),
      ];
    }

    const operators = await HHDUser.find(filter)
      .select('name mobile role deviceId lastLogin')
      .sort({ name: 1 })
      .limit(50)
      .lean();

    const data = operators
      .filter((op) => !taken.has(String(op._id)))
      .map((op) => ({
        id: String(op._id),
        name: op.name || 'HSD operator',
        mobile: op.mobile || '',
        role: op.role || 'picker',
        deviceId: op.deviceId || null,
        lastLogin: op.lastLogin || null,
      }));

    res.status(200).json(ResponseFormatter.success(data));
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
    const hhdUserId = picker.hhdUserId ? String(picker.hhdUserId) : null;
    let hhdLink: { id: string; name: string; mobile: string } | null = null;
    if (hhdUserId) {
      const hhd = await HHDUser.findById(hhdUserId).select('name mobile').lean() as { name?: string; mobile?: string } | null;
      if (hhd) {
        hhdLink = { id: hhdUserId, name: hhd.name || 'HSD operator', mobile: hhd.mobile || '' };
      }
    }
    res.status(200).json({
      success: true,
      data: {
        ...shaped,
        hhdUserId,
        hhdLink,
        faceImageUrl: picker.faceImageUrl || null,
        faceVerificationStatus: picker.faceVerificationStatus || 'pending',
        documents,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function listLocationReviews(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const scope = await darkStoreStaffFilter(req, ['warehouseKey']);
    const role = req.query.role === 'rider' || req.query.role === 'picker' ? req.query.role : undefined;
    const filter: Record<string, unknown> = { locationReviewStatus: 'pending_review', ...(scope || {}) };
    const rows = await PickerAttendance.find(filter).sort({ punchIn: -1 }).limit(50).lean();
    const userIds = [...new Set(rows.map((row) => String(row.userId || '')).filter((id) => mongoose.isValidObjectId(id)))];
    const users = await PickerUser.find({ _id: { $in: userIds } })
      .select('name phone workforceRole uniqueId')
      .lean() as Array<{ _id: unknown; name?: string; phone?: string; workforceRole?: string; uniqueId?: string }>;
    const byId = new Map(users.map((user) => [String(user._id), user]));
    const items = rows.flatMap((row) => {
      const user = byId.get(String(row.userId));
      const workerRole = user?.workforceRole === 'rider' ? 'rider' : 'picker';
      if (role && workerRole !== role) return [];
      return [{
        id: String(row._id),
        pickerId: String(row.userId),
        name: user?.name || 'Worker',
        uniqueId: user?.uniqueId || '',
        phone: user?.phone || '',
        role: workerRole,
        punchIn: row.punchIn ? new Date(row.punchIn).toISOString() : null,
        warehouseKey: row.warehouseKey || '',
        locationSource: row.locationSource || '',
        locationAccuracyM: row.locationAccuracyM ?? null,
      }];
    });
    res.status(200).json({ success: true, data: items });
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

const HHD_ACTIVE_PICK = ['received', 'bag_scanned', 'picking'];

/** PATCH /admin/picker/pickers/:id/status — suspend (reason required) or reactivate a picker account. */
export async function updatePickerStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = parseOrThrow(workerIdParamsSchema, req.params);
    const { status, note } = req.body as WorkforceStatusInput;
    const existing = await PickerUser.findOne({ _id: id, workforceRole: { $ne: 'rider' } })
      .select('currentLocationId status isOnline hhdUserId rejectedReason')
      .lean() as { currentLocationId?: string; status?: string; isOnline?: boolean; hhdUserId?: unknown; rejectedReason?: string } | null;
    if (!existing) throw AppError.notFound('Picker', id);
    await assertDarkStoreAccess(req, existing.currentLocationId);

    const from = String(existing.status || 'PENDING');
    if (['PENDING', 'UNDER_REVIEW', 'DOCS_REQUIRED', 'REJECTED'].includes(from)) {
      throw AppError.badRequest('Use Approve or Reject on Picker Approvals to decide an application');
    }
    if (from === status) {
      throw AppError.conflict(`Picker is already ${status === 'ACTIVE' ? 'active' : 'suspended'}`, 'STATUS_UNCHANGED');
    }

    if (status === 'SUSPENDED' && existing.hhdUserId) {
      const picking = await HHDOrder.exists({ userId: existing.hhdUserId, status: { $in: HHD_ACTIVE_PICK } });
      if (picking) throw AppError.conflict('Picker has an order in picking. Reassign or finish it before suspending.', 'ACTIVE_PICK_IN_PROGRESS');
    }

    const $set: Record<string, unknown> = status === 'ACTIVE'
      ? { status, rejectedReason: null }
      : { status, rejectedReason: note, isOnline: false, onlineSince: null, onBreak: false };
    const claimed = await PickerUser.findOneAndUpdate({ _id: id, status: from }, { $set }, { new: true }).lean();
    if (!claimed) throw AppError.conflict('Picker status changed meanwhile. Refresh and try again.', 'STATUS_CHANGED');

    let endedSession = false;
    if (status === 'SUSPENDED' && (await PickerAttendance.exists({ userId: id, punchOut: null }))) {
      await punchOutApp(id, {}).then(() => { endedSession = true; }).catch(() => { /* already closed */ });
    }

    logAdminAction(id, `STATUS_${status}`, { from, note: note ?? null }, req);
    await auditAdminAction(req, {
      module: 'picker-dir',
      action: status === 'SUSPENDED' ? 'picker_suspend' : 'picker_reactivate',
      entityType: 'Picker',
      entityId: id,
      severity: status === 'SUSPENDED' ? 'warning' : 'info',
      details: {
        changes: { status: { from, to: status } },
        reason: note ?? null,
        forcedOffline: status === 'SUSPENDED' && Boolean(existing.isOnline),
        endedSession,
      },
    });

    const fresh = await PickerUser.findById(id).lean();
    res.status(200).json({ success: true, data: toPickerShape(fresh ?? claimed), message: status === 'ACTIVE' ? 'Picker reactivated' : 'Picker suspended' });
  } catch (error) {
    next(error);
  }
}

const DECIDED_PICKER_STATUSES = ['ACTIVE', 'REJECTED'];

/** Loads an undecided picker application the caller may act on. */
async function loadOpenPicker(req: Request) {
  const { id } = parseOrThrow(workerIdParamsSchema, req.params);
  const picker = await PickerUser.findById(id).select('status currentLocationId faceVerificationStatus workforceRole').lean() as any;
  if (!picker || picker.workforceRole === 'rider') throw AppError.notFound('Picker application', id);
  await assertDarkStoreAccess(req, picker.currentLocationId);
  if (DECIDED_PICKER_STATUSES.includes(picker.status)) {
    throw AppError.conflict(`This application is already ${picker.status === 'ACTIVE' ? 'approved' : 'rejected'}`);
  }
  return { id, picker };
}

async function claimPicker(id: string, set: Record<string, unknown>, unset?: Record<string, 1>) {
  const updated = await PickerUser.findOneAndUpdate(
    { _id: id, status: { $nin: DECIDED_PICKER_STATUSES } },
    { $set: set, ...(unset ? { $unset: unset } : {}) },
    { new: true },
  ).lean();
  if (!updated) throw AppError.conflict('This application was already decided. Refresh to see its status.');
  return updated;
}

export async function approvePickerApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { note } = parseOrThrow(approveWorkerSchema, req.body ?? {});
    const { id, picker } = await loadOpenPicker(req);
    assertChecksPassed(await openApprovalChecks({ userId: id, faceStatus: picker.faceVerificationStatus }));
    const adminId = req.user?.userId;
    const updated = await claimPicker(
      id,
      { status: 'ACTIVE', approvedAt: new Date(), ...(adminId && mongoose.isValidObjectId(adminId) ? { approvedBy: adminId } : {}) },
      { infoRequest: 1 },
    );
    await PickerOnboardingApplication.updateMany({ pickerId: id, status: { $nin: ['approved', 'rejected'] } }, { $set: { status: 'approved', approvedAt: new Date() } });
    notifyWorker(id, { ...DECISION_COPY.approved, data: { applicationId: id } });
    await logApproval(req, 'picker', 'picker_approve', id, id, { from: picker.status, to: 'ACTIVE', note: note ?? null });
    res.status(200).json({ success: true, data: toApprovalShape(updated), message: 'Picker approved' });
  } catch (error) {
    next(error);
  }
}

export async function rejectPickerApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason } = parseOrThrow(rejectWorkerSchema, req.body ?? {});
    const { id, picker } = await loadOpenPicker(req);
    const updated = await claimPicker(id, { status: 'REJECTED', rejectedReason: reason, rejectedAt: new Date() });
    await PickerOnboardingApplication.updateMany({ pickerId: id, status: { $nin: ['approved', 'rejected'] } }, { $set: { status: 'rejected', rejectedAt: new Date(), rejectedReason: reason } });
    notifyWorker(id, { ...DECISION_COPY.rejected(reason), data: { applicationId: id } });
    await logApproval(req, 'picker', 'picker_reject', id, id, { from: picker.status, to: 'REJECTED', reason }, 'warning');
    res.status(200).json({ success: true, data: toApprovalShape(updated), message: 'Picker rejected' });
  } catch (error) {
    next(error);
  }
}

export async function requestPickerInformation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { items, message } = parseOrThrow(requestWorkerInfoSchema, req.body ?? {});
    const { id, picker } = await loadOpenPicker(req);
    const updated = await claimPicker(id, {
      status: 'DOCS_REQUIRED',
      infoRequest: { items, message: message ?? '', requestedAt: new Date() },
    });
    notifyWorker(id, {
      type: 'docs_required',
      title: 'Documents Required',
      body: message ? `Please re-upload: ${items.join(', ')}. ${message}` : `Please re-upload: ${items.join(', ')} to continue your application.`,
      data: { applicationId: id, items },
    });
    await logApproval(req, 'picker', 'picker_docs_required', id, id, { from: picker.status, to: 'DOCS_REQUIRED', items, message: message ?? null });
    res.status(200).json({ success: true, data: toApprovalShape(updated), message: 'Information requested' });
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
    // Only active dashboard users authorised to review picker documents for this store.
    const { listAuthorizedReviewers } = await import('./document-reviewers.service');
    const data = await listAuthorizedReviewers('picker-approvals', picker.currentLocationId);
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

/** PATCH /admin/picker/pickers/:id/reviewer { reviewerId } — assigns the document reviewer. */
export async function assignPickerReviewer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id, picker } = await loadOpenPicker(req);
    const { resolveAssignedReviewer } = await import('./document-reviewers.service');
    const reviewer = await resolveAssignedReviewer('picker-approvals', String(req.body?.reviewerId || ''), picker.currentLocationId, {
      id: req.user?.userId,
      name: req.user?.name || req.user?.email || null,
    });
    const updated = await PickerUser.findByIdAndUpdate(id, { $set: { assignedReviewer: reviewer } }, { new: true }).lean();
    logAdminAction(id, 'REVIEWER_ASSIGNED', { reviewerId: reviewer.id, reviewerName: reviewer.name }, req);
    res.status(200).json({ success: true, data: toApprovalShape(updated) });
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
    // Active picker accounts only — riders have their own earnings view (/admin/riders/earnings).
    const pickers = await PickerUser.find({ status: { $in: ['ACTIVE', 'active'] }, workforceRole: { $ne: 'rider' } })
      .select('_id name phone phoneIsPlaceholder currentLocationId totalTrips workforceRole employment')
      .lean() as any[];

    if (pickers.length === 0) {
      return res.status(200).json({ success: true, data: [], total: 0 }) as any;
    }

    const pickerIds = pickers.map((p: any) => p._id);

    // "This month" rows come from the backend payroll engine (attendance-based
    // salary, OT, deductions, approval/credit state) — one source of truth.
    const month = currentMonthKey();
    const asWorker = (p: any) => ({ _id: p._id, name: p.name, phone: p.phone, phoneIsPlaceholder: p.phoneIsPlaceholder, currentLocationId: p.currentLocationId, employment: p.employment });
    const [withdrawals, pickerPay] = await Promise.all([
      PickerWithdrawalRequest.find({ userId: { $in: pickerIds } })
        .sort({ createdAt: -1 }).lean() as any,
      computeForWorkers(pickers.map(asWorker), 'picker', month),
    ]);
    const payByUser = new Map(pickerPay.map((row) => [row.userId, row]));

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
      const pay = payByUser.get(uid);

      // Build display name: use stored name, fall back to phone, then ID suffix
      const rawName = (p.name || '').trim();
      const phoneDisplay = !p.phoneIsPlaceholder && p.phone ? String(p.phone) : null;
      const displayName = rawName || phoneDisplay || `Picker ···${uid.slice(-4).toUpperCase()}`;
      // Secondary line: show phone when name is available so rows with same name are distinguishable
      const personLine = (rawName && phoneDisplay) ? phoneDisplay : null;

      if (pay) {
        const statusLabel = pay.status === 'credited' ? 'Credited' : pay.status === 'approved' ? (pay.needsReapproval ? 'Re-approve' : 'Approved') : 'Draft';
        data.push({
          id: `${uid}-month`,
          kind: 'picker',
          ref: `ERN-${uid.slice(-6).toUpperCase()}`,
          person: displayName,
          personLine,
          metrics: [
            { label: 'Salary', value: formatInr(pay.salary) },
            { label: 'Eligible days', value: `${pay.earnedDays}/${pay.eligibleDays}` },
            { label: 'Base earned', value: formatInr(pay.baseEarned) },
            { label: 'OT hours', value: `${pay.otHours} h` },
            { label: 'OT pay', value: formatInr(pay.otEarned) },
            { label: 'Deductions', value: formatInr(pay.deductions + pay.attendanceDeduction) },
            { label: 'Payable', value: formatInr(pay.payable) },
            { label: 'Orders', value: String(orders) },
            { label: 'Store', value: store },
          ],
          net: formatInr(pay.earned),
          status: { label: statusLabel, tone: pay.status === 'credited' ? 'green' : pay.status === 'approved' ? 'blue' : 'amber' },
          tab: 'This month',
        });
      }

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
        status: {
          label: a.locationReviewStatus === 'pending_review' ? 'Location review' : statusVal,
          tone: a.locationReviewStatus === 'pending_review' ? 'amber' : tone,
        },
        locationReviewStatus: a.locationReviewStatus || null,
        locationSource: a.locationSource || null,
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

