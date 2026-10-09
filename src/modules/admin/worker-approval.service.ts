import type { Request } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { sendToTokens } from '../../services/fcm.service';
import { getIO } from '../../services/realtime.service';
import { recordAuditLog } from '../../services/audit.service';
import { PickerActionLog, PickerDocument, PickerNotification } from '../picker/picker.models';
import { PickerPushToken } from '../picker/picker.rider.models';
import type { z, ZodTypeAny } from 'zod';

export type WorkerKind = 'rider' | 'picker';

const VERIFIED_FACE = new Set(['verified', 'overridden_approved']);

export function parseOrThrow<S extends ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw AppError.badRequest(parsed.error.issues[0]?.message || 'Invalid request');
  return parsed.data;
}

/** Which onboarding checks are still open; approval is refused until this is empty. */
export async function openApprovalChecks(opts: {
  userId?: mongoose.Types.ObjectId | string | null;
  faceStatus?: string | null;
  vehicleStatus?: string | null;
  embeddedDocs?: Array<{ status?: string }>;
  /** Rider approvals do not use face verification. */
  requireFace?: boolean;
}): Promise<string[]> {
  const open: string[] = [];
  if (opts.requireFace !== false && !VERIFIED_FACE.has(String(opts.faceStatus ?? ''))) open.push('face verification');

  const docs: Array<{ status?: string }> = opts.embeddedDocs
    ?? (opts.userId ? await PickerDocument.find({ userId: opts.userId, supersededBy: null }).select('status').lean() : []);
  if (docs.length === 0 || docs.some((d) => d.status !== 'approved')) open.push('KYC documents');

  if (opts.vehicleStatus !== undefined && opts.vehicleStatus !== 'approved') open.push('vehicle check');
  return open;
}

export function assertChecksPassed(open: string[]): void {
  if (open.length) throw AppError.conflict(`Approve ${open.join(', ')} before approving this applicant`);
}

/** Socket banner, push and in-app notification. Never throws: the admin action has already succeeded. */
export function notifyWorker(
  userId: mongoose.Types.ObjectId | string | null | undefined,
  n: { type: string; title: string; body: string; data?: Record<string, unknown> },
): void {
  if (!userId) return;
  const id = String(userId);
  getIO()?.to(`rider:${id}`).emit(`rider:${n.type}`, { status: n.type, title: n.title, body: n.body, ...n.data, ts: Date.now() });
  void (async () => {
    try {
      const tokens = (await PickerPushToken.find({ pickerId: id }).select('token').lean()).map((t) => t.token).filter(Boolean) as string[];
      if (tokens.length) {
        await sendToTokens(tokens, { title: n.title, body: n.body, data: { type: n.type, ...Object.fromEntries(Object.entries(n.data ?? {}).map(([k, v]) => [k, String(v)])) } });
      }
      await PickerNotification.create({ userId: id, type: n.type, title: n.title, body: n.body, data: n.data ?? {} });
    } catch {
      /* best effort */
    }
  })();
}

export async function logApproval(
  req: Request,
  kind: WorkerKind,
  action: string,
  applicationId: string,
  userId: mongoose.Types.ObjectId | string | null | undefined,
  details: Record<string, unknown>,
  severity?: 'warning',
): Promise<void> {
  const adminId = req.user?.userId;
  await Promise.all([
    recordAuditLog({
      module: kind === 'rider' ? 'rider-approvals' : 'picker-approvals',
      action,
      entityType: kind === 'rider' ? 'RiderApplication' : 'PickerApplication',
      entityId: applicationId,
      userId: adminId,
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
      severity,
      details,
    }),
    userId
      ? PickerActionLog.create({
          userId: new mongoose.Types.ObjectId(String(userId)),
          action: action.toUpperCase(),
          details: { ...details, adminId, adminEmail: req.user?.email },
          ip: req.ip,
          userAgent: req.get('user-agent'),
        }).catch(() => undefined)
      : undefined,
  ]);
}

export const DECISION_COPY = {
  approved: { type: 'application_approved', title: 'Application approved', body: 'Your application is approved. You can start taking shifts now.' },
  rejected: (reason: string) => ({ type: 'application_rejected', title: 'Application not approved', body: `Your application was not approved: ${reason}` }),
};
