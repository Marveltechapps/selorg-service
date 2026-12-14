import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { RiderApplication } from '../rider/rider.models';
import { PickerUser, PickerDocument, PickerActionLog, PickerNotification, PickerAttendance, PickerWorkLocation } from '../picker/picker.models';
import { Store } from '../store/store.model';
import { PickerOnboardingApplication, PickerPushToken, PickerLocationPing } from '../picker/picker.rider.models';
import { Order } from '../orders/order.model';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { sendToTokens } from '../../services/fcm.service';
import { getIO } from '../../services/realtime.service';
import { ensurePublicIds } from '../../utils/publicUserId';
import { assertDarkStoreAccess, darkStoreStaffFilter } from './staff-scope';
import { collectHubKeys, summarizeHubChange } from '../picker/hub-change.service';
import { assertChecksPassed, DECISION_COPY, logApproval, notifyWorker, openApprovalChecks, parseOrThrow } from './worker-approval.service';
import {
  approveWorkerSchema,
  rejectWorkerSchema,
  requestWorkerInfoSchema,
  riderStatusSchema,
  type RiderStatusInput,
} from './worker-approval.validation';

const SLA_HOURS = 48;
const FINAL_STATUSES = ['approved', 'rejected'];

function assertOpenApplication(status: unknown): void {
  if (FINAL_STATUSES.includes(String(status))) throw AppError.conflict(`This application is already ${status}`);
}

async function afterRiderDecision(
  req: Request,
  applicationId: string,
  userId: mongoose.Types.ObjectId | string | undefined,
  from: string,
  to: string,
  note?: string,
): Promise<void> {
  if (to === 'approved') notifyWorker(userId, { ...DECISION_COPY.approved, data: { applicationId } });
  if (to === 'rejected') notifyWorker(userId, { ...DECISION_COPY.rejected(note ?? ''), data: { applicationId } });
  const action = { approved: 'rider_approve', rejected: 'rider_reject', under_review: 'rider_review', docs_required: 'rider_docs_required' }[to] ?? `rider_${to}`;
  await logApproval(req, 'rider', action, applicationId, userId, { from, to, note: note ?? null }, to === 'rejected' ? 'warning' : undefined);
}

function isSlaBreached(createdAt: Date, status: string): boolean {
  if (status === 'approved' || status === 'rejected') return false;
  return Date.now() - new Date(createdAt).getTime() > SLA_HOURS * 60 * 60 * 1000;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toApprovalShape(doc: any) {
  const rawStatus = String(doc.status || 'pending');
  const effectiveStatus =
    isSlaBreached(doc.createdAt, rawStatus) && rawStatus !== 'approved' && rawStatus !== 'rejected'
      ? 'sla_breached'
      : rawStatus;

  const statusMap: Record<string, { label: string; tone: string }> = {
    pending:       { label: 'Unassigned',          tone: 'grey' },
    under_review:  { label: 'Under review',         tone: 'amber' },
    vehicle_check: { label: 'Vehicle check',         tone: 'amber' },
    docs_required: { label: 'Documents required',    tone: 'red' },
    sla_breached:  { label: 'SLA breached',          tone: 'red' },
    approved:      { label: 'Approved',              tone: 'green' },
    rejected:      { label: 'Rejected',              tone: 'grey' },
  };

  return {
    id:           String(doc._id),
    applicant:    doc.name ?? 'Unknown',
    applied:      doc.createdAt ? new Date(doc.createdAt).toISOString() : new Date().toISOString(),
    location:     doc.zone ?? '—',
    verification: doc.kycStatus ?? 'Pending',
    detail:       doc.vehicleStatus ?? 'Pending',
    reviewer:     doc.reviewer ?? '—',
    status:       statusMap[effectiveStatus] ?? { label: effectiveStatus, tone: 'grey' },
    notes:        Array.isArray(doc.notes) ? doc.notes : [],
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toDirectoryShape(p: any, hubNames: Map<string, string> = new Map()) {
  const statusStr = String(p.status || 'PENDING').toUpperCase();
  const isOnline = Boolean(p.isOnline);
  const tone =
    statusStr === 'ACTIVE'    ? 'green'
    : statusStr === 'SUSPENDED' || statusStr === 'BLOCKED' || statusStr === 'REJECTED' ? 'red'
    : statusStr === 'PENDING' ? 'amber'
    : 'grey';
  const tab =
    statusStr === 'SUSPENDED' || statusStr === 'BLOCKED' ? 'Suspended'
    : statusStr === 'ACTIVE'
      ? (p.activeOrderId ? 'On delivery' : 'Available')
    : 'Offline'; // PENDING / INACTIVE / UNDER_REVIEW / REJECTED all map to Offline

  const rated = (p.onTimeDeliveries || 0) + (p.lateDeliveries || 0);
  const onTimePct = rated === 0 ? '—' : `${Math.round(((p.onTimeDeliveries || 0) / rated) * 100)}%`;
  const rating =
    (p.ratingCount || 0) >= 5
      ? `${(Math.round((p.ratingSum / p.ratingCount) * 10) / 10).toFixed(1)} ★`
      : '—';

  return {
    id: String(p._id),
    uniqueId: p.uniqueId || '',
    kind: 'rider',
    name: p.name || 'Unknown',
    locationLabel: 'Zone',
    location: (p.currentLocationId && hubNames.get(String(p.currentLocationId))) || (p.currentLocationId ? String(p.currentLocationId) : (p.zone || '—')),
    contactLabel: 'Phone',
    contact: p.phoneIsPlaceholder ? '—' : (p.phone || '—'),
    vehicle: p.vehicleRegistrationNumber
      ? `${p.vehicleType || 'bike'} · ${p.vehicleRegistrationNumber}`
      : (p.vehicleType || '—'),
    stats: [
      { label: 'Deliveries', value: String(p.totalTrips || 0) },
      { label: 'On-time',    value: onTimePct },
      { label: 'Rating',     value: rating },
    ],
    status: { label: statusStr, tone },
    tab,
    isOnline,
    onlineSince: isOnline && p.onlineSince ? new Date(p.onlineSince).toISOString() : null,
    hubChange: summarizeHubChange(p, hubNames),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function approvedAppToDirectoryShape(doc: any) {
  return {
    id: String(doc._id),
    uniqueId: doc.uniqueId || '',
    kind: 'rider',
    name: doc.name || 'Unknown',
    locationLabel: 'Zone',
    location: doc.zone || '—',
    contactLabel: 'Phone',
    contact: doc.phone || '—',
    vehicle: '—',
    stats: [
      { label: 'Deliveries', value: '0' },
      { label: 'On-time',    value: '—' },
      { label: 'Rating',     value: '—' },
    ],
    status: { label: 'ACTIVE', tone: 'green' },
    tab: 'Available',
    isOnline: false,
    onlineSince: null,
  };
}

/** GET /api/v1/admin/riders — Rider Directory (active workforce + approved applications) */
export async function listRiders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const scoped = await darkStoreStaffFilter(req, ['currentLocationId']);
    const riderFilter: Record<string, unknown> = { workforceRole: 'rider', ...(scoped ?? {}) };
    const pickerUsers = await PickerUser.find(riderFilter).sort({ createdAt: -1 }).limit(500).lean();
    await ensurePublicIds(PickerUser, pickerUsers, () => 'RDR');
    const locationIds = [...new Set(pickerUsers.flatMap((p: any) => [
      String(p.currentLocationId || ''),
      ...collectHubKeys(p),
    ]).filter(Boolean))];
    const locationObjectIds = locationIds.filter((id) => mongoose.isValidObjectId(id));
    const [hubDocs, storeDocs] = await Promise.all([
      locationIds.length
        ? PickerWorkLocation.find({
            $or: [
              { warehouseKey: { $in: locationIds } },
              ...(locationObjectIds.length ? [{ _id: { $in: locationObjectIds } }] : []),
            ],
          }).select('warehouseKey name').lean()
        : [],
      locationObjectIds.length ? Store.find({ _id: { $in: locationObjectIds } }).select('name code').lean() : [],
    ]);
    const hubNames = new Map<string, string>();
    for (const h of hubDocs as Array<{ _id?: unknown; warehouseKey?: string; name?: string }>) {
      if (h.warehouseKey && h.name) hubNames.set(String(h.warehouseKey), h.name);
      if (h._id && h.name) hubNames.set(String(h._id), h.name);
    }
    for (const s of storeDocs as Array<{ _id?: unknown; name?: string; code?: string }>) {
      const label = s.name || s.code;
      if (s._id && label) hubNames.set(String(s._id), label);
    }
    const pickerIds = new Set(pickerUsers.map((p: any) => String(p._id)));

    // Approved applications not yet promoted to PickerUser
    const appFilter: Record<string, unknown> = { status: 'approved' };
    if (scoped) {
      const hub = (scoped.$or as Array<Record<string, unknown>> | undefined)?.find((clause) => clause.currentLocationId);
      appFilter.hubKey = hub?.currentLocationId ?? { $in: [] };
    }
    const approvedApps = await RiderApplication.find(appFilter).sort({ approvedAt: -1 }).lean() as any[];
    await ensurePublicIds(RiderApplication, approvedApps, () => 'RDR');
    const appRows = approvedApps
      .filter((a: any) => !pickerIds.has(String(a._id))) // avoid duplicates
      .map(approvedAppToDirectoryShape);

    const data = [...pickerUsers.map((p) => toDirectoryShape(p, hubNames)), ...appRows];
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

async function getKycStatus(pickerId: mongoose.Types.ObjectId | string): Promise<string> {
  const counts = await PickerDocument.aggregate([
    { $match: { userId: new mongoose.Types.ObjectId(String(pickerId)), supersededBy: null } },
    { $group: { _id: null, total: { $sum: 1 }, approved: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] } } } },
  ]);
  const row = counts[0];
  if (!row || row.total === 0) return 'Pending';
  return row.total === row.approved ? 'Verified' : 'Pending';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pickerAppToApprovalShape(app: any, user: any, kycStatus?: string): ReturnType<typeof toApprovalShape> {
  // The account is the source of truth: a rider activated or rejected elsewhere
  // must never show as still awaiting approval.
  const accountStatus = String(user?.status || '').toUpperCase();
  const rawStatus = accountStatus === 'ACTIVE' ? 'approved' : accountStatus === 'REJECTED' ? 'rejected' : String(app.status || 'pending');
  const effectiveStatus =
    isSlaBreached(app.createdAt, rawStatus) && rawStatus !== 'approved' && rawStatus !== 'rejected'
      ? 'sla_breached'
      : rawStatus;

  const statusMap: Record<string, { label: string; tone: string }> = {
    pending:       { label: 'Unassigned',        tone: 'grey' },
    submitted:     { label: 'Unassigned',        tone: 'grey' },
    draft:         { label: 'Unassigned',        tone: 'grey' },
    under_review:  { label: 'Under review',       tone: 'amber' },
    docs_required: { label: 'Documents required', tone: 'red' },
    sla_breached:  { label: 'SLA breached',       tone: 'red' },
    approved:      { label: 'Approved',           tone: 'green' },
    rejected:      { label: 'Rejected',           tone: 'grey' },
  };

  return {
    id:           String(app._id),
    applicant:    user?.name ?? 'Unknown',
    applied:      app.submittedAt ? new Date(app.submittedAt).toISOString() : new Date(app.createdAt).toISOString(),
    location:     app.hubKey ?? user?.currentLocationId ?? '—',
    verification: kycStatus ?? app.kycStatus ?? 'Pending',
    detail:       app.vehicleCheckStatus === 'approved' ? 'Verified' : (
                    user?.vehicleRegistrationNumber
                      ? `${user.vehicleType ?? 'bike'} · ${user.vehicleRegistrationNumber}`
                      : 'Pending'
                  ),
    reviewer:     app.assignedReviewer?.name ?? '—',
    status:       statusMap[effectiveStatus] ?? { label: effectiveStatus, tone: 'grey' },
    notes:        [],
  };
}

/** Rider onboarding uses vehicle/personal/hub. Picker onboarding uses profile/kyc/face. */
export function isRiderOnboarding(app: { stepsAtSubmission?: Record<string, boolean> } | null | undefined, user?: { workforceRole?: string | null }): boolean {
  if (user?.workforceRole === 'rider') return true;
  const steps = app?.stepsAtSubmission || {};
  const riderFlow = Boolean(steps.vehicle || steps.personal || steps.hub);
  const pickerFlow = Boolean(steps.profile || steps.kyc || steps.face || steps.bank || steps.work);
  return riderFlow && !pickerFlow;
}

/** GET /api/v1/admin/rider-applications — Rider Approval queue */
export async function listRiderApplications(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const [legacyDocs, onboardingApps] = await Promise.all([
      RiderApplication.find().sort({ createdAt: -1 }).lean(),
      PickerOnboardingApplication.find({ status: { $nin: ['cancelled'] } }).sort({ createdAt: -1 }).lean(),
    ]);

    const applicantIds = onboardingApps.map((app: any) => app.pickerId).filter(Boolean);
    const users = applicantIds.length
      ? await PickerUser.find({ _id: { $in: applicantIds } })
          .select('_id name phone vehicleType vehicleRegistrationNumber currentLocationId workforceRole')
          .lean()
      : [];
    const userMap = new Map(users.map((user: any) => [String(user._id), user]));
    const pickerApps = onboardingApps.filter((app: any) => isRiderOnboarding(app, userMap.get(String(app.pickerId))));

    const mistaggedIds = pickerApps
      .map((app: any) => userMap.get(String(app.pickerId)))
      .filter((user: any) => user && user.workforceRole !== 'rider')
      .map((user: any) => user._id);
    if (mistaggedIds.length > 0) {
      await PickerUser.updateMany({ _id: { $in: mistaggedIds } }, { $set: { workforceRole: 'rider' } });
    }

    const riderUserIds = pickerApps.map((app: any) => app.pickerId).filter(Boolean);
    const kycCounts = riderUserIds.length
      ? await PickerDocument.aggregate([
          { $match: { userId: { $in: riderUserIds }, supersededBy: null } },
          { $group: {
            _id: '$userId',
            total: { $sum: 1 },
            approved: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] } },
          }},
        ])
      : [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kycMap = new Map<string, string>((kycCounts as any[]).map((d: any) => [
      String(d._id),
      d.total > 0 && d.total === d.approved ? 'Verified' : 'Pending',
    ]));

    const legacyIds = new Set(legacyDocs.map((d: any) => String(d._id)));

    const pickerRows = pickerApps
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((a: any) => !legacyIds.has(String(a._id)))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((a: any) => pickerAppToApprovalShape(a, userMap.get(String(a.pickerId)), kycMap.get(String(a.pickerId))));

    const data = [...legacyDocs.map(toApprovalShape), ...pickerRows];
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

function addressLine(address?: { line1?: string; city?: string; pincode?: string } | null): string {
  if (!address) return '—';
  const parts = [address.line1, address.city, address.pincode].map((part) => String(part || '').trim()).filter(Boolean);
  return parts.join(', ') || '—';
}

function minutesBetween(start?: Date | string | null, end?: Date | string | null): number {
  if (!start) return 0;
  const from = new Date(start).getTime();
  const to = end ? new Date(end).getTime() : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0;
  return Math.round((to - from) / 60000);
}

function inr(amount: unknown): string {
  return `₹${Math.round(Number(amount) || 0).toLocaleString('en-IN')}`;
}

/** Online time, GPS trail, and order history for a rider account. */
async function buildRiderDashboard(account: any) {
  const riderId = account._id;
  const [documents, orders, pings, sessions] = await Promise.all([
    PickerDocument.find({ userId: riderId, supersededBy: null })
      .select('_id type side url fileName status rejectionReason createdAt')
      .sort({ createdAt: 1 })
      .lean(),
    Order.find({ $or: [{ pickerId: riderId }, { riderId: String(riderId) }] })
      .select('orderNumber status riderStage customerName deliveryAddress totalBill createdAt acceptedAt pickedUpAt deliveredAt riderCancelledAt distanceKm')
      .sort({ updatedAt: -1 })
      .limit(40)
      .lean(),
    PickerLocationPing.find({ pickerId: riderId })
      .select('latitude longitude accuracy speed recordedAt orderId')
      .sort({ recordedAt: -1 })
      .limit(30)
      .lean(),
    PickerAttendance.find({ userId: riderId })
      .select('punchIn punchOut status totalWorkedMinutes ordersCompleted')
      .sort({ punchIn: -1 })
      .limit(20)
      .lean(),
  ]);

  const tracking = (pings as any[]).map((ping) => ({
    latitude: ping.latitude,
    longitude: ping.longitude,
    accuracy: ping.accuracy ?? null,
    speed: ping.speed ?? null,
    recordedAt: ping.recordedAt ? new Date(ping.recordedAt).toISOString() : null,
    orderId: ping.orderId ? String(ping.orderId) : null,
  }));

  if (tracking.length === 0 && account.gpsLocation?.latitude != null && account.gpsLocation?.longitude != null) {
    tracking.push({
      latitude: account.gpsLocation.latitude,
      longitude: account.gpsLocation.longitude,
      accuracy: null,
      speed: null,
      recordedAt: account.gpsLocation.timestamp ? new Date(account.gpsLocation.timestamp).toISOString() : null,
      orderId: account.activeOrderId ? String(account.activeOrderId) : null,
    });
  }

  return {
    ...toDirectoryShape(account),
    faceImageUrl: account.faceImageUrl || null,
    faceVerificationStatus: account.faceVerificationStatus || 'pending',
    documents,
    tracking,
    orders: (orders as any[]).map((order) => ({
      id: String(order._id),
      orderNumber: order.orderNumber || String(order._id).slice(-6).toUpperCase(),
      status: String(order.status || '—'),
      riderStage: String(order.riderStage || '—'),
      customerName: order.customerName || '—',
      address: addressLine(order.deliveryAddress),
      total: inr(order.totalBill),
      distanceKm: order.distanceKm ?? null,
      createdAt: order.createdAt ? new Date(order.createdAt).toISOString() : null,
      acceptedAt: order.acceptedAt ? new Date(order.acceptedAt).toISOString() : null,
      pickedUpAt: order.pickedUpAt ? new Date(order.pickedUpAt).toISOString() : null,
      deliveredAt: order.deliveredAt ? new Date(order.deliveredAt).toISOString() : null,
      cancelledAt: order.riderCancelledAt ? new Date(order.riderCancelledAt).toISOString() : null,
    })),
    sessions: (sessions as any[]).map((row) => ({
      id: String(row._id),
      punchIn: row.punchIn ? new Date(row.punchIn).toISOString() : null,
      punchOut: row.punchOut ? new Date(row.punchOut).toISOString() : null,
      status: String(row.status || 'present'),
      minutes: row.totalWorkedMinutes || minutesBetween(row.punchIn, row.punchOut),
      ordersCompleted: row.ordersCompleted || 0,
    })),
  };
}

/** GET /api/v1/admin/riders/:id */
export async function getRiderById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');

    const account = await PickerUser.findOne({ _id: id, workforceRole: 'rider' })
      .select('-sessionToken -locationOtp -locationOtpForLocationId -locationOtpExpiresAt -locationOtpAttempts')
      .lean() as any;
    if (account) {
      await assertDarkStoreAccess(req, account.currentLocationId);
      await ensurePublicIds(PickerUser, [account], () => 'RDR');
      res.status(200).json(ResponseFormatter.success(await buildRiderDashboard(account)));
      return;
    }

    const doc = await RiderApplication.findById(id).lean();
    if (!doc) throw AppError.notFound('Rider application', id);
    await assertDarkStoreAccess(req, (doc as { hubKey?: string }).hubKey);
    res.status(200).json(ResponseFormatter.success(toApprovalShape(doc)));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id/status — review states only; decisions have their own routes so RBAC can tell them apart. */
export async function updateRiderStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(riderStatusSchema, req.body);
    if (input.status === 'approved' || input.status === 'rejected') {
      throw AppError.badRequest(`Use POST /rider-applications/:id/${input.status === 'approved' ? 'approve' : 'reject'}`);
    }
    await applyRiderStatus(req, res, next, input);
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/admin/rider-applications/:id/approve */
export async function approveRiderApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { note } = parseOrThrow(approveWorkerSchema, req.body ?? {});
    await applyRiderStatus(req, res, next, { status: 'approved', note });
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/admin/rider-applications/:id/reject */
export async function rejectRiderApplication(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason } = parseOrThrow(rejectWorkerSchema, req.body ?? {});
    await applyRiderStatus(req, res, next, { status: 'rejected', note: reason });
  } catch (error) {
    next(error);
  }
}

async function applyRiderStatus(req: Request, res: Response, next: NextFunction, input: RiderStatusInput): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');

    const { status, note } = input;
    const now = new Date();
    const decision: Record<string, unknown> = { status };
    if (status === 'approved') decision.approvedAt = now;
    if (status === 'rejected') Object.assign(decision, { rejectedAt: now, rejectedReason: note });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const legacy = await RiderApplication.findById(id).lean() as any;
    if (legacy) {
      await assertDarkStoreAccess(req, legacy.hubKey);
      assertOpenApplication(legacy.status);
      if (status === 'approved') {
        assertChecksPassed(await openApprovalChecks({
          vehicleStatus: legacy.vehicleStatus === 'Verified' ? 'approved' : 'pending',
          embeddedDocs: legacy.documents ?? [],
          requireFace: false,
        }));
      }
      const updated = await RiderApplication.findOneAndUpdate(
        { _id: id, status: { $nin: FINAL_STATUSES } },
        { $set: decision, ...(note ? { $push: { notes: note } } : {}) },
        { new: true },
      ).lean();
      if (!updated) throw AppError.conflict('This application was already decided. Refresh to see its status.');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const account = legacy.phone ? await PickerUser.findOne({ phone: legacy.phone }).select('_id').lean() as any : null;
      await afterRiderDecision(req, id, account?._id, legacy.status, status, note);
      res.status(200).json(ResponseFormatter.success(toApprovalShape(updated), 'Status updated'));
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const application = await PickerOnboardingApplication.findById(id).lean() as any;
    if (!application) throw AppError.notFound('Rider application', id);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const account = await PickerUser.findById(application.pickerId).select('currentLocationId faceVerificationStatus').lean() as any;
    await assertDarkStoreAccess(req, account?.currentLocationId);
    assertOpenApplication(application.status);
    if (status === 'approved') {
      assertChecksPassed(await openApprovalChecks({
        userId: application.pickerId,
        vehicleStatus: application.vehicleCheckStatus ?? 'pending',
        requireFace: false,
      }));
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerApp = await PickerOnboardingApplication.findOneAndUpdate(
      { _id: id, status: { $nin: FINAL_STATUSES } },
      { $set: decision },
      { new: true },
    ).lean() as any;
    if (!pickerApp) throw AppError.conflict('This application was already decided. Refresh to see its status.');

    if (status === 'approved') {
      await PickerUser.findByIdAndUpdate(pickerApp.pickerId, { $set: { status: 'ACTIVE', workforceRole: 'rider', approvedAt: now } });
    } else if (status === 'rejected') {
      await PickerUser.findByIdAndUpdate(pickerApp.pickerId, { $set: { status: 'REJECTED', rejectedReason: note, rejectedAt: now } });
    }
    await afterRiderDecision(req, id, pickerApp.pickerId, application.status, status, note);

    const [user, kycStatus] = await Promise.all([
      PickerUser.findById(pickerApp.pickerId).lean() as any,
      getKycStatus(pickerApp.pickerId),
    ]);
    res.status(200).json(ResponseFormatter.success(pickerAppToApprovalShape(pickerApp, user, kycStatus), 'Status updated'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id  — assign reviewer / patch fields */
export async function updateRider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { reviewer?: string; reviewerId?: string; zone?: string; kycStatus?: string; vehicleStatus?: string };
    const $set: Record<string, unknown> = {};
    if (body.reviewerId) {
      // Only an authorised, active reviewer can be assigned, and only while the application is open.
      const app = (await PickerOnboardingApplication.findById(id).select('status hubKey').lean()) as any;
      if (app && ['approved', 'rejected'].includes(String(app.status))) throw AppError.conflict('This application is already decided');
      const { resolveAssignedReviewer } = await import('./document-reviewers.service');
      const assigned = await resolveAssignedReviewer('rider-approvals', body.reviewerId, app?.hubKey ?? null, {
        id: req.user?.userId,
        name: req.user?.name || req.user?.email || null,
      });
      $set['assignedReviewer'] = assigned;
      $set['reviewer'] = assigned.name;
    } else if (body.reviewer !== undefined) $set['reviewer'] = body.reviewer;
    if (body.zone       !== undefined) $set['zone']        = body.zone;
    if (body.kycStatus  !== undefined) $set['kycStatus']   = body.kycStatus;
    if (body.vehicleStatus !== undefined) $set['vehicleStatus'] = body.vehicleStatus;

    const updated = await RiderApplication.findByIdAndUpdate(id, { $set }, { new: true }).lean();
    if (updated) {
      res.status(200).json(ResponseFormatter.success(toApprovalShape(updated)));
      return;
    }

    // Picker-flow rider — application ID is a PickerOnboardingApplication._id
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerApp = await PickerOnboardingApplication.findByIdAndUpdate(
      id,
      { $set },
      { new: true },
    ).lean() as any;
    if (!pickerApp) {
      // Last resort: the ID might be a PickerUser._id itself
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const user = await PickerUser.findByIdAndUpdate(id, { $set }, { new: true }).lean() as any;
      if (!user) throw AppError.notFound('Rider application', id);
      res.status(200).json(ResponseFormatter.success({ id: String(user._id), reviewer: user.reviewer ?? '—' }));
      return;
    }
    const [user, kycStatus] = await Promise.all([
      PickerUser.findById(pickerApp.pickerId).lean() as any,
      getKycStatus(pickerApp.pickerId),
    ]);
    res.status(200).json(ResponseFormatter.success(pickerAppToApprovalShape(pickerApp, user, kycStatus)));
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/rider-applications/:id/documents */
export async function getRiderDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');

    // Legacy RiderApplication — documents embedded on the record
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const legacyDoc = await RiderApplication.findById(id).select('documents faceImageUrl faceVerificationStatus').lean() as any;
    if (legacyDoc) {
      res.status(200).json(
        ResponseFormatter.success({
          documents: legacyDoc.documents ?? [],
          faceImageUrl: legacyDoc.faceImageUrl ?? null,
          faceVerificationStatus: legacyDoc.faceVerificationStatus ?? 'pending',
          vehicleCheckStatus: legacyDoc.vehicleStatus === 'Verified' ? 'approved' : (legacyDoc.vehicleStatus === 'Rejected' ? 'rejected' : 'pending'),
        }),
      );
      return;
    }

    // Picker-flow rider — application ID is a PickerOnboardingApplication._id;
    // documents live in the picker_documents collection keyed by pickerId (userId).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerApp = await PickerOnboardingApplication.findById(id).lean() as any;
    if (!pickerApp) throw AppError.notFound('Rider application', id);

    const pickerDocs = await PickerDocument
      .find({ userId: pickerApp.pickerId, supersededBy: null })
      .sort({ createdAt: 1 })
      .lean();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerUser = await PickerUser.findById(pickerApp.pickerId).select('faceImageUrl').lean() as any;

    res.status(200).json(
      ResponseFormatter.success({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        documents: pickerDocs.map((d: any) => ({
          _id:             String(d._id),
          type:            d.type,
          side:            d.side ?? undefined,
          url:             d.url ?? undefined,
          fileName:        d.fileName ?? undefined,
          status:          d.status,
          rejectionReason: d.rejectionReason ?? null,
          createdAt:       d.createdAt,
        })),
        faceImageUrl: pickerUser?.faceImageUrl ?? null,
        faceVerificationStatus: pickerApp.faceVerificationStatus ?? 'pending',
        vehicleCheckStatus: pickerApp.vehicleCheckStatus ?? 'pending',
        docsRequiredItems: pickerApp.docsRequiredItems ?? [],
        docsRequiredMessage: pickerApp.docsRequiredMessage ?? '',
      }),
    );
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id/documents/:docId/review */
export async function reviewRiderDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { action?: 'approve' | 'reject'; rejectionReason?: string };
    const status = body.action === 'approve' ? 'approved' : body.action === 'reject' ? 'rejected' : null;
    if (!status) throw AppError.badRequest('action must be approve or reject');

    // Legacy RiderApplication — documents embedded on the record
    const legacyResult = await RiderApplication.updateOne(
      { _id: id, 'documents._id': docId },
      {
        $set: {
          'documents.$.status': status,
          'documents.$.rejectionReason': body.rejectionReason ?? null,
        },
      },
    );

    if (legacyResult.matchedCount > 0) {
      res.status(200).json(ResponseFormatter.success(null, 'Document reviewed'));
      return;
    }

    // Picker-flow rider — documents live in PickerDocument collection
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerApp = await PickerOnboardingApplication.findById(id).lean() as any;
    if (!pickerApp) throw AppError.notFound('Rider application', id);

    const updated = await PickerDocument.findOneAndUpdate(
      { _id: docId, userId: pickerApp.pickerId },
      { $set: { status, rejectionReason: body.rejectionReason ?? null } },
      { new: true },
    );
    if (!updated) throw AppError.notFound('Document', docId);

    res.status(200).json(ResponseFormatter.success(null, 'Document reviewed'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id/face-verification/override */
export async function overrideRiderFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { action?: 'approve' | 'reject' };
    const faceVerificationStatus =
      body.action === 'approve' ? 'overridden_approved'
      : body.action === 'reject' ? 'overridden_rejected'
      : null;
    if (!faceVerificationStatus) throw AppError.badRequest('action must be approve or reject');

    // Try legacy RiderApplication first
    const legacyResult = await RiderApplication.findByIdAndUpdate(id, { $set: { faceVerificationStatus } });
    if (legacyResult) {
      res.status(200).json(ResponseFormatter.success(null, 'Face verification overridden'));
      return;
    }

    // Picker-flow rider — update both the application record and PickerUser so
    // the rider app (which reads PickerUser.faceVerificationStatus) sees the change.
    const updated = await PickerOnboardingApplication.findByIdAndUpdate(
      id,
      { $set: { faceVerificationStatus } },
      { new: true },
    );
    if (!updated) throw AppError.notFound('Rider application', id);
    await PickerUser.findByIdAndUpdate(updated.pickerId, { $set: { faceVerificationStatus } });
    res.status(200).json(ResponseFormatter.success(null, 'Face verification overridden'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id/vehicle-check */
export async function updateRiderVehicleCheck(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { action?: 'approve' | 'reject' };
    const vehicleCheckStatus = body.action === 'approve' ? 'approved' : body.action === 'reject' ? 'rejected' : null;
    if (!vehicleCheckStatus) throw AppError.badRequest('action must be approve or reject');

    // Try legacy RiderApplication first (vehicleStatus field)
    const legacyStatus = body.action === 'approve' ? 'Verified' : 'Rejected';
    const legacyResult = await RiderApplication.findByIdAndUpdate(id, { $set: { vehicleStatus: legacyStatus } });
    if (legacyResult) {
      res.status(200).json(ResponseFormatter.success(null, 'Vehicle check updated'));
      return;
    }

    // Picker-flow rider
    const updated = await PickerOnboardingApplication.findByIdAndUpdate(
      id,
      { $set: { vehicleCheckStatus } },
      { new: true },
    );
    if (!updated) throw AppError.notFound('Rider application', id);
    res.status(200).json(ResponseFormatter.success(null, 'Vehicle check updated'));
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/rider-applications/:id/action-logs */
export async function getRiderActionLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');

    // Legacy RiderApplication — action log is derived from the notes array
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const legacyDoc = await RiderApplication.findById(id).select('notes status updatedAt').lean() as any;
    if (legacyDoc) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const logs = (legacyDoc.notes ?? []).map((n: string, i: number) => ({
        id: `note-${i}`,
        action: 'NOTE',
        details: { note: n },
        createdAt: legacyDoc.updatedAt ?? new Date(),
      }));
      res.status(200).json(ResponseFormatter.success(logs));
      return;
    }

    // Picker-flow rider — fetch real action logs from picker_action_logs keyed by pickerId
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pickerApp = await PickerOnboardingApplication.findById(id).lean() as any;
    if (!pickerApp) throw AppError.notFound('Rider application', id);

    const pickerLogs = await PickerActionLog
      .find({ userId: pickerApp.pickerId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const logs = pickerLogs.map((l: any) => ({
      id:        String(l._id),
      action:    l.action,
      details:   l.details ?? {},
      createdAt: l.createdAt,
    }));
    res.status(200).json(ResponseFormatter.success(logs));
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/riders/:id/available-reviewers */
export async function getRiderAvailableReviewers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = String(req.params.id);
    if (!mongoose.isValidObjectId(id)) throw AppError.badRequest('Invalid rider id');
    const app = (await PickerOnboardingApplication.findById(id).select('hubKey pickerId').lean()) as any;
    const user = (await PickerUser.findById(app?.pickerId ?? id).select('currentLocationId').lean()) as any;
    const { listAuthorizedReviewers } = await import('./document-reviewers.service');
    const reviewers = await listAuthorizedReviewers('rider-approvals', app?.hubKey ?? user?.currentLocationId ?? null);
    res.status(200).json(ResponseFormatter.success(reviewers));
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/admin/rider-applications/:id/request-info */
export async function requestRiderInformation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const { items, message } = parseOrThrow(requestWorkerInfoSchema, req.body);
    const note = message ? `Info requested: ${items.join(', ')} — ${message}` : `Info requested: ${items.join(', ')}`;

    let pickerId: mongoose.Types.ObjectId | null = null;
    let from = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const legacy = await RiderApplication.findById(id).select('status phone hubKey').lean() as any;
    if (legacy) {
      await assertDarkStoreAccess(req, legacy.hubKey);
      assertOpenApplication(legacy.status);
      from = legacy.status;
      const updated = await RiderApplication.findOneAndUpdate(
        { _id: id, status: { $nin: FINAL_STATUSES } },
        { $set: { status: 'docs_required' }, $push: { notes: note } },
      ).lean();
      if (!updated) throw AppError.conflict('This application was already decided. Refresh to see its status.');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const account = legacy.phone ? await PickerUser.findOne({ phone: legacy.phone }).select('_id').lean() as any : null;
      pickerId = account?._id ?? null;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const application = await PickerOnboardingApplication.findById(id).select('status pickerId').lean() as any;
      if (!application) throw AppError.notFound('Rider application', id);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const account = await PickerUser.findById(application.pickerId).select('currentLocationId').lean() as any;
      await assertDarkStoreAccess(req, account?.currentLocationId);
      assertOpenApplication(application.status);
      from = application.status;
      const updated = await PickerOnboardingApplication.findOneAndUpdate(
        { _id: id, status: { $nin: FINAL_STATUSES } },
        { $set: { status: 'docs_required', docsRequiredItems: items, docsRequiredMessage: message ?? '' } },
      ).lean();
      if (!updated) throw AppError.conflict('This application was already decided. Refresh to see its status.');
      pickerId = application.pickerId;
    }

    notifyWorker(pickerId, {
      type: 'docs_required',
      title: 'Documents Required',
      body: message
        ? `Admin has requested: ${items.join(', ')}. ${message}`
        : `Admin has requested additional documents: ${items.join(', ')}. Please upload them to continue.`,
      data: { applicationId: id, items },
    });
    await logApproval(req, 'rider', 'rider_docs_required', id, pickerId, { from, to: 'docs_required', items, message: message ?? null });

    res.status(200).json(ResponseFormatter.success(null, 'Information requested'));
  } catch (error) {
    next(error);
  }
}
