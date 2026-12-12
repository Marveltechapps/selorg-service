import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as authService from './picker.auth.service';
import * as pickerService from './picker.service';
import * as profileService from './picker.profile.service';
import * as shiftService from './picker.shift.service';
import * as orderService from './picker.order.service';
import * as cashService from './picker.cash.service';
import * as bulkService from './picker.bulk.service';
import * as dashboardService from './picker.dashboard.service';
import * as supportService from './picker.support.service';
import * as appService from './picker.app.service';
import * as breakService from './picker.break.service';
import * as deliveryChatService from '../delivery-chat/delivery-chat.service';
import { parseWorkforceRole } from './picker.models';
import { hubDateKey, hubDayEnd, hubDayStart, parseHubDate } from './picker.format';
import { readIdempotencyKey, withIdempotency } from './picker.idempotency';
import * as worldlineService from '../payments/worldline.service';

function requirePickerId(req: Request): string {
  const id = req.pickerId;
  if (!id) throw Object.assign(new Error('Picker authentication required'), { statusCode: 401 });
  return id;
}

function clientIp(req: Request): string | undefined {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0]?.trim();
  return req.ip || req.socket?.remoteAddress || forwarded || undefined;
}

function clientWorkforceRole(req: Request) {
  return parseWorkforceRole(req.headers['x-selorg-client'])
    || parseWorkforceRole((req.body as { workforceRole?: unknown } | undefined)?.workforceRole);
}

function sendAuthResult(res: Response, result: authService.PickerAuthResult): void {
  if (!result.success) {
    const status = result.statusCode || 400;
    res.status(status).json(ResponseFormatter.error(result.message, status, null, { appCode: result.errorCode }));
    return;
  }
  const { errorCode: _e, statusCode: _s, ...data } = result;
  delete (data as { otp?: unknown }).otp;
  res.json(ResponseFormatter.success(data));
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

export async function sendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, preferredChannel, intent } = req.body;
    sendAuthResult(res, await authService.sendOtp(phone, {
      preferredChannel,
      intent,
      ip: clientIp(req),
      workforceRole: clientWorkforceRole(req),
    }));
  } catch (err) { next(err); }
}

export async function resendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, preferredChannel, intent } = req.body;
    sendAuthResult(res, await authService.resendOtp(phone, {
      preferredChannel,
      intent,
      ip: clientIp(req),
      workforceRole: clientWorkforceRole(req),
    }));
  } catch (err) { next(err); }
}

export async function verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, otp, preferredChannel, storeId, intent } = req.body;
    sendAuthResult(res, await authService.verifyOtp(phone, otp, {
      preferredChannel,
      storeId,
      intent,
      workforceRole: clientWorkforceRole(req),
      clientApp: clientAppRole(req),
      ip: clientIp(req),
    }));
  } catch (err) { next(err); }
}

export async function sendOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    sendAuthResult(res, await authService.sendOtpEmail(req.body.email, { intent: req.body.intent, ip: clientIp(req) }));
  } catch (err) { next(err); }
}

export async function resendOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    sendAuthResult(res, await authService.resendOtpEmail(req.body.email, { intent: req.body.intent, ip: clientIp(req) }));
  } catch (err) { next(err); }
}

export async function verifyOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, otp, intent } = req.body;
    sendAuthResult(res, await authService.verifyOtpEmail(email, otp, {
      intent,
      workforceRole: clientWorkforceRole(req),
      clientApp: clientAppRole(req),
      ip: clientIp(req),
    }));
  } catch (err) { next(err); }
}

export async function logout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await authService.logout(requirePickerId(req));
    res.json(ResponseFormatter.success({ ok: true }));
  } catch (err) { next(err); }
}

export async function refreshToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    sendAuthResult(res, await authService.refreshSession(requirePickerId(req)));
  } catch (err) { next(err); }
}

// ─── Profile ──────────────────────────────────────────────────────────────────

export async function getProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const preload = req.pickerDoc && String(req.pickerDoc._id || '') === pickerId ? req.pickerDoc : null;
    const profile = await appService.getAppProfile(pickerId, preload);
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

export async function updateProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const profile = await appService.updateAppProfile(requirePickerId(req), req.body);
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

export async function getRiderProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const preload = req.pickerDoc && String(req.pickerDoc._id || '') === pickerId ? req.pickerDoc : null;
    const profile = await profileService.getRiderProfile(pickerId, preload);
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

export async function updateRiderProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const profile = await profileService.updateRiderProfile(requirePickerId(req), req.body);
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

// ─── Shifts ───────────────────────────────────────────────────────────────────

export async function listAvailableShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { warehouseKey?: string; date?: string; dateFrom?: string; dateTo?: string };
    const shifts = await appService.listAvailableShiftCards(requirePickerId(req), q);
    res.json(ResponseFormatter.success(shifts));
  } catch (err) { next(err); }
}

export async function getMyShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const shifts = await shiftService.getMyShifts(requirePickerId(req));
    res.json(ResponseFormatter.success(shifts));
  } catch (err) { next(err); }
}

export async function selectShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await shiftService.selectShift(requirePickerId(req), req.body.shiftId);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function deselectShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await shiftService.deselectShift(requirePickerId(req), req.body.shiftId, req.body.reason);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function startShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const shiftId = req.body?.shiftId || req.params.shiftId;
    const result = await appService.startAppShift(requirePickerId(req), shiftId, req.body);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function endShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const shiftId = req.body?.shiftId || req.params.shiftId;
    const result = await appService.endAppShift(requirePickerId(req), shiftId, req.body);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function goOnline(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const location =
      req.body?.location &&
      typeof req.body.location.latitude === 'number' &&
      typeof req.body.location.longitude === 'number'
        ? {
            latitude: req.body.location.latitude,
            longitude: req.body.location.longitude,
          }
        : req.body?.latitude != null && req.body?.longitude != null
          ? { latitude: Number(req.body.latitude), longitude: Number(req.body.longitude) }
          : undefined;
    const pickerId = requirePickerId(req);
    const preload = req.pickerDoc && String(req.pickerDoc._id || '') === pickerId ? req.pickerDoc : null;
    const result = await shiftService.goOnline(pickerId, location, preload);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function goOffline(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const location =
      req.body?.location &&
      typeof req.body.location.latitude === 'number' &&
      typeof req.body.location.longitude === 'number'
        ? {
            latitude: req.body.location.latitude,
            longitude: req.body.location.longitude,
          }
        : req.body?.latitude != null && req.body?.longitude != null
          ? { latitude: Number(req.body.latitude), longitude: Number(req.body.longitude) }
          : undefined;
    const result = await shiftService.goOffline(requirePickerId(req), location);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function startBreak(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await breakService.startBreak(userId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function endBreak(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await breakService.endBreak(userId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getBreakStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await breakService.getBreakStatus(requirePickerId(req));
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function punchIn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.punchInApp(requirePickerId(req), req.body);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function punchOut(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.punchOutApp(requirePickerId(req), req.body);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const q = req.query as { month?: string; view?: string; page?: string; limit?: string };
    if (q.month || q.view === 'history' || !q.page) {
      res.json(ResponseFormatter.success(await appService.getWorkHistory(userId, q.month)));
      return;
    }
    const result = await pickerService.getAttendance(userId, parseInt(q.page || '1', 10) || 1, parseInt(q.limit || '20', 10) || 20);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Wallet ───────────────────────────────────────────────────────────────────

export async function getWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await dashboardService.getWalletBalance(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function getTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await appService.listPayoutTransactions(requirePickerId(req), page, limit);
    res.json(ResponseFormatter.paginated(result.items, result.total, result.page, result.limit));
  } catch (err) { next(err); }
}

export async function requestWithdrawal(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { amount, accountId, idempotencyKey } = req.body;
    const result = await appService.requestAppWithdrawal(requirePickerId(req), amount, accountId, idempotencyKey);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Documents ────────────────────────────────────────────────────────────────

export async function listDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await profileService.listKycDocuments(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function getKycStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await profileService.getKycStatus(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function uploadDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body || {};
    const riderType = String(body.type || body.documentType || '').toLowerCase();
    const isRiderKyc = ['aadhar', 'aadhaar', 'pan', 'dl', 'rc', 'ins'].includes(riderType);
    if (!isRiderKyc && (body.aadhaar || body.pan || body.number || !req.file)) {
      const doc = await appService.uploadWorkforceDocument(requirePickerId(req), body, req.file);
      res.status(201).json(ResponseFormatter.success(doc));
      return;
    }
    const doc = await profileService.uploadKycDocument(
      requirePickerId(req),
      req.body as { type: 'aadhar' | 'pan' | 'dl' | 'rc' | 'ins'; side?: 'front' | 'back'; fileName?: string; url?: string },
      req.file,
    );
    res.status(201).json(ResponseFormatter.success(doc));
  } catch (err) { next(err); }
}

export async function uploadFile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const stored = await appService.uploadGenericFile(requirePickerId(req), req.file, req.body);
    res.status(201).json(ResponseFormatter.success(stored));
  } catch (err) { next(err); }
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function getNotifications(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await appService.listNotificationViews(requirePickerId(req), page, limit);
    res.json(ResponseFormatter.paginated(result.items, result.total, result.page, result.limit));
  } catch (err) { next(err); }
}

export async function markNotificationRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    await pickerService.markNotificationRead(userId, req.params.notificationId);
    res.json(ResponseFormatter.success({ message: 'Notification marked as read' }));
  } catch (err) { next(err); }
}

// ─── Bank Accounts ────────────────────────────────────────────────────────────

export async function listBankAccounts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.listBankAccountViews(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function addBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const account = await appService.addBankAccountApp(requirePickerId(req), req.body || {});
    res.status(201).json(ResponseFormatter.success(account));
  } catch (err) { next(err); }
}

// ─── Training ─────────────────────────────────────────────────────────────────

export async function listTrainingVideos(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const videos = await appService.listTrainingModules(req.query.warehouseKey as string);
    res.json(ResponseFormatter.success(videos));
  } catch (err) { next(err); }
}

export async function updateTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { videoId, progress } = req.body;
    if (!videoId || progress == null) { res.status(400).json(ResponseFormatter.error('videoId and progress are required', 400)); return; }
    const result = await pickerService.updateTrainingProgress(userId, videoId, progress);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Work Locations ───────────────────────────────────────────────────────────

export async function listWorkLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { type?: string; lat?: string; lng?: string; radiusKm?: string };
    const hubs = await profileService.listHubs({
      type: q.type,
      lat: q.lat != null ? Number(q.lat) : undefined,
      lng: q.lng != null ? Number(q.lng) : undefined,
      radiusKm: q.radiusKm != null ? Number(q.radiusKm) : undefined,
    });
    res.json(ResponseFormatter.success(hubs));
  } catch (err) { next(err); }
}

// ─── Performance ──────────────────────────────────────────────────────────────

export async function getPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getPerformanceView(requirePickerId(req), req.query)));
  } catch (err) { next(err); }
}

// ─── Admin: Picker Management ─────────────────────────────────────────────────

export async function adminListPickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, search, warehouseKey, page, limit } = req.query as Record<string, string>;
    const result = await pickerService.listPickers({ status, search, warehouseKey, page: parseInt(page) || 1, limit: parseInt(limit) || 50 });
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminApprovePicker(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const approvedBy = req.user?.userId || 'system';
    const picker = await pickerService.approvePicker(req.params.pickerId, approvedBy);
    if (!picker) { res.status(404).json(ResponseFormatter.error('Picker not found', 404)); return; }
    res.json(ResponseFormatter.success(picker));
  } catch (err) { next(err); }
}

export async function adminRejectPicker(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { reason } = req.body;
    const picker = await pickerService.rejectPicker(req.params.pickerId, reason || 'Rejected by admin');
    if (!picker) { res.status(404).json(ResponseFormatter.error('Picker not found', 404)); return; }
    res.json(ResponseFormatter.success(picker));
  } catch (err) { next(err); }
}

export async function adminListWithdrawals(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, page, limit } = req.query as Record<string, string>;
    const result = await pickerService.listWithdrawalRequests({ status, page: parseInt(page) || 1, limit: parseInt(limit) || 20 });
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminProcessWithdrawal(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { action, rejectionReason, paymentReference } = req.body;
    const processedBy = req.user?.userId || 'system';
    const result = await pickerService.processWithdrawal(req.params.requestId, action, processedBy, rejectionReason, paymentReference);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminLiveAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await pickerService.getLiveAttendance(req.query.warehouseKey as string);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminListDevices(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, warehouseKey } = req.query as Record<string, string>;
    const devices = await pickerService.listPickerDevices({ status, warehouseKey });
    res.json(ResponseFormatter.success(devices));
  } catch (err) { next(err); }
}

export async function adminAssignDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { deviceId, userId } = req.body;
    if (!deviceId || !userId) { res.status(400).json(ResponseFormatter.error('deviceId and userId are required', 400)); return; }
    const result = await pickerService.assignDevice(deviceId, userId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminUnassignDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await pickerService.unassignDevice(req.params.deviceId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminReviewDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, rejectionReason } = req.body;
    const reviewedBy = req.user?.userId || 'system';
    if (!['approved', 'rejected'].includes(status)) { res.status(400).json(ResponseFormatter.error('status must be approved or rejected', 400)); return; }
    const doc = await pickerService.reviewDocument(req.params.documentId, status, reviewedBy, rejectionReason);
    if (!doc) { res.status(404).json(ResponseFormatter.error('Document not found', 404)); return; }
    res.json(ResponseFormatter.success(doc));
  } catch (err) { next(err); }
}

// ─── Config / Legal / FAQ ─────────────────────────────────────────────────────

export async function getPublicConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { platform?: string; appVersion?: string };
    res.json(ResponseFormatter.success(supportService.getPublicConfig(q)));
  } catch (err) { next(err); }
}

export async function getLegalConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.getLegalConfig()));
  } catch (err) { next(err); }
}

export async function getLegalTerms(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.getLegalTerms(req.query.version as string | undefined)));
  } catch (err) { next(err); }
}

export async function getLegalPrivacy(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.getLegalPrivacy(req.query.version as string | undefined)));
  } catch (err) { next(err); }
}

export async function listFAQ(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { category?: string; limit?: number };
    res.json(ResponseFormatter.success(await appService.listFaqItems(q.category, Number(q.limit) || 20)));
  } catch (err) { next(err); }
}

// ─── User Profile extras ──────────────────────────────────────────────────────

export async function getLinkStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ linked: false, userId })); } catch (err) { next(err); }
}

export async function getUserContract(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, contract: null })); } catch (err) { next(err); }
}

export async function updateUserContract(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ updated: true, ...req.body })); } catch (err) { next(err); }
}

export async function getEmployment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, employment: {} })); } catch (err) { next(err); }
}

export async function updateEmployment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ updated: true, ...req.body })); } catch (err) { next(err); }
}

export async function getProfileOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getProfileOverview(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function setLocationType(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.setLocationType(requirePickerId(req), req.body.locationType)));
  } catch (err) { next(err); }
}

export async function setUpi(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.setUpi(requirePickerId(req), req.body.upiId || req.body.upi)));
  } catch (err) { next(err); }
}

// ─── Onboarding ───────────────────────────────────────────────────────────────

export async function getOnboardingState(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    await appService.autoApproveSubmittedPicker(pickerId);
    const [pickerState, riderState] = await Promise.all([
      appService.getAppOnboardingState(pickerId),
      profileService.getOnboardingState(pickerId),
    ]);
    // Superset: rider fields (`status`, `applicationId`, `steps`, `documents`,
    // `kit`, `training`, `hub`) plus picker fields (`state`, `step`,
    // `completedSteps`, `submittedForReviewAt`) so neither app loses its contract.
    res.json(ResponseFormatter.success({
      ...pickerState,
      ...riderState,
      state: pickerState.state,
      step: pickerState.step,
      completedSteps: pickerState.completedSteps,
      submittedForReviewAt: pickerState.submittedForReviewAt,
      rejectionReason: pickerState.rejectionReason || riderState.rejectionReason || null,
      accountStatus: pickerState.accountStatus,
      statusMessage: pickerState.statusMessage,
      verification: pickerState.verification,
      nextAction: pickerState.nextAction,
      bankDetailsComplete: pickerState.bankDetailsComplete,
      deviceCollected: pickerState.deviceCollected,
      canReapply: pickerState.canReapply,
      onboardingComplete: pickerState.onboardingComplete,
      canEnterApp: pickerState.canEnterApp,
      missingSteps: pickerState.missingSteps,
    }));
  } catch (err) { next(err); }
}

export async function submitOnboarding(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const appRole = clientAppRole(req);
    const accountRole = req.picker?.workforceRole;
    // Rider applications keep the five-step rider submit. Picker App accounts
    // persist the picker wizard (profile, work, KYC, face, bank).
    if (appRole === 'rider' || accountRole === 'rider') {
      const result = await profileService.submitOnboarding(pickerId, req.body);
      res.status(201).json(ResponseFormatter.success(result));
      return;
    }
    const result = await appService.submitPickerApplication(pickerId);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function resubmitForReview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { PickerUser } = await import('../picker/picker.models');
    const picker = await PickerUser.findById(pickerId).select('status').lean() as any;
    if (!picker) { res.status(404).json(ResponseFormatter.error('Picker not found', 404)); return; }
    if (picker.status !== 'DOCS_REQUIRED') { res.status(400).json(ResponseFormatter.error('Not in docs_required state', 400)); return; }
    await PickerUser.findByIdAndUpdate(pickerId, { $set: { status: 'PENDING' }, $unset: { infoRequest: 1 } });
    res.json(ResponseFormatter.success({ resubmitted: true }));
  } catch (err) { next(err); }
}

export async function acknowledgeKit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await profileService.acknowledgeKit(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

// ─── Shift extras ─────────────────────────────────────────────────────────────

export async function getShiftReadiness(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { lat?: string; lng?: string; accuracyM?: string; shiftId?: string };
    const lat = q.lat != null && q.lat !== '' ? Number(q.lat) : undefined;
    const lng = q.lng != null && q.lng !== '' ? Number(q.lng) : undefined;
    const coords = lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)
      ? { latitude: lat, longitude: lng }
      : undefined;
    res.json(ResponseFormatter.success(await appService.getShiftReadiness(
      requirePickerId(req),
      coords,
      q.accuracyM != null ? Number(q.accuracyM) : undefined,
      typeof q.shiftId === 'string' ? q.shiftId : undefined,
    )));
  } catch (err) { next(err); }
}

// ─── Attendance extras ────────────────────────────────────────────────────────

export async function getAttendanceSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getAttendanceSummary(requirePickerId(req), req.query.month as string)));
  } catch (err) { next(err); }
}

export async function getAttendanceStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getAttendanceStats(requirePickerId(req), req.query.month as string)));
  } catch (err) { next(err); }
}

// ─── Wallet extras ────────────────────────────────────────────────────────────

export async function getWalletBalance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getWalletBalanceView(requirePickerId(req), req.query.month as string)));
  } catch (err) { next(err); }
}

export async function getEarningsBreakdown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { period?: 'today' | 'week' | 'month' | 'custom'; dateFrom?: string; dateTo?: string };
    res.json(ResponseFormatter.success(await dashboardService.getEarningsSummary(requirePickerId(req), {
      period: q.period || 'week',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
    })));
  } catch (err) { next(err); }
}

export async function getEarningsDashboard(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { getRiderEarningsDashboard } = await import('../rider-earnings/earnings-dashboard.service');
    res.json(ResponseFormatter.success(await getRiderEarningsDashboard(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function listMyPayouts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { listWeeklyPayouts } = await import('../rider-earnings/weekly-payout.service');
    res.json(ResponseFormatter.success(await listWeeklyPayouts({
      riderId: requirePickerId(req),
      page: 1,
      limit: 20,
    })));
  } catch (err) { next(err); }
}

export async function getWalletHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { period?: 'today' | 'week' | 'month'; dateFrom?: string; dateTo?: string; limit?: number };
    res.json(ResponseFormatter.success(await dashboardService.getDailyEarnings(requirePickerId(req), {
      period: q.period || 'week',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      limit: Number(q.limit) || 7,
    })));
  } catch (err) { next(err); }
}

export async function getTransactionById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getPayoutTransaction(requirePickerId(req), req.params.transactionId)));
  } catch (err) { next(err); }
}

export async function getWithdrawalRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getAppWithdrawalRequest(requirePickerId(req), req.params.requestId)));
  } catch (err) { next(err); }
}

// ─── Notifications extras ─────────────────────────────────────────────────────

export async function markAllNotificationsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const modified = await pickerService.markAllNotificationsRead(userId);
    res.json(ResponseFormatter.success({ userId, marked: modified }));
  } catch (err) { next(err); }
}

// ─── Bank Account extras ──────────────────────────────────────────────────────

export async function verifyBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.verifyBankAccountApp(requirePickerId(req), req.body || {})));
  } catch (err) { next(err); }
}

export async function updateBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.updateBankAccountApp(requirePickerId(req), req.params.accountId, req.body || {})));
  } catch (err) { next(err); }
}

export async function setBankAccountDefault(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.setDefaultBankAccount(requirePickerId(req), req.params.accountId)));
  } catch (err) { next(err); }
}

export async function deleteBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.deleteBankAccountApp(requirePickerId(req), req.params.accountId)));
  } catch (err) { next(err); }
}

// ─── Training extras ──────────────────────────────────────────────────────────

export async function getTrainingVideoById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const videos = await pickerService.listTrainingVideos();
    const video = (videos as Array<{ videoId?: string; _id?: unknown }>).find(
      (v) => String(v.videoId) === req.params.videoId || String(v._id) === req.params.videoId,
    );
    if (!video) {
      res.status(404).json(ResponseFormatter.error('Training video not found', 404));
      return;
    }
    res.json(ResponseFormatter.success(video));
  } catch (err) { next(err); }
}

export async function trackWatchProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { videoId, progress } = req.body;
    const result = await pickerService.updateTrainingProgress(requirePickerId(req), videoId, progress);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function completeTrainingVideo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await pickerService.updateTrainingProgress(requirePickerId(req), req.params.videoId, 100);
    res.json(ResponseFormatter.success({ ...result, videoId: req.params.videoId, completed: true }));
  } catch (err) { next(err); }
}

export async function completeTrainingModule(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await pickerService.updateTrainingProgress(requirePickerId(req), req.params.moduleId, 100);
    res.json(ResponseFormatter.success({ ...result, moduleId: req.params.moduleId, completed: true }));
  } catch (err) { next(err); }
}

export async function getTrainingUserProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getTrainingUserProgress(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function getTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const user = await pickerService.getProfile(userId) as { trainingProgress?: Record<string, number>; trainingCompleted?: boolean } | null;
    const videos = await pickerService.listTrainingVideos() as unknown as Array<{ videoId: string }>;
    const tp = user?.trainingProgress || {};
    const completed = videos.filter((v) => (tp[v.videoId] || 0) >= 100).length;
    const percentage = videos.length ? Math.round((completed / videos.length) * 100) : 0;
    res.json(ResponseFormatter.success({
      userId,
      percentage,
      trainingCompleted: Boolean(user?.trainingCompleted),
    }));
  } catch (err) { next(err); }
}

export async function submitTrainingAssessment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, passed: false, score: 0 })); } catch (err) { next(err); }
}

// ─── Locations ────────────────────────────────────────────────────────────────

export async function getCurrentLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const profile = await pickerService.getProfile(userId) as { gpsLocation?: unknown } | null;
    res.json(ResponseFormatter.success({ userId, location: profile?.gpsLocation || null }));
  } catch (err) { next(err); }
}

export async function getLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const hubs = await profileService.listHubs({});
    res.json(ResponseFormatter.success({ locations: hubs, stores: hubs }));
  } catch (err) { next(err); }
}

export async function getNearestLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { latitude, longitude, lat, lng } = req.body || {};
    const hubs = await profileService.listHubs({
      lat: Number(latitude ?? lat),
      lng: Number(longitude ?? lng),
    });
    res.json(ResponseFormatter.success({ location: hubs[0] || null }));
  } catch (err) { next(err); }
}

export async function getStoresNearby(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { lat?: string; lng?: string; radiusKm?: string; type?: string };
    const hubs = await profileService.listHubs({
      type: q.type,
      lat: q.lat != null ? Number(q.lat) : undefined,
      lng: q.lng != null ? Number(q.lng) : undefined,
      radiusKm: q.radiusKm != null ? Number(q.radiusKm) : undefined,
    });
    res.json(ResponseFormatter.success({ stores: hubs, locations: hubs }));
  } catch (err) { next(err); }
}

export async function getLocationById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await profileService.getHubById(req.params.locationId)));
  } catch (err) { next(err); }
}

export async function validateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { latitude, longitude, lat, lng, hubId, locationId } = req.body || {};
    const hubKey = hubId || locationId;
    if (hubKey) {
      await profileService.getHubById(String(hubKey));
      res.json(ResponseFormatter.success({ valid: true, hubId: String(hubKey) }));
      return;
    }
    const hubs = await profileService.listHubs({
      lat: Number(latitude ?? lat),
      lng: Number(longitude ?? lng),
      radiusKm: 25,
    });
    res.json(ResponseFormatter.success({ valid: hubs.length > 0, location: hubs[0] || null }));
  } catch (err) { next(err); }
}

export async function setUserLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const hubId = req.body?.hubId || req.body?.locationId || req.body?.warehouseKey;
    if (!hubId) {
      res.status(400).json(ResponseFormatter.error('hubId is required', 400, null, { appCode: 'VALIDATION_ERROR' }));
      return;
    }
    const result = await appService.registerAtLocation(
      requirePickerId(req),
      { ...(req.body || {}), hubId: String(hubId) },
    );
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function trackUserLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await orderService.trackLocation(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

export async function ensureDarkstoreVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: false })); } catch (err) { next(err); }
}

export async function setDarkstoreFromCurrentLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.registerAtLocation(requirePickerId(req), req.body || {})));
  } catch (err) { next(err); }
}

export async function saveDarkstoreGps(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ saved: true })); } catch (err) { next(err); }
}

// ─── Performance extras ───────────────────────────────────────────────────────

export async function getPerformanceSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getPerformanceView(requirePickerId(req), req.query)));
  } catch (err) { next(err); }
}

export async function getPerformanceHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getPerformanceHistoryView(requirePickerId(req), req.query.month as string)));
  } catch (err) { next(err); }
}

// ─── Dark Store Login ─────────────────────────────────────────────────────────

export async function registerAtDarkStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.registerAtLocation(requirePickerId(req), req.body || {}, { requireOnSite: true })));
  } catch (err) { next(err); }
}

export async function getStoreOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, otp: null })); } catch (err) { next(err); }
}

// ─── Devices ──────────────────────────────────────────────────────────────────

export async function getAssignedDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.getAssignedDeviceView(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function acknowledgeDeviceCollection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.confirmDeviceCollection(requirePickerId(req), req.body?.deviceId)));
  } catch (err) { next(err); }
}

export async function returnDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.returnAssignedDevice(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

export async function uploadDeviceConditionPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ uploaded: true, url: null })); } catch (err) { next(err); }
}

// ─── Heartbeat / Presence ─────────────────────────────────────────────────────

export async function postHeartbeat(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.postHeartbeat(requirePickerId(req), req.body?.batteryLevel)));
  } catch (err) { next(err); }
}

export async function postPresencePing(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.postPresencePing(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function registerPushToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.registerPushToken(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

export async function unregisterPushToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.unregisterPushToken(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

// ─── Account ──────────────────────────────────────────────────────────────────

export async function requestAccountDeletion(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.requestAccountDeletion(requirePickerId(req), req.body?.reason)));
  } catch (err) { next(err); }
}

// ─── Samples ──────────────────────────────────────────────────────────────────

export async function listSamples(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ samples: [] })); } catch (err) { next(err); }
}

export async function getSampleById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ id: req.params.id })); } catch (err) { next(err); }
}

export async function createSample(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(req.body)); } catch (err) { next(err); }
}

// ─── Shared Orders ────────────────────────────────────────────────────────────

export async function getSharedOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { scope?: 'available' | 'mine' | 'all'; page?: number; limit?: number };
    const pickerId = requirePickerId(req);
    // Reuse auth-loaded picker fields when present — auth middleware already enforced session/role/status.
    const preload = req.picker && req.picker.id === pickerId
      ? {
          isOnline: Boolean(req.picker.isOnline),
          currentLocationId: req.picker.currentLocationId ?? null,
          deliveryMode: req.picker.deliveryMode,
          vehicleType: req.picker.vehicleType ?? null,
          isAppReviewDemo: req.picker.isAppReviewDemo === true,
        }
      : null;
    res.json(ResponseFormatter.success(await orderService.listAvailableOrders(pickerId, {
      scope: q.scope || 'all',
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    }, preload)));
  } catch (err) { next(err); }
}

export async function getCompletedSharedOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { type?: 'all' | 'standard' | 'bulk'; dateFrom?: string; dateTo?: string; page?: number; limit?: number };
    res.json(ResponseFormatter.success(await orderService.listDeliveryHistory(requirePickerId(req), {
      type: q.type || 'all',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    })));
  } catch (err) { next(err); }
}

export async function getAssignOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  return getSharedOrders(req, res, next);
}

export async function getSharedOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await orderService.getOrderDetail(req.params.orderId, requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function updateSharedOrderStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { result } = await withIdempotency(
      pickerId,
      `order:${req.params.orderId}:status:${req.body.status}`,
      readIdempotencyKey(req),
      () => orderService.updateOrderStatus(pickerId, req.params.orderId, req.body),
    );
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function completeSharedOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { result } = await withIdempotency(
      pickerId,
      `order:${req.params.orderId}:complete`,
      readIdempotencyKey(req),
      () => orderService.completeDelivery(pickerId, req.params.orderId, req.body),
    );
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function uploadOrderProofPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.file) {
      res.status(400).json(ResponseFormatter.error('A photo is required', 400, null, { appCode: 'VALIDATION_ERROR' }));
      return;
    }
    const result = await orderService.uploadProofPhoto(requirePickerId(req), req.params.orderId, req.file, req.body);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Issues ───────────────────────────────────────────────────────────────────

export async function reportIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.reportIssue(requirePickerId(req), req.body || {}, clientAppRole(req));
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Verify ───────────────────────────────────────────────────────────────────

export async function verifyFace(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await appService.submitFaceVerification(
      requirePickerId(req),
      req.body?.imageUrl || req.body?.url,
    )));
  } catch (err) { next(err); }
}

// ─── Didit ────────────────────────────────────────────────────────────────────

export async function createDiditSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success({ sessionId: null })); } catch (err) { next(err); }
}

export async function getDiditStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, status: 'pending' })); } catch (err) { next(err); }
}

export async function handleDiditWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ received: true })); } catch (err) { next(err); }
}

// ─── Support ──────────────────────────────────────────────────────────────────

export async function listSupportTickets(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { status?: string; page?: number; limit?: number };
    const result = await supportService.listSupportTickets(requirePickerId(req), {
      status: q.status || 'all',
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    });
    res.json(ResponseFormatter.paginated(result.tickets, result.total, result.page, result.limit));
  } catch (err) { next(err); }
}

/** Which worker app sent the request (`X-Selorg-Client`), used to route support to the right queue. */
function clientAppRole(req: Request): 'picker' | 'rider' | undefined {
  const raw = String(req.headers['x-selorg-client'] || '').trim().toLowerCase();
  return raw === 'picker' || raw === 'rider' ? raw : undefined;
}

export async function createSupportTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.createPickerTicket(requirePickerId(req), req.body || {}, clientAppRole(req));
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getHomeSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { lat?: string; lng?: string; accuracyM?: string };
    const lat = q.lat != null ? Number(q.lat) : undefined;
    const lng = q.lng != null ? Number(q.lng) : undefined;
    const coords = lat != null && lng != null && !Number.isNaN(lat) && !Number.isNaN(lng)
      ? { latitude: lat, longitude: lng }
      : undefined;
    res.json(ResponseFormatter.success(await appService.getHomeSummary(
      requirePickerId(req),
      coords,
      q.accuracyM != null ? Number(q.accuracyM) : undefined,
    )));
  } catch (err) { next(err); }
}

export async function getChatMessages(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { since?: string; limit?: number };
    res.json(ResponseFormatter.success(await supportService.getChatMessages(requirePickerId(req), {
      since: q.since ? new Date(q.since) : undefined,
      limit: Number(q.limit) || 50,
    }, clientAppRole(req))));
  } catch (err) { next(err); }
}

export async function sendChatMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await supportService.sendChatMessage(requirePickerId(req), req.body, clientAppRole(req));
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getDeliveryChatMessages(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const q = req.query as { limit?: string; before?: string };
    const messages = await deliveryChatService.listMessages(orderId, {
      limit: q.limit ? Number(q.limit) : 50,
      before: q.before,
    });
    res.json(ResponseFormatter.success(messages));
  } catch (err) { next(err); }
}

export async function sendDeliveryChatMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const { body, clientMessageId } = req.body as { body: string; clientMessageId?: string };
    const result = await deliveryChatService.sendMessage({
      orderId,
      senderType: 'rider',
      senderId: requirePickerId(req),
      body,
      clientMessageId,
    });
    res.status(result.duplicate ? 200 : 201).json(ResponseFormatter.success(result.message));
  } catch (err) { next(err); }
}

export async function callCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const pickerId = requirePickerId(req);

    const { Order } = await import('../orders/order.model');
    const mongoose = await import('mongoose');
    const idFilter = mongoose.isValidObjectId(orderId)
      ? { $or: [{ _id: orderId }, { orderNumber: orderId }] }
      : { orderNumber: orderId };
    const order = await Order.findOne({
      $and: [
        idFilter,
        { $or: [{ pickerId }, { riderId: pickerId }] },
      ],
    })
      .populate<{ userId: { mobile?: string; phone?: string } }>(
        'userId',
        'mobile phone',
      )
      .lean();

    if (!order) {
      res.status(404).json(ResponseFormatter.error('Order not found or not assigned to you', 404));
      return;
    }

    const stage = String((order as { riderStage?: string }).riderStage || '');
    if (!['accepted', 'at_store', 'picked_up'].includes(stage)) {
      res.status(409).json(ResponseFormatter.error(
        'You can call the customer only while this delivery is in progress.',
        409,
        null,
        { appCode: 'CALL_NOT_ALLOWED' },
      ));
      return;
    }

    const customer = order.userId as { mobile?: string; phone?: string } | null;
    const customerPhone =
      customer?.mobile || customer?.phone || (order as any).customerPhone || '';

    if (!customerPhone) {
      res.status(422).json(ResponseFormatter.error('Customer phone not available for this order', 422));
      return;
    }

    // Fetch rider's own phone number.
    const { PickerUser } = await import('./picker.models');
    const rider = await PickerUser.findById(pickerId)
      .select('phone phoneIsPlaceholder')
      .lean<{ phone?: string; phoneIsPlaceholder?: boolean } | null>();
    if (!rider?.phone || rider.phoneIsPlaceholder) {
      res.status(422).json(ResponseFormatter.error('Rider phone number not registered', 422));
      return;
    }

    // Normalise both numbers to E.164.
    const { dialablePhone } = await import('./picker.format');
    const riderE164 = dialablePhone(rider.phone);
    const customerE164 = dialablePhone(customerPhone);

    if (!riderE164 || !customerE164) {
      res.status(422).json(ResponseFormatter.error('Could not parse phone numbers', 422));
      return;
    }

    const { initiateCall, isExotelConfigured } = await import('./call-masking.service');

    if (!isExotelConfigured()) {
      // Exotel not set up — return a clear error so the app can show a fallback.
      res.status(503).json(ResponseFormatter.error('Masked calling not configured', 503, 'CALL_MASKING_UNAVAILABLE'));
      return;
    }

    const result = await initiateCall(riderE164, customerE164);
    res.json(ResponseFormatter.success({ callSid: result.callSid, status: result.status }));
  } catch (err) { next(err); }
}

export async function getDashboardToday(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await dashboardService.getTodayDashboard(requirePickerId(req), req.query.date as string | undefined)));
  } catch (err) { next(err); }
}

export async function getIncentivesToday(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await dashboardService.getTodayIncentive(requirePickerId(req), req.query.date as string | undefined)));
  } catch (err) { next(err); }
}

export async function getCashSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await cashService.getCashSummary(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function listCashTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { type?: string; dateFrom?: string; dateTo?: string; page?: number; limit?: number };
    res.json(ResponseFormatter.success(await cashService.listCashTransactions(requirePickerId(req), {
      type: q.type,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    })));
  } catch (err) { next(err); }
}

export async function recordCashDeposit(_req: Request, res: Response): Promise<void> {
  res.status(400).json(ResponseFormatter.error(
    'Floating cash must be paid through Worldline. Start a deposit session and finish checkout.',
    400,
  ));
}

export async function startCashDepositSession(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await worldlineService.createFloatCashSession(requirePickerId(req), req.body);
    if ('error' in result) {
      res.status(400).json(ResponseFormatter.error(result.error, 400));
      return;
    }
    res.status(200).json(ResponseFormatter.success(result.data));
  } catch (err) { next(err); }
}

export async function completeCashDeposit(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { orderId, txnId, response } = req.body as { orderId: string; txnId: string; response: unknown };
    const result = await worldlineService.completePayment(pickerId, { orderId, txnId, response });
    if ('error' in result) {
      const status = result.statusCode || 400;
      res.status(status).json(ResponseFormatter.error(result.error, status, result.data));
      return;
    }
    const deposit = await cashService.findDepositByGatewayTxn(pickerId, txnId);
    const cashInHand = await cashService.getCashInHand(pickerId);
    res.status(200).json(ResponseFormatter.success({ ...result.data, deposit, cashInHand }));
  } catch (err) { next(err); }
}

export async function getCashDepositStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const orderId = String(req.query.orderId || '');
    const result = await worldlineService.getStatus(pickerId, { orderId });
    if ('error' in result) {
      res.status(400).json(ResponseFormatter.error(result.error, 400));
      return;
    }
    const latest = result.data.latestPayment as { txnId?: string } | undefined;
    const txnId = String(latest?.txnId || '');
    const deposit = txnId ? await cashService.findDepositByGatewayTxn(pickerId, txnId) : null;
    const cashInHand = await cashService.getCashInHand(pickerId);
    res.status(200).json(ResponseFormatter.success({ ...result.data, deposit, cashInHand, settled: Boolean(deposit) }));
  } catch (err) { next(err); }
}

export async function getPreferences(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.getPreferences(requirePickerId(req))));
  } catch (err) { next(err); }
}

export async function updatePreferences(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.updatePreferences(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

export async function getCancelReasons(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await supportService.getCancelReasons(req.query.context as 'standard' | 'bulk')));
  } catch (err) { next(err); }
}

export async function getBulkBatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await bulkService.getCurrentBatch(requirePickerId(req), req.query.batchId as string | undefined)));
  } catch (err) { next(err); }
}

export async function loadBulkBag(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await bulkService.loadBag(requirePickerId(req), req.body)));
  } catch (err) { next(err); }
}

export async function startBulkBatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { result } = await withIdempotency(pickerId, 'bulk:start', readIdempotencyKey(req), () => bulkService.startBatch(pickerId, req.body));
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function arriveBulkStop(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await bulkService.arriveAtStop(requirePickerId(req), req.params.stopId, req.body)));
  } catch (err) { next(err); }
}

export async function uploadBulkStopPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.file) {
      res.status(400).json(ResponseFormatter.error('A photo is required', 400, null, { appCode: 'VALIDATION_ERROR' }));
      return;
    }
    const result = await bulkService.uploadStopPhoto(requirePickerId(req), req.params.stopId, req.file, req.body);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function deliverBulkStop(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { result } = await withIdempotency(
      pickerId,
      `bulk:deliver:${req.params.stopId}`,
      readIdempotencyKey(req),
      () => bulkService.deliverStop(pickerId, req.params.stopId, req.body),
    );
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function failBulkStop(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { result } = await withIdempotency(
      pickerId,
      `bulk:fail:${req.params.stopId}`,
      readIdempotencyKey(req),
      () => bulkService.failStop(pickerId, req.params.stopId, req.body),
    );
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function listBulkBatches(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = req.query as { status?: 'completed' | 'cancelled' | 'all'; dateFrom?: string; dateTo?: string; page?: number; limit?: number };
    res.json(ResponseFormatter.success(await bulkService.listBatches(requirePickerId(req), {
      status: q.status || 'completed',
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      page: Number(q.page) || 1,
      limit: Number(q.limit) || 20,
    })));
  } catch (err) { next(err); }
}

export async function getBulkBatchDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await bulkService.getBatchDetail(requirePickerId(req), req.params.batchId)));
  } catch (err) { next(err); }
}

// ─── Admin: Extended Picker Ops ───────────────────────────────────────────────

export async function adminGetPickerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await pickerService.getPickerById(req.params.id);
    if (!picker) { res.status(404).json(ResponseFormatter.error('Picker not found', 404)); return; }
    res.json(ResponseFormatter.success(picker));
  } catch (err) { next(err); }
}

export async function adminUpdatePickerStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const picker = await pickerService.updatePickerStatus(req.params.id, req.body.status, req.user?.userId || 'system');
    if (!picker) { res.status(404).json(ResponseFormatter.error('Picker not found', 404)); return; }
    res.json(ResponseFormatter.success(picker));
  } catch (err) { next(err); }
}

export async function adminUpdateAssignment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.pickerId, assignment: req.body })); } catch (err) { next(err); }
}

export async function adminSendPickerPush(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.pickerId, sent: true })); } catch (err) { next(err); }
}

export async function adminGetPickerActionLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.id, logs: [] })); } catch (err) { next(err); }
}

export async function adminGetPickerTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.id, progress: [] })); } catch (err) { next(err); }
}

export async function adminGetFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.id, verified: false })); } catch (err) { next(err); }
}

export async function adminLinkHHD(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.id, linked: true, hhdId: req.body.hhdId })); } catch (err) { next(err); }
}

export async function adminUnlinkHHD(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ pickerId: req.params.id, unlinked: true })); } catch (err) { next(err); }
}

/** Maps the dashboard's approve/reject vocabulary onto the stored status. */
function parsePayoutDecision(body: unknown): 'verified' | 'rejected' | null {
  const raw = String((body as { status?: unknown; decision?: unknown })?.status
    ?? (body as { decision?: unknown })?.decision ?? '').toLowerCase();
  if (raw === 'verified' || raw === 'approved' || raw === 'approve') return 'verified';
  if (raw === 'rejected' || raw === 'reject') return 'rejected';
  return null;
}

export async function adminListPayoutVerifications(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, search, page, limit } = req.query as Record<string, string>;
    if (status && !['pending', 'verified', 'rejected'].includes(status)) {
      res.status(400).json(ResponseFormatter.error('status must be pending, verified or rejected', 400));
      return;
    }
    const result = await pickerService.listPayoutVerifications({
      status: status as pickerService.PayoutMethodStatus | undefined,
      search,
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 50,
    });
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminReviewBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decision = parsePayoutDecision(req.body);
    if (!decision) { res.status(400).json(ResponseFormatter.error('status must be verified or rejected', 400)); return; }
    const reviewedBy = req.user?.userId || 'system';
    const result = await pickerService.reviewBankAccount(
      req.params.id,
      req.params.accountId,
      decision,
      reviewedBy,
      req.body.rejectionReason || req.body.note,
    );
    if (!result) { res.status(404).json(ResponseFormatter.error('Bank account not found', 404)); return; }
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminReviewUpiPayout(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decision = parsePayoutDecision(req.body);
    if (!decision) { res.status(400).json(ResponseFormatter.error('status must be verified or rejected', 400)); return; }
    const reviewedBy = req.user?.userId || 'system';
    const result = await pickerService.reviewUpiPayout(
      req.params.id,
      decision,
      reviewedBy,
      req.body.rejectionReason || req.body.note,
    );
    if (!result) { res.status(404).json(ResponseFormatter.error('No UPI ID submitted for this picker', 404)); return; }
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminOverrideFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const overriddenBy = req.user?.userId || 'system';
    res.json(ResponseFormatter.success({ pickerId: req.params.id, overridden: true, overriddenBy }));
  } catch (err) { next(err); }
}

export async function adminGetAttendanceByMonth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { month, year, warehouseKey } = req.query as Record<string, string>;
    res.json(ResponseFormatter.success({ month, year, warehouseKey, attendance: [] }));
  } catch (err) { next(err); }
}

// ─── Admin: Roster ────────────────────────────────────────────────────────────

export async function adminGetRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.getAdminRoster(req.query.date as string | undefined);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminGetAvailablePickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { shift, date } = req.query as Record<string, string>;
    if (!shift) { res.status(400).json(ResponseFormatter.error('shift is required', 400)); return; }
    const result = await appService.getAvailablePickersForShift(shift, date);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminAssignRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, shiftName, shiftTime, rosterDate } = req.body;
    if (!pickerId || !shiftName) { res.status(400).json(ResponseFormatter.error('pickerId and shiftName are required', 400)); return; }
    const result = await appService.assignPickerToRoster(pickerId, shiftName, shiftTime, rosterDate);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminRemoveRoster(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { pickerId, shiftName } = req.body;
    if (!pickerId || !shiftName) { res.status(400).json(ResponseFormatter.error('pickerId and shiftName are required', 400)); return; }
    const result = await appService.removePickerFromRoster(pickerId, shiftName);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Admin: Earnings ──────────────────────────────────────────────────────────

export async function adminGetPickerEarnings(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await appService.getAdminPickerEarnings();
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function adminExportAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ exported: true })); } catch (err) { next(err); }
}

export async function adminListAgencies(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ agencies: [], total: 0 })); } catch (err) { next(err); }
}

export async function adminCreateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success(req.body)); } catch (err) { next(err); }
}

export async function adminDeactivateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ agencyId: req.params.agencyId, status: 'inactive' })); } catch (err) { next(err); }
}

export async function adminActivateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ agencyId: req.params.agencyId, status: 'active' })); } catch (err) { next(err); }
}

export async function adminListStoreShiftSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ storeId: req.params.storeId, slots: [] })); } catch (err) { next(err); }
}

export async function adminCreateStoreShiftSlot(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.status(201).json(ResponseFormatter.success({ storeId: req.params.storeId, ...req.body })); } catch (err) { next(err); }
}

// ─── Admin: PickerShift slot management ──────────────────────────────────────

export async function adminListPickerShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { date, warehouseKey, status } = req.query as Record<string, string>;
    const query: Record<string, unknown> = {};
    if (warehouseKey) query.warehouseKey = warehouseKey;
    if (status) query.status = status;
    if (date) {
      const day = parseHubDate(date) || new Date(date);
      query.$or = [{ date: { $gte: hubDayStart(day), $lte: hubDayEnd(day) } }, { date: null }, { date: { $exists: false } }];
    }
    const { PickerShift, PickerShiftAssignment } = await import('./picker.models');
    const shifts = await PickerShift.find(query).sort({ startTime: 1 }).lean();
    const ids = shifts.map((s: any) => s._id);
    const counts = ids.length
      ? await PickerShiftAssignment.aggregate([
          { $match: { shiftId: { $in: ids }, status: { $in: ['ASSIGNED', 'STARTED'] } } },
          { $group: { _id: '$shiftId', count: { $sum: 1 } } },
        ])
      : [];
    const countMap = new Map(counts.map((r: any) => [String(r._id), r.count]));
    const slots = shifts.map((s: any) => ({
      id: String(s._id),
      name: s.name,
      date: s.date ? hubDateKey(new Date(s.date)) : null,
      startTime: s.startTime,
      endTime: s.endTime,
      warehouseKey: s.warehouseKey,
      capacity: s.capacity,
      bookedCount: countMap.get(String(s._id)) || 0,
      basePay: s.basePay,
      hasIncentive: s.hasIncentive,
      isSurge: s.isSurge,
      status: s.status,
    }));
    res.json(ResponseFormatter.success({ shifts: slots, total: slots.length }));
  } catch (err) { next(err); }
}

export async function adminCreatePickerShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { name, date, startTime, endTime, warehouseKey, capacity, basePay, hasIncentive, isSurge } = req.body;
    if (!name || !startTime || !endTime) {
      res.status(400).json(ResponseFormatter.error('name, startTime, endTime are required', 400));
      return;
    }
    const { PickerShift } = await import('./picker.models');
    const shift = await PickerShift.create({
      name,
      date: date ? parseHubDate(date) || new Date(date) : undefined,
      startTime,
      endTime,
      warehouseKey: warehouseKey || undefined,
      capacity: capacity ?? 10,
      basePay: basePay ?? null,
      hasIncentive: hasIncentive ?? true,
      isSurge: isSurge ?? false,
      status: 'SCHEDULED',
      breakDuration: 0,
    });
    // Tell the hub's pickers a new slot is open (in-app notification + live event).
    await shiftService.announceNewShift(shift.toObject()).catch(() => undefined);
    res.status(201).json(ResponseFormatter.success({
      id: String(shift._id),
      name: shift.name,
      date: shift.date ? hubDateKey(new Date(shift.date)) : null,
      startTime: shift.startTime,
      endTime: shift.endTime,
      warehouseKey: shift.warehouseKey,
      capacity: shift.capacity,
      status: shift.status,
    }));
  } catch (err) { next(err); }
}

export async function adminUpdatePickerShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { PickerShift } = await import('./picker.models');
    const body = (req.body || {}) as Record<string, unknown>;
    const editable = ['name', 'startTime', 'endTime', 'warehouseKey', 'capacity', 'basePay', 'hasIncentive', 'isSurge', 'breakDuration'];
    const update: Record<string, unknown> = {};
    for (const key of editable) if (body[key] !== undefined) update[key] = body[key];
    if (body.date !== undefined) update.date = body.date ? parseHubDate(String(body.date)) || new Date(String(body.date)) : null;
    // ACTIVE / COMPLETED follow the slot's start / end time (lifecycle sweep); admins may only cancel or reopen.
    if (body.status !== undefined) {
      const status = String(body.status).toUpperCase();
      if (status !== 'SCHEDULED' && status !== 'CANCELLED') {
        res.status(400).json(ResponseFormatter.error('status can only be set to SCHEDULED or CANCELLED', 400));
        return;
      }
      update.status = status;
    }
    if ('startTime' in update || 'endTime' in update || 'date' in update || update.status === 'SCHEDULED') {
      update.startAt = null;
      update.endAt = null;
    }
    const before = await PickerShift.findById(req.params.shiftId).select('name date startTime endTime warehouseKey status').lean() as any;
    const shift = await PickerShift.findByIdAndUpdate(req.params.shiftId, { $set: update }, { new: true });
    if (!shift) { res.status(404).json(ResponseFormatter.error('Shift not found', 404)); return; }
    await shiftService.reconcileShiftLifecycle([shift.toObject()]);
    if (update.status === 'CANCELLED' && before?.status !== 'CANCELLED') {
      // Cancelling through edit releases bookings and notifies holders, same as delete.
      await shiftService.withdrawShiftSlots({ _id: shift._id });
    } else if (before) {
      // Booked / working pickers hear about every change that affects them.
      const changes: string[] = [];
      if (before.startTime !== shift.startTime || before.endTime !== shift.endTime) {
        changes.push(`now ${shift.startTime}–${shift.endTime} (was ${before.startTime}–${before.endTime})`);
      }
      if (String(before.date ?? '') !== String(shift.date ?? '')) changes.push('date changed');
      if ((before.warehouseKey ?? '') !== (shift.warehouseKey ?? '')) changes.push('location changed');
      if (before.name !== shift.name) changes.push(`renamed from "${before.name}"`);
      if (changes.length) {
        const holders = await shiftService.shiftHolderIds([shift._id]);
        await shiftService.notifyPickersOfShiftChange(holders, shift.toObject(), 'updated', changes.join(', '));
      }
    }
    const fresh = await PickerShift.findById(shift._id).select('status capacity').lean() as any;
    res.json(ResponseFormatter.success({ id: String(shift._id), status: fresh?.status ?? shift.status, capacity: shift.capacity }));
  } catch (err) { next(err); }
}

export async function adminDeletePickerShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { PickerShift } = await import('./picker.models');
    const shift = await PickerShift.findById(req.params.shiftId).select('_id');
    if (!shift) { res.status(404).json(ResponseFormatter.error('Shift not found', 404)); return; }
    const { inProgress } = await shiftService.withdrawShiftSlots({ _id: shift._id });
    if (inProgress.length > 0) {
      res.status(409).json(ResponseFormatter.error('A picker is working this shift. It can be deleted once it ends.', 409));
      return;
    }
    res.json(ResponseFormatter.success({ cancelled: true, id: String(shift._id) }));
  } catch (err) { next(err); }
}

export async function adminListOtRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ requests: [], total: 0 })); } catch (err) { next(err); }
}

export async function adminDecideOtRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decidedBy = req.user?.userId || 'system';
    res.json(ResponseFormatter.success({ requestId: req.params.requestId, decision: req.body.decision, decidedBy }));
  } catch (err) { next(err); }
}

export async function adminListShiftChangeRequests(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ requests: [], total: 0 })); } catch (err) { next(err); }
}

export async function adminDecideShiftChangeRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decidedBy = req.user?.userId || 'system';
    res.json(ResponseFormatter.success({ requestId: req.params.requestId, decision: req.body.decision, decidedBy }));
  } catch (err) { next(err); }
}

export async function adminReassignPickerShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ shiftId: req.params.shiftId, reassigned: true })); } catch (err) { next(err); }
}
