import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { ResponseFormatter } from '../../utils/response';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import { authenticatePicker, authenticatePickerAllowSuspended, authenticatePickerForRefresh, requireActivePicker, requireRider } from './picker.auth.middleware';
import { pickerDocumentUpload, pickerPhotoUpload, pickerUploadErrorHandler } from './picker.upload.middleware';
import * as v from './picker.rider.validation';
import * as ctrl from './picker.controller';
import * as hubChangeCtrl from './hub-change.controller';
import * as mapsCtrl from './picker.maps.controller';
import { resetReviewOrders } from '../app-review/app-review.controller';

const router = Router();
const authed = [authenticatePicker];
const active = [authenticatePicker, requireActivePicker];
const rider = [authenticatePicker, requireActivePicker, requireRider];
const mapsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.picker?.id || 'maps',
  handler: (_req, res) => {
    res.status(429).json(ResponseFormatter.error(
      'Too many map requests. Try again in a minute.',
      429,
      null,
      { appCode: 'MAPS_RATE_LIMIT' },
    ));
  },
});

// ─── Auth (public) ────────────────────────────────────────────────────────────
router.post('/auth/send-otp', validate(v.sendOtpSchema), ctrl.sendOtp);
router.post('/auth/resend-otp', validate(v.sendOtpSchema), ctrl.resendOtp);
router.post('/auth/verify-otp', validate(v.verifyOtpSchema), ctrl.verifyOtp);
router.post('/auth/send-otp-email', validate(v.sendOtpEmailSchema), ctrl.sendOtpEmail);
router.post('/auth/resend-otp-email', validate(v.sendOtpEmailSchema), ctrl.resendOtpEmail);
router.post('/auth/verify-otp-email', validate(v.verifyOtpEmailSchema), ctrl.verifyOtpEmail);
router.post('/auth/logout', ...authed, ctrl.logout);
router.post('/app-review/reset', ...authed, resetReviewOrders);
router.post('/auth/refresh', authenticatePickerForRefresh, ctrl.refreshToken);

// ─── Config / legal / FAQ (public) ────────────────────────────────────────────
router.get('/config', validate(v.appConfigQuerySchema, 'query'), ctrl.getPublicConfig);
router.get('/config/cancel-reasons', ...authed, validate(v.cancelReasonsQuerySchema, 'query'), ctrl.getCancelReasons);
router.get('/legal/config', ctrl.getLegalConfig);
router.get('/legal/terms', validate(v.legalQuerySchema, 'query'), ctrl.getLegalTerms);
router.get('/legal/privacy', validate(v.legalQuerySchema, 'query'), ctrl.getLegalPrivacy);
router.get('/faq', validate(v.listFaqQuerySchema, 'query'), ctrl.listFAQ);

// ─── Profile ──────────────────────────────────────────────────────────────────
router.get('/user/profile/link-status', ...authed, ctrl.getLinkStatus);
router.get('/user/profile/contract', ...authed, ctrl.getUserContract);
router.put('/user/profile/contract', ...authed, ctrl.updateUserContract);
router.get('/user/profile/employment', ...authed, ctrl.getEmployment);
router.put('/user/profile/employment', ...authed, ctrl.updateEmployment);
router.get('/user/profile/overview', ...authed, ctrl.getProfileOverview);
router.get('/user/profile', ...authed, ctrl.getProfile);
router.put('/user/profile', ...authed, validate(v.workforceUpdateProfileSchema), ctrl.updateProfile);
router.put('/user/location-type', ...authed, validate(v.setLocationTypeSchema), ctrl.setLocationType);
router.put('/user/upi', ...authed, validate(v.setUpiSchema), ctrl.setUpi);
router.get('/hub-change', ...authed, hubChangeCtrl.getMine);
router.post('/hub-change', ...authed, hubChangeCtrl.requestMine);
router.post('/hub-change/acknowledge', ...authed, hubChangeCtrl.acknowledgeMine);
router.get('/profile', ...authed, ctrl.getRiderProfile);
router.put('/profile', ...authed, validate(v.updateProfileSchema), ctrl.updateRiderProfile);

// ─── Onboarding ───────────────────────────────────────────────────────────────
router.get('/onboarding/state', authenticatePickerAllowSuspended, ctrl.getOnboardingState);
router.post('/onboarding/submit', ...authed, validate(v.submitOnboardingSchema), ctrl.submitOnboarding);
router.post('/onboarding/resubmit', ...authed, ctrl.resubmitForReview);
router.post('/onboarding/kit-ack', ...authed, validate(v.kitAckSchema), ctrl.acknowledgeKit);

// ─── Shifts ───────────────────────────────────────────────────────────────────
router.get('/shifts/available', ...authed, validate(v.listShiftsQuerySchema, 'query'), ctrl.listAvailableShifts);
router.get('/shifts/readiness', ...authed, ctrl.getShiftReadiness);
router.get('/shifts/my', ...authed, ctrl.getMyShifts);
router.post('/shifts/select', ...authed, validate(v.selectShiftSchema), ctrl.selectShift);
router.post('/shifts/deselect', ...authed, validate(v.deselectShiftSchema), ctrl.deselectShift);
router.get('/shifts/break', ...active, ctrl.getBreakStatus);
router.post('/shifts/break/start', ...active, ctrl.startBreak);
router.post('/shifts/break/end', ...active, ctrl.endBreak);
router.post('/shifts/start', ...active, validate(v.startShiftSchema), ctrl.startShift);
router.post('/shifts/end', ...active, validate(v.endShiftSchema), ctrl.endShift);
router.post('/shifts/go-online', ...authed, validate(v.goOnlineSchema), ctrl.goOnline);
router.post('/shifts/go-offline', ...authed, validate(v.goOfflineSchema), ctrl.goOffline);
router.post('/shifts/:shiftId/start', ...active, validate(v.startShiftSchema), ctrl.startShift);
router.post('/shifts/:shiftId/end', ...active, validate(v.endShiftSchema), ctrl.endShift);

// ─── Attendance ───────────────────────────────────────────────────────────────
router.get('/attendance/summary', ...authed, validate(v.attendanceQuerySchema, 'query'), ctrl.getAttendanceSummary);
router.get('/attendance/stats', ...authed, validate(v.attendanceQuerySchema, 'query'), ctrl.getAttendanceStats);
router.post('/attendance/punch-in', ...active, ctrl.punchIn);
router.post('/attendance/punch-out', ...active, ctrl.punchOut);
router.get('/attendance', ...authed, validate(v.attendanceQuerySchema, 'query'), ctrl.getAttendance);

// ─── Dashboard / incentives ───────────────────────────────────────────────────
// Home is the landing tab for any signed-in picker (including PENDING/UNDER_REVIEW
// riders the app routes to Main). Read-only dashboard data is accessible to all
// authenticated riders so the home screen loads correctly before approval.
// Shift start / go-online / punch-in still require an ACTIVE account.
router.get('/home/summary', ...authed, validate(v.homeSummaryQuerySchema, 'query'), ctrl.getHomeSummary);
router.get('/dashboard/today', ...authed, validate(v.dayQuerySchema, 'query'), ctrl.getDashboardToday);
router.get('/incentives/today', ...authed, validate(v.dayQuerySchema, 'query'), ctrl.getIncentivesToday);

// ─── Wallet ───────────────────────────────────────────────────────────────────
router.get('/wallet/balance', ...authed, ctrl.getWalletBalance);
router.get('/wallet/earnings-breakdown', ...authed, validate(v.earningsSummaryQuerySchema, 'query'), ctrl.getEarningsBreakdown);
router.get('/wallet/earnings-dashboard', ...authed, ctrl.getEarningsDashboard);
router.get('/wallet/payouts', ...authed, ctrl.listMyPayouts);
router.get('/wallet/history', ...authed, validate(v.dailyEarningsQuerySchema, 'query'), ctrl.getWalletHistory);
router.get('/wallet/transactions/:transactionId', ...authed, ctrl.getTransactionById);
router.get('/wallet/withdrawal-requests/:requestId', ...authed, ctrl.getWithdrawalRequest);
router.get('/wallet/transactions', ...authed, validate(v.walletTransactionsQuerySchema, 'query'), ctrl.getTransactions);
router.get('/wallet', ...authed, ctrl.getWallet);
router.post('/wallet/withdraw', ...authed, validate(v.withdrawSchema), ctrl.requestWithdrawal);
router.post('/wallet/deposit', ...active, validate(v.recordDepositSchema), ctrl.recordCashDeposit);

// ─── Floating cash ────────────────────────────────────────────────────────────
router.get('/cash/summary', ...active, ctrl.getCashSummary);
router.get('/cash/transactions', ...active, validate(v.cashTransactionsQuerySchema, 'query'), ctrl.listCashTransactions);
router.post('/cash/deposits/session', ...active, validate(v.recordDepositSchema), ctrl.startCashDepositSession);
router.post('/cash/deposits/complete', ...active, validate(v.completeFloatDepositSchema), ctrl.completeCashDeposit);
router.get('/cash/deposits/status', ...active, validate(v.floatDepositStatusQuerySchema, 'query'), ctrl.getCashDepositStatus);
router.post('/cash/deposits', ...active, validate(v.recordDepositSchema), ctrl.recordCashDeposit);

// ─── Documents ────────────────────────────────────────────────────────────────
router.post('/documents/upload', ...authed, pickerDocumentUpload, pickerUploadErrorHandler, ctrl.uploadDocument);
router.get('/documents', ...authed, ctrl.listDocuments);
router.get('/kyc-status', ...authed, ctrl.getKycStatus);
router.post('/documents', ...authed, pickerDocumentUpload, pickerUploadErrorHandler, validate(v.uploadDocumentSchema), ctrl.uploadDocument);
router.post('/uploads', ...authed, pickerDocumentUpload, pickerUploadErrorHandler, ctrl.uploadFile);

// ─── Notifications ────────────────────────────────────────────────────────────
router.get('/notifications', ...authed, ctrl.getNotifications);
router.put('/notifications/read-all', ...authed, ctrl.markAllNotificationsRead);
router.put('/notifications/:notificationId/read', ...authed, ctrl.markNotificationRead);

// ─── Settings ─────────────────────────────────────────────────────────────────
router.get('/settings/preferences', ...authed, ctrl.getPreferences);
router.put('/settings/preferences', ...authed, validate(v.updatePreferencesSchema), ctrl.updatePreferences);

// ─── Bank Accounts ────────────────────────────────────────────────────────────
router.post('/bank/verify', ...authed, validate(v.verifyBankSchema), ctrl.verifyBankAccount);
router.get('/bank/accounts', ...authed, ctrl.listBankAccounts);
router.post('/bank/accounts', ...authed, validate(v.addBankAccountSchema), ctrl.addBankAccount);
router.put('/bank/accounts/:accountId', ...authed, validate(v.addBankAccountSchema), ctrl.updateBankAccount);
router.put('/bank/accounts/:accountId/set-default', ...authed, ctrl.setBankAccountDefault);
router.post('/bank/accounts/:accountId/delete', ...authed, ctrl.deleteBankAccount);
router.get('/bank-accounts', ...authed, ctrl.listBankAccounts);
router.post('/bank-accounts', ...authed, validate(v.addBankAccountSchema), ctrl.addBankAccount);

// ─── Training ─────────────────────────────────────────────────────────────────
router.get('/training/videos', ctrl.listTrainingVideos);
router.get('/training/videos/:videoId', ...authed, ctrl.getTrainingVideoById);
router.put('/training/watch-progress', ...authed, validate(v.updateTrainingProgressSchema), ctrl.trackWatchProgress);
router.post('/training/complete/:videoId', ...authed, ctrl.completeTrainingVideo);
router.post('/training/modules/:moduleId/complete', ...authed, ctrl.completeTrainingModule);
router.get('/training/user-progress', ...authed, ctrl.getTrainingUserProgress);
router.get('/training/progress', ...authed, ctrl.getTrainingProgress);
router.put('/training/progress', ...authed, validate(v.updateTrainingProgressSchema), ctrl.updateTrainingProgress);
router.post('/training/assessment', ...authed, ctrl.submitTrainingAssessment);

// ─── Work Locations ───────────────────────────────────────────────────────────
router.get('/work-locations', validate(v.listWorkLocationsQuerySchema, 'query'), ctrl.listWorkLocations);

// ─── Locations ────────────────────────────────────────────────────────────────
router.get('/locations/current', ...authed, ctrl.getCurrentLocation);
router.post('/locations/nearest', ...authed, ctrl.getNearestLocation);
router.post('/locations/validate', ...authed, ctrl.validateLocation);
router.post('/locations/set', ...authed, ctrl.setUserLocation);
router.post('/locations/track', ...authed, validate(v.trackLocationSchema), ctrl.trackUserLocation);
router.post('/locations/ensure-darkstore-verification', ...authed, ctrl.ensureDarkstoreVerification);
router.post('/locations/set-darkstore-from-current', ...authed, ctrl.setDarkstoreFromCurrentLocation);
router.post('/locations/save-darkstore-gps', ...authed, ctrl.saveDarkstoreGps);
router.get('/stores/nearby', ...authed, validate(v.listWorkLocationsQuerySchema, 'query'), ctrl.getStoresNearby);
router.get('/locations/:locationId', ...authed, ctrl.getLocationById);
router.get('/locations', ...authed, ctrl.getLocations);

// ─── Performance ──────────────────────────────────────────────────────────────
router.get('/performance/summary', ...authed, ctrl.getPerformanceSummary);
router.get('/performance/history', ...authed, ctrl.getPerformanceHistory);
router.get('/performance', ...authed, ctrl.getPerformance);

// ─── Dark Store Login ─────────────────────────────────────────────────────────
router.post('/dark-store-login', ...authed, ctrl.registerAtDarkStore);
router.get('/store-otp', ...authed, ctrl.getStoreOtp);

// ─── Devices ──────────────────────────────────────────────────────────────────
router.get('/devices/assigned', ...authed, ctrl.getAssignedDevice);
router.post('/devices/collection-complete', ...authed, ctrl.acknowledgeDeviceCollection);
router.post('/devices/upload-condition-photo', ...authed, ctrl.uploadDeviceConditionPhoto);
router.post('/devices/return', ...authed, ctrl.returnDevice);

// ─── Heartbeat / presence / push ──────────────────────────────────────────────
router.post('/heartbeat', ...authed, ctrl.postHeartbeat);
router.post('/presence/ping', ...authed, ctrl.postPresencePing);
router.post('/push-token', ...authed, validate(v.registerPushTokenSchema), ctrl.registerPushToken);
router.delete('/push-token', ...authed, ctrl.unregisterPushToken);

// ─── Account ──────────────────────────────────────────────────────────────────
router.post('/account/delete-request', ...authed, validate(v.deleteAccountSchema), ctrl.requestAccountDeletion);

// ─── Samples ──────────────────────────────────────────────────────────────────
router.get('/samples', ctrl.listSamples);
router.get('/samples/:id', ctrl.getSampleById);
router.post('/samples', ctrl.createSample);

// NOTE: Legacy duplicate wallet/bulk registrations referencing undefined handlers
// (depositCash, startBulkDelivery, markBulkStop*) were removed. Canonical routes:
// POST /wallet/deposit (above), and /bulk/* block below with validation + active gate.


// ─── Maps (server key; the app must not call Google web services) ─────────────
router.post('/maps/directions', ...rider, mapsLimiter, validate(v.directionsSchema), mapsCtrl.drivingDirections);
router.get('/maps/geocode', ...rider, mapsLimiter, validate(v.geocodeQuerySchema, 'query'), mapsCtrl.geocodePlace);
router.get('/maps/reverse', ...authed, mapsLimiter, validate(v.reverseQuerySchema, 'query'), mapsCtrl.reversePlace);

// ─── Shared Orders (rider deliveries) ─────────────────────────────────────────
router.get('/shared-orders/completed', ...rider, validate(v.deliveryHistoryQuerySchema, 'query'), ctrl.getCompletedSharedOrders);
router.get('/shared-orders/assignorders', ...rider, validate(v.listAvailableOrdersQuerySchema, 'query'), ctrl.getAssignOrders);
router.post('/shared-orders/:orderId/proof-photo', ...rider, pickerPhotoUpload, pickerUploadErrorHandler, validate(v.orderIdParamSchema, 'params'), validate(v.proofPhotoSchema), ctrl.uploadOrderProofPhoto);
router.get('/shared-orders/:orderId', ...rider, validate(v.orderIdParamSchema, 'params'), ctrl.getSharedOrder);
router.put('/shared-orders/:orderId/status', ...rider, validate(v.orderIdParamSchema, 'params'), validate(v.updateOrderStatusSchema), ctrl.updateSharedOrderStatus);
router.post('/shared-orders/:orderId/complete', ...rider, validate(v.orderIdParamSchema, 'params'), validate(v.completeOrderSchema), ctrl.completeSharedOrder);
router.get('/shared-orders', ...rider, validate(v.listAvailableOrdersQuerySchema, 'query'), ctrl.getSharedOrders);

// ─── Bulk delivery ────────────────────────────────────────────────────────────
router.get('/bulk/batch', ...rider, validate(v.bulkBatchQuerySchema, 'query'), ctrl.getBulkBatch);
router.post('/bulk/bag/load', ...rider, validate(v.loadBagSchema), ctrl.loadBulkBag);
router.post('/bulk/start', ...rider, validate(v.startBulkSchema), ctrl.startBulkBatch);
router.post('/bulk/stops/:stopId/arrive', ...rider, validate(v.stopIdParamSchema, 'params'), validate(v.arriveStopSchema), ctrl.arriveBulkStop);
router.post('/bulk/stops/:stopId/proof-photo', ...rider, pickerPhotoUpload, pickerUploadErrorHandler, validate(v.stopIdParamSchema, 'params'), validate(v.proofPhotoSchema), ctrl.uploadBulkStopPhoto);
router.post('/bulk/stops/:stopId/deliver', ...rider, validate(v.stopIdParamSchema, 'params'), validate(v.deliverStopSchema), ctrl.deliverBulkStop);
router.post('/bulk/stops/:stopId/fail', ...rider, validate(v.stopIdParamSchema, 'params'), validate(v.failStopSchema), ctrl.failBulkStop);
router.get('/bulk/batches/:batchId', ...rider, validate(v.batchIdParamSchema, 'params'), ctrl.getBulkBatchDetail);
router.get('/bulk/batches', ...rider, validate(v.listBulkBatchesQuerySchema, 'query'), ctrl.listBulkBatches);

// ─── Issues ───────────────────────────────────────────────────────────────────
router.post('/issues', ...authed, validate(v.reportIssueSchema), ctrl.reportIssue);

// ─── Verify ───────────────────────────────────────────────────────────────────
router.post('/verify/face', ...authed, validate(v.faceVerifySchema), ctrl.verifyFace);

// ─── Didit ────────────────────────────────────────────────────────────────────
router.post('/didit/session', ...authed, ctrl.createDiditSession);
router.get('/didit/status', ...authed, ctrl.getDiditStatus);
router.post('/didit/webhook', ctrl.handleDiditWebhook);

// ─── Support ──────────────────────────────────────────────────────────────────
router.get('/support/tickets', ...authed, validate(v.listTicketsQuerySchema, 'query'), ctrl.listSupportTickets);
router.post('/support/tickets', ...authed, validate(v.createTicketSchema), ctrl.createSupportTicket);
router.get('/support/chat/messages', ...authed, validate(v.chatMessagesQuerySchema, 'query'), ctrl.getChatMessages);
router.post('/support/chat/messages', ...authed, validate(v.sendChatMessageSchema), ctrl.sendChatMessage);

// ─── Delivery Chat (rider ↔ customer) ─────────────────────────────────────────
router.get('/shared-orders/:orderId/chat', ...rider, ctrl.getDeliveryChatMessages);
router.post('/shared-orders/:orderId/chat', ...rider, ctrl.sendDeliveryChatMessage);
router.post('/shared-orders/:orderId/call-customer', ...rider, validate(v.orderIdParamSchema, 'params'), ctrl.callCustomer);

export const pickerRouter = router;

// ─── Admin Routes ─────────────────────────────────────────────────────────────

const adminRouter = Router();

// Paths that also exist on admin.routes `/picker` are registered there only.
// This router keeps the endpoints that router does not serve.
adminRouter.patch('/pickers/:id/documents/review', authenticateAdmin, ctrl.adminReviewDocument);
adminRouter.patch('/pickers/:id/upi/review', authenticateAdmin, ctrl.adminReviewUpiPayout);

adminRouter.get('/payout-verifications', authenticateAdmin, ctrl.adminListPayoutVerifications);
adminRouter.get('/withdrawals', authenticateAdmin, ctrl.adminListWithdrawals);
adminRouter.put('/withdrawals/:requestId/process', authenticateAdmin, ctrl.adminProcessWithdrawal);

adminRouter.get('/attendance/live', authenticateAdmin, ctrl.adminLiveAttendance);
adminRouter.get('/devices', authenticateAdmin, ctrl.adminListDevices);
adminRouter.post('/devices/assign', authenticateAdmin, ctrl.adminAssignDevice);
adminRouter.delete('/devices/:deviceId/unassign', authenticateAdmin, ctrl.adminUnassignDevice);
adminRouter.put('/documents/:documentId/review', authenticateAdmin, ctrl.adminReviewDocument);
adminRouter.post('/shifts/:shiftId/reassign', authenticateAdmin, ctrl.adminReassignPickerShift);

// Picker shift slot CRUD (admin creates daily bookable slots for riders)
adminRouter.get('/shifts', authenticateAdmin, ctrl.adminListPickerShifts);
adminRouter.post('/shifts', authenticateAdmin, ctrl.adminCreatePickerShift);
adminRouter.patch('/shifts/:shiftId', authenticateAdmin, ctrl.adminUpdatePickerShift);
adminRouter.delete('/shifts/:shiftId', authenticateAdmin, ctrl.adminDeletePickerShift);

export { adminRouter as pickerAdminRouter };
export default pickerRouter;
