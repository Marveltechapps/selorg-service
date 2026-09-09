import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { ResponseFormatter } from '../../utils/response';
import * as authService from './picker.auth.service';
import * as pickerService from './picker.service';
import * as faqService from '../faq/faq.service';

function requirePickerId(req: Request): string {
  const id = (req as Request & { pickerId?: string }).pickerId;
  if (!id) throw Object.assign(new Error('Picker authentication required'), { statusCode: 401 });
  return id;
}

// ─── Auth ─────────────────────────────────────────────────────────────────────

export async function sendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, preferredChannel } = req.body;
    const result = await authService.sendOtp(phone, { preferredChannel });
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

export async function resendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, preferredChannel } = req.body;
    const result = await authService.resendOtp(phone, { preferredChannel });
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

export async function verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { phone, otp, preferredChannel, storeId } = req.body;
    const result = await authService.verifyOtp(phone, otp, { preferredChannel, storeId });
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

export async function sendOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await authService.sendOtpEmail(req.body.email);
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

export async function resendOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await authService.resendOtpEmail(req.body.email);
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

export async function verifyOtpEmail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, otp } = req.body;
    const result = await authService.verifyOtpEmail(email, otp);
    res.status(result.success ? 200 : 400).json(result.success ? ResponseFormatter.success(result) : ResponseFormatter.error(result.message, 400));
  } catch (err) { next(err); }
}

// ─── Profile ──────────────────────────────────────────────────────────────────

export async function getProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const profile = await pickerService.getProfile(userId);
    if (!profile) { res.status(404).json(ResponseFormatter.error('User not found', 404)); return; }
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

export async function updateProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const profile = await pickerService.updateProfile(userId, req.body);
    res.json(ResponseFormatter.success(profile));
  } catch (err) { next(err); }
}

// ─── Shifts ───────────────────────────────────────────────────────────────────

export async function listAvailableShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const shifts = await pickerService.listAvailableShifts(req.query.warehouseKey as string);
    res.json(ResponseFormatter.success(shifts));
  } catch (err) { next(err); }
}

export async function getMyShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const shifts = await pickerService.getMyShifts(userId);
    res.json(ResponseFormatter.success(shifts));
  } catch (err) { next(err); }
}

export async function selectShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.selectShift(userId, req.body.shiftId);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function startShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.startShift(userId, req.params.shiftId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function endShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.endShift(userId, req.params.shiftId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function startBreak(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.startBreak(userId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function endBreak(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.endBreak(userId);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function punchIn(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { location, shiftId } = req.body;
    const result = await pickerService.punchIn(userId, location, shiftId);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function punchOut(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.punchOut(userId, req.body.location);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getAttendance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.getAttendance(userId, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 20);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Wallet ───────────────────────────────────────────────────────────────────

export async function getWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const wallet = await pickerService.getWallet(userId);
    res.json(ResponseFormatter.success(wallet));
  } catch (err) { next(err); }
}

export async function getTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.getTransactions(userId, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 20);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function requestWithdrawal(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { amount } = req.body;
    if (!amount || amount <= 0) { res.status(400).json(ResponseFormatter.error('Valid amount is required', 400)); return; }
    const result = await pickerService.requestWithdrawal(userId, amount);
    res.status(201).json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

// ─── Documents ────────────────────────────────────────────────────────────────

export async function listDocuments(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const docs = await pickerService.listDocuments(userId);
    res.json(ResponseFormatter.success(docs));
  } catch (err) { next(err); }
}

export async function uploadDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { type, url, fileName } = req.body;
    if (!type || !url) { res.status(400).json(ResponseFormatter.error('type and url are required', 400)); return; }
    const doc = await pickerService.uploadDocument(userId, type, url, fileName);
    res.status(201).json(ResponseFormatter.success(doc));
  } catch (err) { next(err); }
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function getNotifications(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const result = await pickerService.getNotifications(userId, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 20);
    res.json(ResponseFormatter.success(result));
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
    const userId = requirePickerId(req);
    const accounts = await pickerService.listBankAccounts(userId);
    res.json(ResponseFormatter.success(accounts));
  } catch (err) { next(err); }
}

export async function addBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const account = await pickerService.addBankAccount(userId, req.body);
    res.status(201).json(ResponseFormatter.success(account));
  } catch (err) { next(err); }
}

// ─── Training ─────────────────────────────────────────────────────────────────

export async function listTrainingVideos(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const videos = await pickerService.listTrainingVideos(req.query.warehouseKey as string);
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
    const locations = await pickerService.listWorkLocations(req.query.type as string);
    res.json(ResponseFormatter.success(locations));
  } catch (err) { next(err); }
}

// ─── Performance ──────────────────────────────────────────────────────────────

export async function getPerformance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { startDate, endDate } = req.query as Record<string, string>;
    const result = await pickerService.getPerformance(userId, startDate ? new Date(startDate) : undefined, endDate ? new Date(endDate) : undefined);
    res.json(ResponseFormatter.success(result));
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
    const { action, rejectionReason } = req.body;
    const processedBy = req.user?.userId || 'system';
    const result = await pickerService.processWithdrawal(req.params.requestId, action, processedBy, rejectionReason);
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
  try { res.json(ResponseFormatter.success({ config: {} })); } catch (err) { next(err); }
}

export async function getLegalConfig(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ config: {} })); } catch (err) { next(err); }
}

export async function getLegalTerms(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ terms: '' })); } catch (err) { next(err); }
}

export async function getLegalPrivacy(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ privacy: '' })); } catch (err) { next(err); }
}

export async function listFAQ(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const result = await faqService.listPublicFaqs(req.query.category as string); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

// ─── User Profile extras ──────────────────────────────────────────────────────

export async function getLinkStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.getLinkStatus(userId); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function getUserContract(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const contract = await pickerService.getUserContract(userId); res.json(ResponseFormatter.success({ contract })); } catch (err) { next(err); }
}

export async function updateUserContract(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const contract = await pickerService.updateUserContract(userId, req.body); res.json(ResponseFormatter.success({ contract })); } catch (err) { next(err); }
}

export async function getEmployment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const employment = await pickerService.getEmployment(userId); res.json(ResponseFormatter.success({ employment })); } catch (err) { next(err); }
}

export async function updateEmployment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const employment = await pickerService.updateEmployment(userId, req.body); res.json(ResponseFormatter.success({ employment })); } catch (err) { next(err); }
}

export async function getProfileOverview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const overview = await pickerService.getProfileOverview(userId); res.json(ResponseFormatter.success(overview)); } catch (err) { next(err); }
}

export async function setLocationType(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.setLocationType(userId, req.body.locationType); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function setUpi(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.setUpi(userId, req.body.upiId || req.body.upi, req.body.upiName); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

// ─── Onboarding ───────────────────────────────────────────────────────────────

export async function getOnboardingState(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const state = await pickerService.getOnboardingState(userId); res.json(ResponseFormatter.success(state)); } catch (err) { next(err); }
}

// ─── Shift extras ─────────────────────────────────────────────────────────────

export async function getShiftReadiness(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const readiness = await pickerService.getShiftReadiness(userId); res.json(ResponseFormatter.success(readiness)); } catch (err) { next(err); }
}

// ─── Attendance extras ────────────────────────────────────────────────────────

export async function getAttendanceSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const summary = await pickerService.getAttendanceSummary(userId); res.json(ResponseFormatter.success(summary)); } catch (err) { next(err); }
}

export async function getAttendanceStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const stats = await pickerService.getAttendanceStats(userId); res.json(ResponseFormatter.success(stats)); } catch (err) { next(err); }
}

// ─── Wallet extras ────────────────────────────────────────────────────────────

export async function getWalletBalance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const balance = await pickerService.getWalletBalance(userId); res.json(ResponseFormatter.success(balance)); } catch (err) { next(err); }
}

export async function getEarningsBreakdown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const breakdown = await pickerService.getEarningsBreakdown(userId); res.json(ResponseFormatter.success(breakdown)); } catch (err) { next(err); }
}

export async function getWalletHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.getWalletHistory(userId, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 20); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function getTransactionById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const tx = await pickerService.getTransactionById(req.params.transactionId); if (!tx) { res.status(404).json(ResponseFormatter.error('Transaction not found', 404)); return; } res.json(ResponseFormatter.success(tx)); } catch (err) { next(err); }
}

export async function getWithdrawalRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const wr = await pickerService.getWithdrawalRequestById(req.params.requestId); if (!wr) { res.status(404).json(ResponseFormatter.error('Withdrawal request not found', 404)); return; } res.json(ResponseFormatter.success(wr)); } catch (err) { next(err); }
}

// ─── Notifications extras ─────────────────────────────────────────────────────

export async function markAllNotificationsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.markAllNotificationsRead(userId); res.json(ResponseFormatter.success({ message: 'All notifications marked as read', modified: result.modified })); } catch (err) { next(err); }
}

// ─── Bank Account extras ──────────────────────────────────────────────────────

export async function verifyBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: true, ...req.body })); } catch (err) { next(err); }
}

export async function updateBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const account = await pickerService.updateBankAccount(req.params.accountId, req.body); if (!account) { res.status(404).json(ResponseFormatter.error('Bank account not found', 404)); return; } res.json(ResponseFormatter.success(account)); } catch (err) { next(err); }
}

export async function setBankAccountDefault(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const account = await pickerService.setBankAccountDefault(userId, req.params.accountId); res.json(ResponseFormatter.success(account)); } catch (err) { next(err); }
}

export async function deleteBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { await pickerService.deleteBankAccount(req.params.accountId); res.json(ResponseFormatter.success({ accountId: req.params.accountId, deleted: true })); } catch (err) { next(err); }
}

// ─── Training extras ──────────────────────────────────────────────────────────

export async function getTrainingVideoById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const video = await pickerService.getTrainingVideoById(req.params.videoId); if (!video) { res.status(404).json(ResponseFormatter.error('Video not found', 404)); return; } res.json(ResponseFormatter.success(video)); } catch (err) { next(err); }
}

export async function trackWatchProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { videoId, progress } = req.body; if (!videoId || progress == null) { res.status(400).json(ResponseFormatter.error('videoId and progress are required', 400)); return; } const result = await pickerService.updateTrainingProgress(userId, videoId, progress); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function completeTrainingVideo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.completeTrainingVideo(userId, req.params.videoId); res.json(ResponseFormatter.success({ videoId: req.params.videoId, ...result })); } catch (err) { next(err); }
}

export async function completeTrainingModule(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, moduleId: req.params.moduleId, completed: true })); } catch (err) { next(err); }
}

export async function getTrainingUserProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const progress = await pickerService.getTrainingUserProgress(userId); res.json(ResponseFormatter.success(progress)); } catch (err) { next(err); }
}

export async function getTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const progress = await pickerService.getTrainingProgress(userId); res.json(ResponseFormatter.success(progress)); } catch (err) { next(err); }
}

export async function submitTrainingAssessment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, passed: false, score: 0, message: 'Assessment submission received' })); } catch (err) { next(err); }
}

// ─── Locations ────────────────────────────────────────────────────────────────

export async function getCurrentLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.getCurrentLocation(userId); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function getLocations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const locations = await pickerService.listWorkLocations(req.query.type as string); res.json(ResponseFormatter.success({ locations })); } catch (err) { next(err); }
}

export async function getNearestLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const locations = await pickerService.listWorkLocations(); res.json(ResponseFormatter.success({ location: locations[0] ?? null })); } catch (err) { next(err); }
}

export async function getStoresNearby(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const stores = await pickerService.listWorkLocations('darkstore'); res.json(ResponseFormatter.success({ stores })); } catch (err) { next(err); }
}

export async function getLocationById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const locations = await pickerService.listWorkLocations(); const loc = locations.find((l: any) => String(l._id) === req.params.locationId || l.warehouseKey === req.params.locationId); if (!loc) { res.status(404).json(ResponseFormatter.error('Location not found', 404)); return; } res.json(ResponseFormatter.success(loc)); } catch (err) { next(err); }
}

export async function validateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ valid: true })); } catch (err) { next(err); }
}

export async function setUserLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const result = await pickerService.setUserLocation(userId, req.body.locationId); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function trackUserLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { latitude, longitude } = req.body; if (!latitude || !longitude) { res.status(400).json(ResponseFormatter.error('latitude and longitude are required', 400)); return; } const result = await pickerService.updateUserLocation(userId, latitude, longitude); res.json(ResponseFormatter.success({ tracked: true, location: result })); } catch (err) { next(err); }
}

export async function ensureDarkstoreVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: false })); } catch (err) { next(err); }
}

export async function setDarkstoreFromCurrentLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ set: true })); } catch (err) { next(err); }
}

export async function saveDarkstoreGps(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ saved: true })); } catch (err) { next(err); }
}

// ─── Performance extras ───────────────────────────────────────────────────────

export async function getPerformanceSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const summary = await pickerService.getPerformanceSummary(userId); res.json(ResponseFormatter.success(summary)); } catch (err) { next(err); }
}

export async function getPerformanceHistory(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const months = parseInt(req.query.months as string) || 3; const history = await pickerService.getPerformanceHistory(userId, months); res.json(ResponseFormatter.success({ history })); } catch (err) { next(err); }
}

// ─── Dark Store Login ─────────────────────────────────────────────────────────

export async function registerAtDarkStore(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, registered: true })); } catch (err) { next(err); }
}

export async function getStoreOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); res.json(ResponseFormatter.success({ userId, otp: null })); } catch (err) { next(err); }
}

// ─── Devices ──────────────────────────────────────────────────────────────────

export async function getAssignedDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const device = await pickerService.getAssignedDevice(userId); res.json(ResponseFormatter.success({ device })); } catch (err) { next(err); }
}

export async function acknowledgeDeviceCollection(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ acknowledged: true })); } catch (err) { next(err); }
}

export async function returnDevice(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ returned: true })); } catch (err) { next(err); }
}

export async function uploadDeviceConditionPhoto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ uploaded: true, url: null })); } catch (err) { next(err); }
}

// ─── Manager OTP ──────────────────────────────────────────────────────────────

export async function requestManagerOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ sent: true })); } catch (err) { next(err); }
}

export async function verifyManagerOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: true })); } catch (err) { next(err); }
}

// ─── Approval ─────────────────────────────────────────────────────────────────

export async function verifyLocationOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: true })); } catch (err) { next(err); }
}

// ─── Heartbeat / Presence ─────────────────────────────────────────────────────

export async function postHeartbeat(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { batteryLevel, location } = req.body; await pickerService.updateLastSeen(userId, batteryLevel, location); res.json(ResponseFormatter.success({ ok: true, ts: new Date().toISOString() })); } catch (err) { next(err); }
}

export async function postPresencePing(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { location } = req.body; await pickerService.updateLastSeen(userId, undefined, location); res.json(ResponseFormatter.success({ ok: true, ts: new Date().toISOString() })); } catch (err) { next(err); }
}

// ─── Push Token ───────────────────────────────────────────────────────────────

export async function registerPushToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { token, platform } = req.body; if (!token) { res.status(400).json(ResponseFormatter.error('token is required', 400)); return; } await pickerService.savePushToken(userId, token, platform); res.json(ResponseFormatter.success({ registered: true })); } catch (err) { next(err); }
}

// ─── Account ──────────────────────────────────────────────────────────────────

export async function requestAccountDeletion(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); await pickerService.requestAccountDeletion(userId, req.body.reason); res.json(ResponseFormatter.success({ requested: true })); } catch (err) { next(err); }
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

// ─── Wallet: Deposit ──────────────────────────────────────────────────────────

export async function depositCash(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { amount, method } = req.body;
    if (!amount || Number(amount) <= 0) {
      res.status(400).json(ResponseFormatter.error('Valid amount is required', 400));
      return;
    }
    const deposit = await pickerService.depositCash(userId, Number(amount), method || 'upi');
    res.status(201).json(ResponseFormatter.success({ ref: (deposit as any).ref, amount: Number(amount), method: method || 'upi', status: 'pending' }));
  } catch (err) { next(err); }
}

// ─── Bulk Delivery ────────────────────────────────────────────────────────────

export async function getBulkBatch(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    res.json(ResponseFormatter.success({ userId, id: null, orders: [], status: 'none' }));
  } catch (err) { next(err); }
}

export async function loadBulkBag(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const { bag } = req.body;
    if (!bag) { res.status(400).json(ResponseFormatter.error('bag is required', 400)); return; }
    res.json(ResponseFormatter.success({ userId, bag, loaded: true }));
  } catch (err) { next(err); }
}

export async function startBulkDelivery(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    res.json(ResponseFormatter.success({ userId, started: true, ts: new Date().toISOString() }));
  } catch (err) { next(err); }
}

export async function markBulkStopDelivered(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const stopIdx = parseInt(req.params.stopIdx, 10);
    res.json(ResponseFormatter.success({ userId, stopIdx, status: 'delivered', ts: new Date().toISOString() }));
  } catch (err) { next(err); }
}

export async function markBulkStopFailed(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requirePickerId(req);
    const stopIdx = parseInt(req.params.stopIdx, 10);
    const { reason, note } = req.body;
    res.json(ResponseFormatter.success({ userId, stopIdx, status: 'failed', reason, note }));
  } catch (err) { next(err); }
}

// ─── Shared Orders ────────────────────────────────────────────────────────────

export async function getSharedOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await pickerService.getAssignedOrders(pickerId, page, limit);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getCompletedSharedOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await pickerService.getCompletedAssignedOrders(pickerId, page, limit);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getAssignOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const result = await pickerService.getAssignedOrders(pickerId, page, limit);
    res.json(ResponseFormatter.success(result));
  } catch (err) { next(err); }
}

export async function getSharedOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const order = await pickerService.getAssignedOrderById(pickerId, req.params.orderId);
    if (!order) { res.status(404).json(ResponseFormatter.error('Order not found', 404)); return; }
    res.json(ResponseFormatter.success({ order }));
  } catch (err) { next(err); }
}

export async function updateSharedOrderStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { status, reason, note } = req.body;
    if (!status) { res.status(400).json(ResponseFormatter.error('status is required', 400)); return; }
    const order = await pickerService.updateRiderOrderStatus(pickerId, req.params.orderId, status, { reason, note });
    res.json(ResponseFormatter.success({ orderId: req.params.orderId, status: order.status }));
  } catch (err) { next(err); }
}

export async function completeSharedOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pickerId = requirePickerId(req);
    const { otp, photo } = req.body;
    if (!otp) { res.status(400).json(ResponseFormatter.error('otp is required', 400)); return; }
    const order = await pickerService.completeRiderOrder(pickerId, req.params.orderId, String(otp), photo);
    res.json(ResponseFormatter.success({ orderId: req.params.orderId, completed: true, deliveredAt: order.deliveredAt }));
  } catch (err) { next(err); }
}

// ─── Issues ───────────────────────────────────────────────────────────────────

export async function reportIssue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { subject, description, category } = req.body; const ticket = await pickerService.createPickerSupportTicket(userId, subject || 'Issue Report', description || JSON.stringify(req.body), category || 'technical'); res.status(201).json(ResponseFormatter.success({ reported: true, ticketId: (ticket as any)._id })); } catch (err) { next(err); }
}

// ─── Verify ───────────────────────────────────────────────────────────────────

export async function verifyFace(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { res.json(ResponseFormatter.success({ verified: false })); } catch (err) { next(err); }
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
  try { const userId = requirePickerId(req); const result = await pickerService.listPickerSupportTickets(userId, parseInt(req.query.page as string) || 1, parseInt(req.query.limit as string) || 20); res.json(ResponseFormatter.success(result)); } catch (err) { next(err); }
}

export async function createSupportTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try { const userId = requirePickerId(req); const { subject, description, category } = req.body; if (!subject || !description) { res.status(400).json(ResponseFormatter.error('subject and description are required', 400)); return; } const ticket = await pickerService.createPickerSupportTicket(userId, subject, description, category); res.status(201).json(ResponseFormatter.success(ticket)); } catch (err) { next(err); }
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

export async function adminReviewBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, rejectionReason } = req.body;
    res.json(ResponseFormatter.success({ pickerId: req.params.id, accountId: req.params.accountId, status, rejectionReason }));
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
