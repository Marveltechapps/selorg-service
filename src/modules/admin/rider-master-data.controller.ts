import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { RiderApplication } from '../rider/rider.models';
import { PickerUser } from '../picker/picker.models';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';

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
    const pickerIds = new Set(pickerUsers.map((p: any) => String(p._id)));

    // Approved applications not yet promoted to PickerUser
    const approvedApps = await RiderApplication.find({ status: 'approved' }).sort({ approvedAt: -1 }).lean() as any[];
    const appRows = approvedApps
      .filter((a: any) => !pickerIds.has(String(a._id))) // avoid duplicates
      .map(approvedAppToDirectoryShape);

    const data = [...pickerUsers.map(toDirectoryShape), ...appRows];
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/rider-applications — Rider Approval queue */
export async function listRiderApplications(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const docs = await RiderApplication.find().sort({ createdAt: -1 }).lean();
    const data = docs.map(toApprovalShape);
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

    const updated = await RiderApplication.findByIdAndUpdate(
      id,
      {
        $set: update,
        ...(body.note ? { $push: { notes: body.note } } : {}),
      },
      { new: true },
    ).lean();
    if (!updated) throw AppError.notFound('Rider application', id);

    res.status(200).json(ResponseFormatter.success(toApprovalShape(updated), 'Status updated'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id  — assign reviewer */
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
    if (!updated) throw AppError.notFound('Rider application', id);
    res.status(200).json(ResponseFormatter.success(toApprovalShape(updated)));
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/riders/:id/documents */
export async function getRiderDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const doc = await RiderApplication.findById(id).select('documents faceImageUrl faceVerificationStatus').lean() as any;
    if (!doc) throw AppError.notFound('Rider application', id);
    res.status(200).json(
      ResponseFormatter.success({
        documents: doc.documents ?? [],
        faceImageUrl: doc.faceImageUrl ?? null,
        faceVerificationStatus: doc.faceVerificationStatus ?? 'pending',
      }),
    );
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/documents/:docId/review */
export async function reviewRiderDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id, docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { action?: 'approve' | 'reject'; rejectionReason?: string };
    const status = body.action === 'approve' ? 'approved' : body.action === 'reject' ? 'rejected' : null;
    if (!status) throw AppError.badRequest('action must be approve or reject');

    await RiderApplication.updateOne(
      { _id: id, 'documents._id': docId },
      {
        $set: {
          'documents.$.status': status,
          'documents.$.rejectionReason': body.rejectionReason ?? null,
        },
      },
    );
    res.status(200).json(ResponseFormatter.success(null, 'Document reviewed'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/face-verification/override */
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
    await RiderApplication.findByIdAndUpdate(id, { $set: { faceVerificationStatus } });
    res.status(200).json(ResponseFormatter.success(null, 'Face verification overridden'));
  } catch (error) {
    next(error);
  }
}

/** GET /api/v1/admin/riders/:id/action-logs — returns notes as a simple log */
export async function getRiderActionLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const doc = await RiderApplication.findById(id).select('notes status updatedAt').lean() as any;
    if (!doc) throw AppError.notFound('Rider application', id);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const logs = (doc.notes ?? []).map((n: string, i: number) => ({
      id: `note-${i}`,
      action: 'NOTE',
      details: { note: n },
      createdAt: doc.updatedAt ?? new Date(),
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

/** POST /api/v1/admin/riders/:id/request-info */
export async function requestRiderInformation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const body = req.body as { items?: string[]; message?: string };
    const note = body.message
      ? `Info requested: ${(body.items ?? []).join(', ')} — ${body.message}`
      : `Info requested: ${(body.items ?? []).join(', ')}`;
    await RiderApplication.findByIdAndUpdate(id, {
      $set: { status: 'docs_required' },
      $push: { notes: note },
    });
    res.status(200).json(ResponseFormatter.success(null, 'Information requested'));
  } catch (error) {
    next(error);
  }
}
