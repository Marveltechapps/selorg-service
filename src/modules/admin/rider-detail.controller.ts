import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import {
  PickerUser, PickerDocument, PickerActionLog, PickerNotification, PickerAttendance, PickerWallet,
  PickerTransaction, PickerWithdrawalRequest, PickerBankAccount, PickerWorkLocation, PickerIssue,
  PickerShiftAssignment,
} from '../picker/picker.models';
import {
  PickerOnboardingApplication, PickerLocationPing, PickerCashLedger, PickerBulkBatch, PickerPodPhoto,
  PickerKitAcknowledgement, PickerPushToken,
} from '../picker/picker.rider.models';
import { getCashInHand } from '../picker/picker.cash.service';
import { hubDateKey } from '../picker/picker.format';
import { Order } from '../orders/order.model';
import { SupportTicket } from '../support/support-ticket.model';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { ensurePublicIds } from '../../utils/publicUserId';
import { assertDarkStoreAccess, darkStoreStaffFilter } from './staff-scope';
import { hubChangeFor } from '../picker/hub-change.service';
import { updateRiderStatus } from './rider-master-data.controller';
import { deriveDeliveryMode, sanitizeEmergencyRelation } from '../picker/picker.models';
import { notifyWorker, parseOrThrow } from './worker-approval.service';
import { auditAdminAction, diffFields } from './admin-audit';
import { workforceStatusSchema, type AdjustEarningsInput, type UpdateRiderProfileInput } from './admin-people.validation';
import { actorAdminId } from '../hhd/hhd-picker-link.service';

/* eslint-disable @typescript-eslint/no-explicit-any */

const HUB_OFFSET_MS = 330 * 60000;
const ACTIVE_STAGES = ['accepted', 'at_store', 'picked_up'];
const ACTIVE_BATCH_STATUSES = ['assigned', 'loading', 'ready', 'dispatched', 'in_transit'];
const ADJUSTMENT_REF = /^ADJ-/;

const monthSchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });
const docReviewSchema = z.object({
  action: z.enum(['approve', 'reject']),
  rejectionReason: z.string().trim().max(300).optional(),
});
const noteSchema = z.object({ note: z.string().trim().min(1).max(1000) });

const ACCOUNT_STATUSES = new Set(['ACTIVE', 'SUSPENDED', 'BLOCKED', 'INACTIVE']);

function iso(value: unknown): string | null {
  if (!value) return null;
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function minutesBetween(start?: Date | string | null, end?: Date | string | null): number {
  if (!start) return 0;
  const from = new Date(start).getTime();
  const to = end ? new Date(end).getTime() : Date.now();
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 0;
  return Math.round((to - from) / 60000);
}

/** Hub-local month bounds as UTC instants. */
function monthRange(key?: string): { key: string; from: Date; to: Date } {
  const current = new Date(Date.now() + HUB_OFFSET_MS).toISOString().slice(0, 7);
  const monthKey = key ?? current;
  const [y, m] = monthKey.split('-').map(Number);
  const from = new Date(Date.UTC(y!, m! - 1, 1) - HUB_OFFSET_MS);
  const to = new Date(Date.UTC(y!, m!, 1) - HUB_OFFSET_MS);
  return { key: monthKey, from, to };
}

function addressLine(address?: { line1?: string; line2?: string; city?: string; pincode?: string } | null): string {
  if (!address) return '—';
  const parts = [address.line1, address.line2, address.city, address.pincode].map((p) => String(p || '').trim()).filter(Boolean);
  return parts.join(', ') || '—';
}

function maskAccount(num?: string): string {
  const s = String(num || '');
  return s.length <= 4 ? s : `•••• ${s.slice(-4)}`;
}

function logAdminAction(riderId: string, action: string, details: Record<string, unknown>, req: Request): void {
  const adminId = actorAdminId(req);
  PickerActionLog.create({
    userId: new mongoose.Types.ObjectId(riderId),
    action,
    entityType: 'admin',
    details: { ...details, adminId: adminId || undefined },
    ip: req.ip,
    userAgent: req.headers['user-agent'],
  }).catch(() => { /* non-blocking */ });
}

async function loadRider(req: Request, select?: string): Promise<any> {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
  const query = PickerUser.findOne({ _id: id, workforceRole: 'rider' });
  const rider = await (select ? query.select(select) : query).lean() as any;
  if (!rider) throw AppError.notFound('Rider', id);
  await assertDarkStoreAccess(req, rider.currentLocationId);
  return rider;
}

type Outcome = 'delivered' | 'failed' | 'rider_cancelled' | 'in_progress' | 'customer_cancelled' | 'offered';

function ownsOrder(order: any, riderId: string): boolean {
  return String(order.pickerId || '') === riderId || order.riderId === riderId;
}

function orderOutcome(order: any, riderId: string): Outcome {
  if (!ownsOrder(order, riderId)) return 'rider_cancelled';
  if (order.riderStage === 'delivered' || order.status === 'delivered') return 'delivered';
  if (order.deliveryFailedAt) return 'failed';
  if (ACTIVE_STAGES.includes(order.riderStage)) return 'in_progress';
  if (order.status === 'cancelled') return 'customer_cancelled';
  return 'offered';
}

function toOrderRow(order: any, riderId: string, podUrls: Map<string, string>, cancelLog?: any) {
  const outcome = orderOutcome(order, riderId);
  const delivered = outcome === 'delivered';
  const onTime = delivered && order.slaDeadline && order.deliveredAt
    ? new Date(order.deliveredAt).getTime() <= new Date(order.slaDeadline).getTime()
    : null;
  return {
    id: String(order._id),
    orderNumber: order.orderNumber || String(order._id).slice(-6).toUpperCase(),
    outcome,
    status: String(order.status || '—'),
    riderStage: String(order.riderStage || '—'),
    deliveryType: order.deliveryType || 'standard',
    bulkBatchId: order.bulkBatchId || null,
    customerName: order.customerName || '—',
    address: addressLine(order.deliveryAddress),
    itemCount: Array.isArray(order.items) ? order.items.length : 0,
    total: Number(order.totalBill) || 0,
    paymentMode: order.paymentMethod?.methodType === 'cash' ? 'COD' : (order.paymentMethod?.displayLabel || order.paymentMethod?.methodType || '—'),
    paymentStatus: order.paymentStatus || '—',
    codCollected: order.codCollectedAmount ?? null,
    payout: delivered ? Number(order.riderPayout) || 0 : 0,
    payoutBreakdown: delivered ? order.riderEarningBreakdown ?? null : null,
    distanceKm: order.distanceKm ?? null,
    etaMinutes: order.etaMinutes ?? null,
    isPriority: Boolean(order.isPriority),
    slaDeadline: iso(order.slaDeadline),
    onTime,
    otpVerified: Boolean(order.otpVerified),
    podUrl: order.podPhotoId ? podUrls.get(String(order.podPhotoId)) ?? null : null,
    rating: order.ratingScore ?? null,
    ratingComment: order.ratingComment || '',
    createdAt: iso(order.createdAt),
    assignedAt: iso(order.assignedAt),
    acceptedAt: iso(order.acceptedAt),
    arrivedAtStoreAt: iso(order.arrivedAtStoreAt),
    pickedUpAt: iso(order.pickedUpAt),
    deliveredAt: delivered ? iso(order.deliveredAt) : null,
    failedAt: iso(order.deliveryFailedAt),
    cancelledAt: cancelLog ? iso(cancelLog.createdAt) : iso(order.riderCancelledAt),
    cancelReason: cancelLog?.details?.reason ?? (outcome === 'rider_cancelled' ? order.riderCancellationReason : null) ?? null,
    cancelNote: cancelLog?.details?.note ?? (outcome === 'rider_cancelled' ? order.riderCancellationNote : '') ?? '',
    deliveryMinutes: delivered ? minutesBetween(order.acceptedAt, order.deliveredAt) || null : null,
    timeline: (Array.isArray(order.timeline) ? order.timeline : []).map((t: any) => ({
      status: String(t.status),
      at: iso(t.timestamp),
      actor: t.actor || '',
      note: t.note || '',
    })),
  };
}

/** Online sessions from shift attendance plus shiftless WENT_ONLINE / WENT_OFFLINE logs. */
function buildOnlineSessions(attendance: any[], presenceLogs: any[], rider: any) {
  const sessions: Array<{ id: string; source: 'shift' | 'shiftless'; start: string | null; end: string | null; minutes: number; breakMinutes: number; ordersCompleted: number; status: string; checkoutType: string | null }> = [];

  for (const a of attendance) {
    const breakMinutes = (a.breaks || []).reduce((s: number, b: any) => s + minutesBetween(b.startTime, b.endTime), 0);
    sessions.push({
      id: String(a._id),
      source: 'shift',
      start: iso(a.punchIn),
      end: iso(a.punchOut),
      minutes: a.totalWorkedMinutes || minutesBetween(a.punchIn, a.punchOut),
      breakMinutes,
      ordersCompleted: a.ordersCompleted || 0,
      status: String(a.status || 'present'),
      checkoutType: a.checkoutType || null,
    });
  }

  let open: any = null;
  for (const log of presenceLogs) {
    if (log.action === 'WENT_ONLINE') {
      open = log;
    } else if (log.action === 'WENT_OFFLINE' && open) {
      sessions.push({
        id: String(open._id), source: 'shiftless', start: iso(open.createdAt), end: iso(log.createdAt),
        minutes: minutesBetween(open.createdAt, log.createdAt), breakMinutes: 0, ordersCompleted: 0, status: 'completed', checkoutType: null,
      });
      open = null;
    }
  }
  if (open && rider.isOnline) {
    sessions.push({
      id: String(open._id), source: 'shiftless', start: iso(open.createdAt), end: null,
      minutes: minutesBetween(open.createdAt, null), breakMinutes: 0, ordersCompleted: 0, status: 'online', checkoutType: null,
    });
  }

  return sessions.sort((a, b) => String(b.start).localeCompare(String(a.start)));
}

/** GET /api/v1/admin/riders/:id/history?month=YYYY-MM — full rider record and month activity. */
export async function getRiderHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const parsed = monthSchema.safeParse(req.query);
    if (!parsed.success) throw AppError.badRequest('month must be YYYY-MM');
    const rider = await loadRider(req, '-sessionToken -locationOtp -locationOtpForLocationId -locationOtpExpiresAt -locationOtpAttempts');
    await ensurePublicIds(PickerUser, [rider], () => 'RDR');

    const riderId = String(rider._id);
    const uid = rider._id as mongoose.Types.ObjectId;
    const { key, from, to } = monthRange(parsed.data.month);
    const inMonth = { $gte: from, $lt: to };

    const [
      application, hub, documents, kit, wallet, cashInHand, bankAccounts, pushTokens,
      ownOrders, cancelLogs, bulkBatches, attendance, presenceLogs, shiftAssignments,
      cashLedger, transactions, withdrawals, pings, notifications, issues, tickets, actionLogs,
      lifetimeDelivered,
    ] = await Promise.all([
      PickerOnboardingApplication.findOne({ pickerId: uid }).lean(),
      rider.currentLocationId ? PickerWorkLocation.findOne({ warehouseKey: rider.currentLocationId }).select('name address type').lean() : null,
      PickerDocument.find({ userId: uid }).sort({ createdAt: -1 }).lean(),
      PickerKitAcknowledgement.findOne({ pickerId: uid }).lean(),
      PickerWallet.findOne({ userId: uid }).lean(),
      getCashInHand(riderId),
      PickerBankAccount.find({ userId: uid }).sort({ isPrimary: -1, createdAt: -1 }).lean(),
      PickerPushToken.find({ pickerId: uid }).select('platform deviceId appVersion isActive lastSeenAt createdAt').sort({ lastSeenAt: -1 }).limit(10).lean(),
      Order.find({ $or: [{ pickerId: uid }, { riderId }], createdAt: inMonth })
        .select('-pricingSnapshot -pricingLock -deliveryOtp')
        .sort({ createdAt: -1 }).limit(500).lean(),
      PickerActionLog.find({ userId: uid, action: 'ORDER_CANCELLED', createdAt: inMonth }).sort({ createdAt: -1 }).limit(200).lean(),
      PickerBulkBatch.find({ pickerId: uid, assignedAt: inMonth }).sort({ assignedAt: -1 }).limit(100).lean(),
      PickerAttendance.find({ userId: uid, punchIn: inMonth }).sort({ punchIn: -1 }).lean(),
      PickerActionLog.find({ userId: uid, action: { $in: ['WENT_ONLINE', 'WENT_OFFLINE'] }, createdAt: inMonth }).sort({ createdAt: 1 }).limit(2000).lean(),
      PickerShiftAssignment.find({ userId: uid, date: inMonth }).populate('shiftId', 'name startTime endTime time warehouseKey').sort({ date: -1 }).lean(),
      PickerCashLedger.find({ pickerId: uid, createdAt: inMonth }).sort({ createdAt: -1 }).limit(500).lean(),
      PickerTransaction.find({ userId: uid, createdAt: inMonth }).sort({ createdAt: -1 }).limit(500).lean(),
      PickerWithdrawalRequest.find({ userId: uid }).sort({ createdAt: -1 }).limit(50).lean(),
      PickerLocationPing.find({ pickerId: uid, recordedAt: inMonth }).sort({ recordedAt: -1 }).limit(500).lean(),
      PickerNotification.find({ userId: uid }).sort({ createdAt: -1 }).limit(50).lean(),
      PickerIssue.find({ userId: uid }).sort({ createdAt: -1 }).limit(50).lean(),
      SupportTicket.find({ customerId: riderId, channel: 'rider_app' })
        .select('ticketNumber subject category priority status orderNumber createdAt updatedAt resolvedAt slaBreached')
        .sort({ updatedAt: -1 }).limit(50).lean(),
      PickerActionLog.find({ userId: uid, createdAt: inMonth, action: { $nin: ['WENT_ONLINE', 'WENT_OFFLINE'] } }).sort({ createdAt: -1 }).limit(300).lean(),
      Order.countDocuments({ $or: [{ pickerId: uid }, { riderId }], riderStage: 'delivered' }),
    ]);

    // Rider cancellations release the order (pickerId → null), so pull those orders back in.
    const ownIds = new Set((ownOrders as any[]).map((o) => String(o._id)));
    const cancelByOrder = new Map<string, any>();
    for (const log of cancelLogs as any[]) {
      if (log.entityId && !cancelByOrder.has(String(log.entityId))) cancelByOrder.set(String(log.entityId), log);
    }
    const missingIds = [...cancelByOrder.keys()].filter((id) => !ownIds.has(id) && mongoose.Types.ObjectId.isValid(id));
    const releasedOrders = missingIds.length
      ? await Order.find({ _id: { $in: missingIds } }).select('-pricingSnapshot -pricingLock -deliveryOtp').lean()
      : [];
    const allOrders = [...(ownOrders as any[]), ...(releasedOrders as any[])];

    const podIds = allOrders.map((o) => o.podPhotoId).filter(Boolean);
    const pods = podIds.length ? await PickerPodPhoto.find({ _id: { $in: podIds } }).select('url').lean() : [];
    const podUrls = new Map((pods as any[]).map((p) => [String(p._id), p.url]));

    const orders = allOrders
      .map((o) => toOrderRow(o, riderId, podUrls, cancelByOrder.get(String(o._id))))
      .sort((a, b) => String(b.acceptedAt || b.createdAt).localeCompare(String(a.acceptedAt || a.createdAt)));

    const sessions = buildOnlineSessions(attendance as any[], presenceLogs as any[], rider);

    const ledger = (cashLedger as any[]).map((c) => ({
      id: String(c._id),
      type: c.type,
      direction: c.direction,
      amount: c.amount,
      label: c.label || '',
      orderNumber: c.orderNumber || null,
      batchId: c.batchId || null,
      method: c.method || null,
      ref: c.ref || null,
      status: c.status,
      note: c.note || '',
      createdAt: iso(c.createdAt),
    }));

    const bulk = (bulkBatches as any[]).map((b) => ({
      id: String(b._id),
      batchId: b.batchId,
      status: b.status,
      hubName: b.hubName || b.hubKey || '—',
      vehicleType: b.vehicleType,
      stops: (b.stops || []).length,
      delivered: (b.stops || []).filter((s: any) => s.status === 'delivered').length,
      failed: (b.stops || []).filter((s: any) => s.status === 'failed').length,
      distanceKm: b.totalDistanceKm ?? null,
      durationMinutes: b.durationMinutes ?? null,
      earnings: b.earnings?.total ?? 0,
      codCollected: (b.stops || []).reduce((s: number, st: any) => s + (Number(st.codCollected) || 0), 0),
      assignedAt: iso(b.assignedAt),
      startedAt: iso(b.startedAt),
      completedAt: iso(b.completedAt),
      stopList: (b.stops || []).map((s: any) => ({
        seq: s.seq,
        orderNumber: s.orderNumber,
        customerName: s.customerName,
        address: s.address,
        status: s.status,
        paymentMode: s.paymentMode,
        codCollected: s.codCollected ?? null,
        deliveredAt: iso(s.deliveredAt),
        failedAt: iso(s.failedAt),
        failureReason: s.failureReason || null,
      })),
    }));

    // ─── Month summary + per-day breakdown ───
    const delivered = orders.filter((o) => o.outcome === 'delivered');
    const rated = delivered.filter((o) => o.onTime != null);
    const ratings = delivered.map((o) => o.rating).filter((r): r is number => typeof r === 'number' && r > 0);
    const deliveryMinutes = delivered.map((o) => o.deliveryMinutes).filter((m): m is number => typeof m === 'number' && m > 0);
    const codIn = ledger.filter((c) => c.direction === 'in' && c.type === 'cod_collected').reduce((s, c) => s + c.amount, 0);
    const deposited = ledger.filter((c) => c.type === 'deposit').reduce((s, c) => s + c.amount, 0);
    const bulkEarnings = bulk.filter((b) => b.status === 'completed').reduce((s, b) => s + b.earnings, 0);
    const orderEarnings = delivered.filter((o) => o.deliveryType !== 'bulk').reduce((s, o) => s + o.payout, 0);
    const adjustments = (transactions as any[])
      .filter((t) => t.status === 'completed' && ADJUSTMENT_REF.test(String(t.referenceId || '')))
      .reduce((s, t) => s + (t.type === 'debit' ? -t.amount : t.amount), 0);
    const onlineMinutes = sessions.reduce((s, x) => s + x.minutes, 0);

    const days = new Map<string, { date: string; deliveries: number; cancelled: number; failed: number; earnings: number; cod: number; distanceKm: number; onlineMinutes: number }>();
    const day = (at: string | null) => {
      const k = at ? hubDateKey(new Date(at)) : null;
      if (!k) return null;
      if (!days.has(k)) days.set(k, { date: k, deliveries: 0, cancelled: 0, failed: 0, earnings: 0, cod: 0, distanceKm: 0, onlineMinutes: 0 });
      return days.get(k)!;
    };
    for (const o of orders) {
      if (o.outcome === 'delivered') {
        const d = day(o.deliveredAt || o.createdAt);
        if (d) { d.deliveries += 1; d.earnings += o.deliveryType === 'bulk' ? 0 : o.payout; d.distanceKm += o.distanceKm || 0; }
      } else if (o.outcome === 'rider_cancelled') {
        const d = day(o.cancelledAt || o.createdAt); if (d) d.cancelled += 1;
      } else if (o.outcome === 'failed') {
        const d = day(o.failedAt || o.createdAt); if (d) d.failed += 1;
      }
    }
    for (const b of bulk) if (b.status === 'completed') { const d = day(b.completedAt); if (d) d.earnings += b.earnings; }
    for (const c of ledger) if (c.type === 'cod_collected') { const d = day(c.createdAt); if (d) d.cod += c.amount; }
    for (const s of sessions) { const d = day(s.start); if (d) d.onlineMinutes += s.minutes; }

    const hubChange = await hubChangeFor(rider);
    const ratingAvg = (rider.ratingCount || 0) > 0 ? Math.round((rider.ratingSum / rider.ratingCount) * 10) / 10 : null;
    const lifetimeRated = (rider.onTimeDeliveries || 0) + (rider.lateDeliveries || 0);
    const latestPing = (pings as any[])[0];

    res.status(200).json(ResponseFormatter.success({
      month: key,
      serverNow: new Date().toISOString(),
      profile: {
        id: riderId,
        uniqueId: rider.uniqueId || '',
        name: rider.name || 'Unknown',
        phone: rider.phoneIsPlaceholder ? null : rider.phone || null,
        altPhone: rider.altPhone || null,
        email: rider.email || null,
        loginMethod: rider.loginMethod || null,
        gender: rider.gender || null,
        dob: iso(rider.dob),
        age: rider.age ?? null,
        photoUrl: rider.photoUri || rider.faceImageUrl || null,
        address: [rider.address, rider.city, rider.pincode].filter(Boolean).join(', ') || null,
        emergencyContact: rider.emergencyContact?.name ? rider.emergencyContact : null,
        status: String(rider.status || 'PENDING'),
        statusReason: rider.rejectedReason || null,
        joinedAt: iso(rider.createdAt),
        approvedAt: iso(rider.approvedAt),
        lastSeenAt: iso(rider.lastSeenAt),
        deletionRequestedAt: iso(rider.deletionRequestedAt),
        deletionReason: rider.deletionReason || null,
        hub: { key: rider.currentLocationId || null, name: (hub as any)?.name || null, address: (hub as any)?.address || null },
        hubChange,
        vehicle: { type: rider.vehicleType || null, registration: rider.vehicleRegistrationNumber || null, deliveryMode: rider.deliveryMode || 'standard' },
        language: rider.preferences?.language || 'en',
        preferences: rider.preferences || {},
        employment: rider.employment || null,
      },
      live: {
        isOnline: Boolean(rider.isOnline),
        onlineSince: iso(rider.onlineSince),
        onBreak: Boolean(rider.onBreak),
        activeOrderId: rider.activeOrderId || null,
        activeBatchId: rider.activeBatchId || null,
        batteryLevel: rider.batteryLevel ?? null,
        lastLocation: latestPing
          ? { latitude: latestPing.latitude, longitude: latestPing.longitude, at: iso(latestPing.recordedAt) }
          : rider.gpsLocation?.latitude != null
            ? { latitude: rider.gpsLocation.latitude, longitude: rider.gpsLocation.longitude, at: iso(rider.gpsLocation.timestamp) }
            : null,
      },
      lifetime: {
        totalTrips: rider.totalTrips || 0,
        delivered: lifetimeDelivered,
        rating: ratingAvg,
        ratingCount: rider.ratingCount || 0,
        onTimePct: lifetimeRated ? Math.round(((rider.onTimeDeliveries || 0) / lifetimeRated) * 100) : null,
        totalEarnings: (wallet as any)?.totalEarnings ?? 0,
      },
      summary: {
        orders: orders.length,
        delivered: delivered.length,
        riderCancelled: orders.filter((o) => o.outcome === 'rider_cancelled').length,
        failed: orders.filter((o) => o.outcome === 'failed').length,
        inProgress: orders.filter((o) => o.outcome === 'in_progress').length,
        onTimePct: rated.length ? Math.round((rated.filter((o) => o.onTime).length / rated.length) * 100) : null,
        avgDeliveryMinutes: deliveryMinutes.length ? Math.round(deliveryMinutes.reduce((s, m) => s + m, 0) / deliveryMinutes.length) : null,
        avgRating: ratings.length ? Math.round((ratings.reduce((s, r) => s + r, 0) / ratings.length) * 10) / 10 : null,
        distanceKm: Math.round(delivered.reduce((s, o) => s + (o.distanceKm || 0), 0) * 10) / 10,
        earnings: Math.round((orderEarnings + bulkEarnings + adjustments) * 100) / 100,
        adjustments: Math.round(adjustments * 100) / 100,
        codCollected: codIn,
        cashDeposited: deposited,
        onlineMinutes,
        activeDays: [...days.values()].filter((d) => d.onlineMinutes > 0 || d.deliveries > 0).length,
        bulkBatches: bulk.length,
      },
      daily: [...days.values()].sort((a, b) => b.date.localeCompare(a.date)),
      onboarding: {
        application: application
          ? {
              applicationId: (application as any).applicationId,
              status: (application as any).status,
              submittedAt: iso((application as any).submittedAt),
              reviewedAt: iso((application as any).reviewedAt),
              rejectionReason: (application as any).rejectionReason || null,
              steps: (application as any).stepsAtSubmission || {},
              vehicleCheckStatus: (application as any).vehicleCheckStatus || 'pending',
              faceVerificationStatus: (application as any).faceVerificationStatus || 'pending',
              docsRequiredItems: (application as any).docsRequiredItems || [],
              docsRequiredMessage: (application as any).docsRequiredMessage || '',
            }
          : null,
        faceVerificationStatus: rider.faceVerificationStatus || 'pending',
        faceImageUrl: rider.faceImageUrl || null,
        trainingCompleted: Boolean(rider.trainingCompleted),
        trainingCompletedAt: iso(rider.trainingCompletedAt),
        trainingProgress: rider.trainingProgress || {},
        kit: kit ? { items: (kit as any).items || [], acknowledgedAt: iso((kit as any).acknowledgedAt) } : null,
        acceptedTermsVersion: rider.acceptedTermsVersion || null,
        acceptedPrivacyVersion: rider.acceptedPrivacyVersion || null,
        infoRequest: rider.infoRequest?.requestedAt ? { ...rider.infoRequest, requestedAt: iso(rider.infoRequest.requestedAt) } : null,
      },
      documents: (documents as any[]).map((d) => ({
        _id: String(d._id),
        type: d.type,
        side: d.side ?? null,
        url: d.url ?? null,
        documentNumber: d.documentNumber ? maskAccount(d.documentNumber) : null,
        status: d.status,
        rejectionReason: d.rejectionReason ?? null,
        superseded: Boolean(d.supersededBy),
        reviewedAt: iso(d.reviewedAt),
        createdAt: iso(d.createdAt),
      })),
      payout: {
        wallet: {
          available: (wallet as any)?.availableBalance ?? 0,
          pending: (wallet as any)?.pendingBalance ?? 0,
          reserved: (wallet as any)?.reservedBalance ?? 0,
          totalEarnings: (wallet as any)?.totalEarnings ?? 0,
        },
        cashInHand,
        upi: rider.upiId
          ? { id: rider.upiId, name: rider.upiName || null, status: rider.upiPayoutVerificationStatus, rejectionReason: rider.upiPayoutRejectionReason || null }
          : null,
        bankAccounts: (bankAccounts as any[]).map((b) => ({
          id: String(b._id),
          holder: b.accountHolderName,
          account: maskAccount(b.accountNumber),
          ifsc: b.ifscCode,
          bank: b.bankName || null,
          isPrimary: Boolean(b.isPrimary),
          status: b.verificationStatus,
          rejectionReason: b.rejectionReason || null,
        })),
        transactions: (transactions as any[]).map((t) => ({
          id: String(t._id), type: t.type, amount: t.amount, description: t.description, referenceId: t.referenceId || null, status: t.status, createdAt: iso(t.createdAt),
        })),
        withdrawals: (withdrawals as any[]).map((w) => ({
          id: String(w._id), amount: w.amount, status: w.status, rejectionReason: w.rejectionReason || null,
          createdAt: iso(w.createdAt), approvedAt: iso(w.approvedAt), paidAt: iso(w.paidAt),
        })),
      },
      cashLedger: ledger,
      orders,
      bulkBatches: bulk,
      sessions,
      shifts: (shiftAssignments as any[]).map((s) => ({
        id: String(s._id),
        date: iso(s.date),
        name: s.shiftId?.name || '—',
        window: s.shiftId?.time || (s.shiftId?.startTime && s.shiftId?.endTime ? `${s.shiftId.startTime} – ${s.shiftId.endTime}` : null),
        hub: s.warehouseKey || s.shiftId?.warehouseKey || null,
        status: s.status,
        startedAt: iso(s.startedAt),
        completedAt: iso(s.completedAt),
      })),
      tracking: (pings as any[]).map((p) => ({
        latitude: p.latitude,
        longitude: p.longitude,
        accuracy: p.accuracy ?? null,
        speed: p.speed ?? null,
        batteryLevel: p.batteryLevel ?? null,
        orderId: p.orderId ? String(p.orderId) : null,
        batchId: p.batchId || null,
        recordedAt: iso(p.recordedAt),
      })),
      devices: (pushTokens as any[]).map((t) => ({
        id: String(t._id), platform: t.platform, deviceId: t.deviceId || null, appVersion: t.appVersion || null,
        isActive: Boolean(t.isActive), lastSeenAt: iso(t.lastSeenAt), active: t.deviceId && t.deviceId === rider.activeDeviceId,
      })),
      support: {
        tickets: (tickets as any[]).map((t) => ({
          id: String(t._id), ticketNumber: t.ticketNumber, subject: t.subject, category: t.category, priority: t.priority,
          status: t.status, orderNumber: t.orderNumber || null, slaBreached: Boolean(t.slaBreached),
          createdAt: iso(t.createdAt), updatedAt: iso(t.updatedAt), resolvedAt: iso(t.resolvedAt),
        })),
        issues: (issues as any[]).map((i) => ({
          id: String(i._id), type: i.type, reason: i.reason, description: i.description || '', status: i.status, ticketId: i.ticketId || null, createdAt: iso(i.createdAt),
        })),
      },
      notifications: (notifications as any[]).map((n) => ({
        id: String(n._id), type: n.type, title: n.title, body: n.body, read: Boolean(n.read), createdAt: iso(n.createdAt),
      })),
      activity: (actionLogs as any[]).map((l) => ({
        id: String(l._id), action: l.action, entityType: l.entityType || null, entityId: l.entityId || null,
        details: l.details || {}, createdAt: iso(l.createdAt),
      })),
    }));
  } catch (error) {
    next(error);
  }
}

function inr(n: number): string {
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

/** Hub-local Monday 00:00 of the current week, as a UTC instant. */
function hubWeekStart(): Date {
  const local = new Date(Date.now() + HUB_OFFSET_MS);
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - daysSinceMonday) - HUB_OFFSET_MS);
}

/**
 * GET /api/v1/admin/riders/earnings — one "This week" line per rider (delivered order payouts plus
 * completed bulk batches since Monday) and one line per withdrawal request.
 */
export async function listRiderEarnings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const scope = await darkStoreStaffFilter(req, ['currentLocationId']);
    const riders = await PickerUser.find({ workforceRole: 'rider', status: { $in: ['ACTIVE', 'SUSPENDED'] }, ...(scope ?? {}) })
      .select('_id name phone phoneIsPlaceholder currentLocationId status')
      .lean() as any[];
    if (riders.length === 0) {
      res.status(200).json({ success: true, data: [], total: 0 });
      return;
    }

    const riderIds = riders.map((r) => r._id);
    const riderIdStrings = riderIds.map(String);
    const since = hubWeekStart();
    const [orders, batches, withdrawals, adjustmentTxns] = await Promise.all([
      Order.find({
        $or: [{ pickerId: { $in: riderIds } }, { riderId: { $in: riderIdStrings } }],
        riderStage: 'delivered',
        deliveredAt: { $gte: since },
        deliveryType: { $ne: 'bulk' },
      }).select('pickerId riderId riderPayout riderEarningBreakdown').lean() as any,
      PickerBulkBatch.find({ pickerId: { $in: riderIds }, status: 'completed', completedAt: { $gte: since } })
        .select('pickerId earnings').lean() as any,
      PickerWithdrawalRequest.find({ userId: { $in: riderIds }, status: { $ne: 'REJECTED' } })
        .sort({ createdAt: -1 }).lean() as any,
      PickerTransaction.find({ userId: { $in: riderIds }, referenceId: ADJUSTMENT_REF, status: 'completed', createdAt: { $gte: since } })
        .select('userId type amount').lean() as any,
    ]);

    const week = new Map<string, { deliveries: number; base: number; incentive: number; adjustment: number; deduction: number; net: number }>();
    const bucket = (uid: string) => {
      if (!week.has(uid)) week.set(uid, { deliveries: 0, base: 0, incentive: 0, adjustment: 0, deduction: 0, net: 0 });
      return week.get(uid)!;
    };
    for (const t of adjustmentTxns) {
      const b = bucket(String(t.userId));
      if (t.type === 'debit') { b.deduction += t.amount; b.net -= t.amount; } else { b.adjustment += t.amount; b.net += t.amount; }
    }
    for (const o of orders) {
      const b = bucket(String(o.pickerId || o.riderId));
      const payout = Number(o.riderPayout) || 0;
      const incentive = Number(o.riderEarningBreakdown?.incentive) || 0;
      b.deliveries += 1;
      b.incentive += incentive;
      b.base += payout - incentive;
      b.net += payout;
    }
    for (const batch of batches) {
      const b = bucket(String(batch.pickerId));
      const total = Number(batch.earnings?.total) || 0;
      b.base += total;
      b.net += total;
    }

    const data: any[] = [];
    for (const r of riders) {
      const uid = String(r._id);
      const name = String(r.name || '').trim();
      const phone = !r.phoneIsPlaceholder && r.phone ? String(r.phone) : null;
      const person = name || phone || `Rider ···${uid.slice(-4).toUpperCase()}`;
      const personLine = name && phone ? phone : null;
      const store = r.currentLocationId ? String(r.currentLocationId) : '—';
      const w = week.get(uid) ?? { deliveries: 0, base: 0, incentive: 0, adjustment: 0, deduction: 0, net: 0 };
      const onHold = r.status === 'SUSPENDED';

      data.push({
        id: `${uid}-week`,
        kind: 'rider',
        ref: `ERN-R-${uid.slice(-6).toUpperCase()}`,
        person,
        personLine,
        metrics: [
          { label: 'Deliveries', value: String(w.deliveries) },
          { label: 'Base', value: inr(w.base) },
          { label: 'Incentive', value: inr(w.incentive + w.adjustment) },
          { label: 'Deduction', value: inr(w.deduction) },
          { label: 'Store', value: store },
        ],
        net: inr(w.net),
        status: onHold ? { label: 'On hold', tone: 'red' } : { label: 'Accruing', tone: 'blue' },
        tab: onHold ? 'On hold' : 'This week',
      });

      for (const wr of withdrawals.filter((x: any) => String(x.userId) === uid)) {
        const status = String(wr.status || 'PENDING');
        data.push({
          id: String(wr._id),
          kind: 'rider',
          ref: `WD-${String(wr._id).slice(-6).toUpperCase()}`,
          person,
          personLine,
          metrics: [
            { label: 'Amount', value: inr(wr.amount || 0) },
            { label: 'Store', value: store },
            { label: 'Requested', value: new Date(wr.createdAt).toLocaleDateString('en-IN') },
          ],
          net: inr(wr.amount || 0),
          status: { label: status, tone: status === 'PAID' ? 'green' : status === 'APPROVED' ? 'blue' : 'amber' },
          tab: status === 'PAID' ? 'Paid' : status === 'APPROVED' ? 'Payout run' : 'Pending approval',
        });
      }
    }

    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/status — suspend / reactivate the rider account. */
export async function updateRiderAccountStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid rider id');
    const exists = await PickerUser.exists({ _id: id, workforceRole: 'rider' });
    // Directory rows backed only by an approved application keep the application flow.
    if (!exists) return updateRiderStatus(req, res, next);

    const { status, note } = parseOrThrow(workforceStatusSchema, req.body ?? {});

    const rider = await loadRider(req, '_id currentLocationId status activeOrderId isOnline');
    const from = String(rider.status || 'PENDING');
    if (!ACCOUNT_STATUSES.has(from)) {
      throw AppError.badRequest('Use Approve or Reject on Rider Approvals to decide an application');
    }
    if (from === status) {
      throw AppError.conflict(`Rider is already ${status === 'ACTIVE' ? 'active' : 'suspended'}`, 'STATUS_UNCHANGED');
    }
    if (status !== 'ACTIVE' && rider.activeOrderId) {
      const live = await Order.exists({ _id: rider.activeOrderId, pickerId: rider._id, riderStage: { $in: ACTIVE_STAGES } });
      if (live) throw AppError.conflict('Rider has an active delivery. Reassign it before suspending.', 'ACTIVE_ORDER_IN_PROGRESS');
    }
    if (status !== 'ACTIVE' && (await PickerBulkBatch.exists({ pickerId: rider._id, status: { $in: ACTIVE_BATCH_STATUSES } }))) {
      throw AppError.conflict('Rider is running a bulk batch. Close or reassign it before suspending.', 'ACTIVE_BATCH_IN_PROGRESS');
    }

    const $set: Record<string, unknown> = status === 'ACTIVE'
      ? { status, rejectedReason: null }
      : { status, isOnline: false, onlineSince: null, onBreak: false, rejectedReason: note };
    const updated = await PickerUser.findOneAndUpdate({ _id: id, status: from }, { $set }, { new: true }).lean() as any;
    if (!updated) throw AppError.conflict('Rider status changed meanwhile. Refresh and try again.', 'STATUS_CHANGED');
    logAdminAction(id, `STATUS_${status}`, { from, note: note ?? null }, req);
    if (status !== 'ACTIVE' && rider.isOnline) {
      PickerActionLog.create({ userId: rider._id, action: 'WENT_OFFLINE', entityType: 'presence', details: { forcedBy: 'admin', status } })
        .catch(() => { /* non-blocking */ });
    }
    await auditAdminAction(req, {
      module: 'rider-dir',
      action: status === 'ACTIVE' ? 'rider_reactivate' : 'rider_suspend',
      entityType: 'Rider',
      entityId: id,
      severity: status === 'ACTIVE' ? 'info' : 'warning',
      details: { changes: { status: { from, to: status } }, reason: note ?? null, forcedOffline: status !== 'ACTIVE' && Boolean(rider.isOnline) },
    });

    // Realtime after DB commit — offline riders still see the new status on next auth.
    notifyWorker(id, status === 'ACTIVE'
      ? {
          type: 'status_update',
          title: 'Account reactivated',
          body: 'Your rider account is active again. You can go online and take deliveries.',
          data: { status: 'active', accountStatus: 'ACTIVE' },
        }
      : {
          type: 'status_update',
          title: 'Account suspended',
          body: note
            ? `Your rider account has been suspended: ${note}`
            : 'Your rider account has been suspended. Contact support.',
          data: { status: 'suspended', accountStatus: status, note: note ?? null },
        });

    res.status(200).json(ResponseFormatter.success({
      id: String(updated._id),
      status: { label: status, tone: status === 'ACTIVE' ? 'green' : 'red' },
      statusReason: updated.rejectedReason || null,
    }, 'Status updated'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/documents/:docId/review */
export async function reviewRiderAccountDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rider = await loadRider(req, '_id currentLocationId');
    const { docId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(docId)) throw AppError.badRequest('Invalid document id');
    const body = docReviewSchema.safeParse(req.body);
    if (!body.success) throw AppError.badRequest('action must be approve or reject');
    if (body.data.action === 'reject' && !body.data.rejectionReason) throw AppError.badRequest('rejectionReason is required to reject');

    const adminId = actorAdminId(req);
    const doc = await PickerDocument.findOneAndUpdate(
      { _id: docId, userId: rider._id },
      {
        $set: {
          status: body.data.action === 'approve' ? 'approved' : 'rejected',
          rejectionReason: body.data.action === 'reject' ? body.data.rejectionReason : null,
          reviewedAt: new Date(),
          ...(adminId ? { reviewedBy: adminId } : {}),
        },
      },
      { new: true },
    ).lean() as any;
    if (!doc) throw AppError.notFound('Document', docId);

    logAdminAction(String(rider._id), `DOCUMENT_${body.data.action === 'approve' ? 'APPROVED' : 'REJECTED'}`, {
      documentId: docId, type: doc.type, side: doc.side ?? null, reason: body.data.rejectionReason || null,
    }, req);
    if (body.data.action === 'reject') {
      PickerNotification.create({
        userId: rider._id,
        type: 'document_rejected',
        title: 'Document rejected',
        body: `Your ${String(doc.type).toUpperCase()} was rejected: ${body.data.rejectionReason}. Please re-upload it.`,
        data: { documentId: docId },
      }).catch(() => { /* non-blocking */ });
    }
    res.status(200).json(ResponseFormatter.success({ id: docId, status: doc.status }, 'Document reviewed'));
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/admin/riders/:id/notes — internal ops note on the rider's activity log. */
export async function addRiderNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rider = await loadRider(req, '_id currentLocationId');
    const body = noteSchema.safeParse(req.body);
    if (!body.success) throw AppError.badRequest('note is required (max 1000 chars)');
    const adminId = actorAdminId(req);
    const adminName = (req as any).admin?.name || (req as any).user?.name || null;
    const log = await PickerActionLog.create({
      userId: rider._id,
      action: 'ADMIN_NOTE',
      entityType: 'admin',
      details: { note: body.data.note, adminId: adminId || undefined, adminName },
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.status(201).json(ResponseFormatter.success({
      id: String(log._id), action: log.action, details: log.details, createdAt: iso(log.createdAt),
    }, 'Note added'));
  } catch (error) {
    next(error);
  }
}

/** PATCH /api/v1/admin/riders/:id/profile — admin edit of name, email, vehicle and emergency contact. */
export async function updateRiderProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rider = await loadRider(req, '_id currentLocationId name email vehicleType vehicleRegistrationNumber deliveryMode emergencyContact activeOrderId');
    const input = req.body as UpdateRiderProfileInput;
    const id = String(rider._id);

    const before: Record<string, unknown> = {
      name: rider.name ?? null,
      email: rider.email ?? null,
      vehicleType: rider.vehicleType ?? null,
      vehicleRegistrationNumber: rider.vehicleRegistrationNumber ?? null,
      emergencyContact: rider.emergencyContact?.name
        ? { name: rider.emergencyContact.name, phone: rider.emergencyContact.phone ?? null, relation: rider.emergencyContact.relation ?? null }
        : null,
    };
    const after: Record<string, unknown> = {};
    if (input.name !== undefined) after.name = input.name;
    if (input.email !== undefined) after.email = input.email || null;
    if (input.vehicleType !== undefined) after.vehicleType = input.vehicleType;
    if (input.vehicleRegistrationNumber !== undefined) after.vehicleRegistrationNumber = input.vehicleRegistrationNumber.replace(/[\s-]+/g, '') || null;
    if (input.emergencyContact !== undefined) {
      const relation = sanitizeEmergencyRelation(input.emergencyContact.relation);
      after.emergencyContact = {
        name: input.emergencyContact.name,
        phone: input.emergencyContact.phone,
        ...(relation ? { relation } : {}),
      };
    }
    const changes = diffFields(before, after);
    if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

    if (changes.email && after.email) {
      const taken = await PickerUser.exists({ email: after.email, _id: { $ne: rider._id } });
      if (taken) throw AppError.conflict('Another rider or picker already uses this email', 'EMAIL_EXISTS');
    }
    const nextMode = changes.vehicleType ? deriveDeliveryMode(String(after.vehicleType)) : rider.deliveryMode;
    if (nextMode !== (rider.deliveryMode || 'standard')) {
      const [liveOrder, liveBatch] = await Promise.all([
        rider.activeOrderId ? Order.exists({ _id: rider.activeOrderId, pickerId: rider._id, riderStage: { $in: ACTIVE_STAGES } }) : null,
        PickerBulkBatch.exists({ pickerId: rider._id, status: { $in: ACTIVE_BATCH_STATUSES } }),
      ]);
      if (liveOrder || liveBatch) {
        throw AppError.conflict('Vehicle change switches the delivery mode. Finish the active job first.', 'ACTIVE_JOB_IN_PROGRESS');
      }
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const key of Object.keys(changes)) {
      if (after[key] === null) $unset[key] = 1;
      else $set[key] = after[key];
    }
    if (changes.vehicleType) $set.deliveryMode = nextMode;
    await PickerUser.updateOne({ _id: rider._id }, { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) });

    logAdminAction(id, 'PROFILE_UPDATED', { fields: Object.keys(changes) }, req);
    await auditAdminAction(req, {
      module: 'rider-dir',
      action: 'rider_profile_update',
      entityType: 'Rider',
      entityId: id,
      details: { changes },
    });
    res.status(200).json(ResponseFormatter.success({ id, changes }, 'Rider profile updated'));
  } catch (error) {
    next(error);
  }
}

/** POST /api/v1/admin/riders/:id/earnings/adjust — manual credit or debit on the rider's payout wallet. */
export async function adjustRiderEarnings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rider = await loadRider(req, '_id currentLocationId');
    const { type, amount, reason } = req.body as AdjustEarningsInput;
    const uid = rider._id as mongoose.Types.ObjectId;
    const delta = type === 'credit' ? amount : -amount;

    const wallet = type === 'credit'
      ? await PickerWallet.findOneAndUpdate(
        { userId: uid },
        { $inc: { availableBalance: delta, totalEarnings: delta }, $setOnInsert: { userId: uid, currency: 'INR' } },
        { upsert: true, new: true },
      ).lean() as any
      : await PickerWallet.findOneAndUpdate(
        { userId: uid, availableBalance: { $gte: amount } },
        { $inc: { availableBalance: delta, totalEarnings: delta } },
        { new: true },
      ).lean() as any;
    if (!wallet) {
      throw AppError.conflict('Debit is more than the rider\'s available wallet balance', 'INSUFFICIENT_BALANCE');
    }

    const referenceId = `ADJ-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    let txn: any;
    try {
      txn = await PickerTransaction.create({
        userId: uid,
        type,
        amount,
        description: `Admin adjustment — ${reason}`,
        referenceId,
        status: 'completed',
        currency: 'INR',
      });
    } catch (err) {
      await PickerWallet.updateOne({ userId: uid }, { $inc: { availableBalance: -delta, totalEarnings: -delta } });
      throw err;
    }

    const balanceAfter = Math.round(wallet.availableBalance * 100) / 100;
    const balanceBefore = Math.round((balanceAfter - delta) * 100) / 100;
    logAdminAction(String(uid), 'EARNINGS_ADJUSTED', { type, amount, reason, referenceId }, req);
    await auditAdminAction(req, {
      module: 'rider-earn',
      action: type === 'credit' ? 'rider_earnings_credit' : 'rider_earnings_debit',
      entityType: 'Rider',
      entityId: String(uid),
      severity: type === 'debit' ? 'warning' : 'info',
      details: { amount, reason, referenceId, changes: { availableBalance: { from: balanceBefore, to: balanceAfter } } },
    });
    PickerNotification.create({
      userId: uid,
      type: 'earnings_adjustment',
      title: type === 'credit' ? 'Earnings credited' : 'Earnings adjusted',
      body: `${type === 'credit' ? '+' : '−'}${inr(amount)} — ${reason}`,
      data: { referenceId },
    }).catch(() => { /* non-blocking */ });

    res.status(201).json(ResponseFormatter.success({
      id: String(txn._id), referenceId, type, amount, balanceBefore, balanceAfter,
    }, type === 'credit' ? 'Earnings credited' : 'Earnings debited'));
  } catch (error) {
    next(error);
  }
}
