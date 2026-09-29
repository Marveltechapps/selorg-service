import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { RiderApplication } from '../rider/rider.models';
import { PickerUser, PickerDocument, PickerActionLog, PickerNotification } from '../picker/picker.models';
import { PickerOnboardingApplication, PickerPushToken } from '../picker/picker.rider.models';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { sendToTokens } from '../../services/fcm.service';
import { getIO } from '../../services/realtime.service';
import { ensurePublicIds } from '../../utils/publicUserId';

const SLA_HOURS = 48;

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
function toDirectoryShape(p: any) {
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
      ? (isOnline ? 'On delivery' : 'Available')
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
    location: p.currentLocationId ? String(p.currentLocationId) : (p.zone || '—'),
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
  };
}

/** GET /api/v1/admin/riders — Rider Directory (active workforce + approved applications) */
export async function listRiders(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Active PickerUser riders
    const pickerUsers = await PickerUser.find({ workforceRole: 'rider' }).sort({ createdAt: -1 }).limit(500).lean();
    await ensurePublicIds(PickerUser, pickerUsers, () => 'RDR');
    const pickerIds = new Set(pickerUsers.map((p: any) => String(p._id)));

    // Approved applications not yet promoted to PickerUser
    const approvedApps = await RiderApplication.find({ status: 'approved' }).sort({ approvedAt: -1 }).lean() as any[];
    await ensurePublicIds(RiderApplication, approvedApps, () => 'RDR');
    const appRows = approvedApps
      .filter((a: any) => !pickerIds.has(String(a._id))) // avoid duplicates
      .map(approvedAppToDirectoryShape);

    const data = [...pickerUsers.map(toDirectoryShape), ...appRows];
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
  const rawStatus = String(app.status || 'pending');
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
    reviewer:     '—',
    status:       statusMap[effectiveStatus] ?? { label: effectiveStatus, tone: 'grey' },
    notes:        [],
  };
}

/** GET /api/v1/admin/rider-applications — Rider Approval queue */
export async function listRiderApplications(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Fetch rider-tagged PickerUser IDs first, then find their applications.
    const riderUsers = await PickerUser.find({ workforceRole: 'rider' })
      .select('_id name phone vehicleType vehicleRegistrationNumber currentLocationId')
      .lean();
    const riderUserIds = riderUsers.map((u: any) => u._id);
    const userMap = new Map(riderUsers.map((u: any) => [String(u._id), u]));

    const [legacyDocs, pickerApps, kycCounts] = await Promise.all([
      RiderApplication.find().sort({ createdAt: -1 }).lean(),
      riderUserIds.length
        ? PickerOnboardingApplication.find({
            pickerId: { $in: riderUserIds },
            status: { $nin: ['cancelled'] },
          }).sort({ createdAt: -1 }).lean()
        : Promise.resolve([]),
      // Compute KYC status per rider from their documents
      riderUserIds.length
        ? PickerDocument.aggregate([
            { $match: { userId: { $in: riderUserIds }, supersededBy: null } },
            { $group: {
              _id: '$userId',
              total: { $sum: 1 },
              approved: { $sum: { $cond: [{ $eq: ['$status', 'approved'] }, 1, 0] } },
            }},
          ])
        : Promise.resolve([]),
    ]);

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

/** GET /api/v1/admin/riders/:id */
export async function getRiderById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const doc = await RiderApplication.findById(id).lean();
    if (!doc) throw AppError.notFound('Rider application', id);
    res.status(200).json(ResponseFormatter.success(toApprovalShape(doc)));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/status */
export async function updateRiderStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');

    const body = req.body as { status?: string; note?: string };
    const rawStatus = String(body.status ?? '').toLowerCase().replace(/[\s-]+/g, '_');

    const VALID = new Set(['pending', 'under_review', 'vehicle_check', 'docs_required', 'sla_breached', 'approved', 'rejected']);
    // also accept english synonyms from the frontend decision buttons
    const mapped: Record<string, string> = {
      approve: 'approved', active: 'approved',
      reject: 'rejected',
      start_review: 'under_review',
      docs_required: 'docs_required',
      request_information: 'docs_required',
    };
    const status = mapped[rawStatus] ?? (VALID.has(rawStatus) ? rawStatus : null);
    if (!status) throw AppError.badRequest('Invalid status value');

    const update: Record<string, unknown> = { status };
    if (body.note) update['notes'] = 1; // handled below via push
    if (status === 'approved') update['approvedAt'] = new Date();
    if (status === 'rejected') { update['rejectedAt'] = new Date(); if (body.note) update['rejectedReason'] = body.note; }

    let updated = await RiderApplication.findByIdAndUpdate(
      id,
      {
        $set: update,
        ...(body.note ? { $push: { notes: body.note } } : {}),
      },
      { new: true },
    ).lean();

    if (!updated) {
      // Picker-flow rider
      const appUpdate: Record<string, unknown> = { status };
      if (status === 'approved') appUpdate['approvedAt'] = new Date();
      if (status === 'rejected') { appUpdate['rejectedAt'] = new Date(); if (body.note) appUpdate['rejectedReason'] = body.note; }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pickerApp = await PickerOnboardingApplication.findByIdAndUpdate(
        id,
        { $set: appUpdate },
        { new: true },
      ).lean() as any;
      if (!pickerApp) throw AppError.notFound('Rider application', id);

      // Approving the application activates the rider account
      if (status === 'approved' && pickerApp.pickerId) {
        await PickerUser.findByIdAndUpdate(pickerApp.pickerId, { $set: { status: 'ACTIVE' } });
      }

      const [user, kycStatus] = await Promise.all([
        PickerUser.findById(pickerApp.pickerId).lean() as any,
        getKycStatus(pickerApp.pickerId),
      ]);
      res.status(200).json(ResponseFormatter.success(pickerAppToApprovalShape(pickerApp, user, kycStatus), 'Status updated'));
      return;
    }

    res.status(200).json(ResponseFormatter.success(toApprovalShape(updated), 'Status updated'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/rider-applications/:id  — assign reviewer / patch fields */
export async function updateRider(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { reviewer?: string; zone?: string; kycStatus?: string; vehicleStatus?: string };
    const $set: Record<string, unknown> = {};
    if (body.reviewer   !== undefined) $set['reviewer']    = body.reviewer;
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
export async function getRiderAvailableReviewers(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const reviewers = [
      { id: 'rev-1', name: 'Rider Ops · Arjun', email: 'arjun@selorg.in', role: 'Rider Ops' },
      { id: 'rev-2', name: 'Rider Ops · Nisha',  email: 'nisha@selorg.in',  role: 'Rider Ops' },
    ];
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
    const body = req.body as { items?: string[]; message?: string };
    const note = body.message
      ? `Info requested: ${(body.items ?? []).join(', ')} — ${body.message}`
      : `Info requested: ${(body.items ?? []).join(', ')}`;

    let pickerId: mongoose.Types.ObjectId | null = null;

    const legacyUpdated = await RiderApplication.findByIdAndUpdate(id, {
      $set: { status: 'docs_required' },
      $push: { notes: note },
    }).lean() as any;

    if (!legacyUpdated) {
      // Picker-flow rider — update PickerOnboardingApplication status
      const pickerApp = await PickerOnboardingApplication.findByIdAndUpdate(
        id,
        { $set: { status: 'docs_required', docsRequiredItems: body.items ?? [], docsRequiredMessage: body.message ?? '' } },
        { new: true },
      ).lean() as any;
      if (pickerApp?.pickerId) {
        pickerId = pickerApp.pickerId;
      }
    } else {
      // Legacy rider — try to find associated PickerUser by phone
      if (legacyUpdated.phone) {
        const pu = await PickerUser.findOne({ phone: legacyUpdated.phone }).select('_id').lean() as any;
        if (pu) pickerId = pu._id;
      }
    }

    // Notify rider in real-time and via push if we have a pickerId
    if (pickerId) {
      const notifTitle = 'Documents Required';
      const itemsLabel = (body.items ?? []).join(', ') || 'documents';
      const notifBody = body.message
        ? `Admin has requested: ${itemsLabel}. ${body.message}`
        : `Admin has requested additional documents: ${itemsLabel}. Please upload them to continue.`;

      // 1. Instant socket update — app banner changes without needing a refresh
      const io = getIO();
      if (io) {
        io.to(`rider:${String(pickerId)}`).emit('rider:docs_required', {
          status: 'docs_required',
          title: notifTitle,
          body: notifBody,
          items: body.items ?? [],
          ts: Date.now(),
        });
      }

      // 2. FCM push + in-app notification (fire-and-forget)
      void (async () => {
        try {
          const tokenDocs = await PickerPushToken.find({ pickerId }).select('token').lean() as any[];
          const tokens = tokenDocs.map((t: any) => t.token).filter(Boolean);
          if (tokens.length) {
            await sendToTokens(tokens, {
              title: notifTitle,
              body: notifBody,
              data: { type: 'docs_required', applicationId: id },
            });
          }
          await PickerNotification.create({
            userId: pickerId,
            type: 'docs_required',
            title: notifTitle,
            body: notifBody,
            data: { applicationId: id, items: body.items ?? [] },
          });
        } catch {
          // Notification failure must never break the admin action
        }
      })();
    }

    res.status(200).json(ResponseFormatter.success(null, 'Information requested'));
  } catch (error) {
    next(error);
  }
}
