import { Router } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { authenticatePicker } from './picker.auth.middleware';
import * as ctrl from './picker.controller';

const router = Router();

// ─── Auth (public) ────────────────────────────────────────────────────────────
router.post('/auth/send-otp', ctrl.sendOtp);
router.post('/auth/resend-otp', ctrl.resendOtp);
router.post('/auth/verify-otp', ctrl.verifyOtp);
router.post('/auth/send-otp-email', ctrl.sendOtpEmail);
router.post('/auth/resend-otp-email', ctrl.resendOtpEmail);
router.post('/auth/verify-otp-email', ctrl.verifyOtpEmail);

// ─── Config (public) ─────────────────────────────────────────────────────────
router.get('/config', ctrl.getPublicConfig);

// ─── Legal (public) ──────────────────────────────────────────────────────────
router.get('/legal/config', ctrl.getLegalConfig);
router.get('/legal/terms', ctrl.getLegalTerms);
router.get('/legal/privacy', ctrl.getLegalPrivacy);

// ─── FAQ (public) ─────────────────────────────────────────────────────────────
router.get('/faq', ctrl.listFAQ);

// ─── Profile ──────────────────────────────────────────────────────────────────
router.get('/user/profile/link-status', authenticatePicker, ctrl.getLinkStatus);
router.get('/user/profile/contract', authenticatePicker, ctrl.getUserContract);
router.put('/user/profile/contract', authenticatePicker, ctrl.updateUserContract);
router.get('/user/profile/employment', authenticatePicker, ctrl.getEmployment);
router.put('/user/profile/employment', authenticatePicker, ctrl.updateEmployment);
router.get('/user/profile/overview', authenticatePicker, ctrl.getProfileOverview);
router.get('/user/profile', authenticatePicker, ctrl.getProfile);
router.put('/user/profile', authenticatePicker, ctrl.updateProfile);
router.put('/user/location-type', authenticatePicker, ctrl.setLocationType);
router.put('/user/upi', authenticatePicker, ctrl.setUpi);
router.get('/profile', authenticatePicker, ctrl.getProfile);
router.put('/profile', authenticatePicker, ctrl.updateProfile);

// ─── Onboarding ───────────────────────────────────────────────────────────────
router.get('/onboarding/state', authenticatePicker, ctrl.getOnboardingState);

// ─── Shifts ───────────────────────────────────────────────────────────────────
router.get('/shifts/available', authenticatePicker, ctrl.listAvailableShifts);
router.get('/shifts/readiness', authenticatePicker, ctrl.getShiftReadiness);
router.get('/shifts/my', authenticatePicker, ctrl.getMyShifts);
router.post('/shifts/select', authenticatePicker, ctrl.selectShift);
router.post('/shifts/start', authenticatePicker, ctrl.startShift);
router.post('/shifts/end', authenticatePicker, ctrl.endShift);
router.post('/shifts/:shiftId/start', authenticatePicker, ctrl.startShift);
router.post('/shifts/:shiftId/end', authenticatePicker, ctrl.endShift);
router.post('/shifts/break/start', authenticatePicker, ctrl.startBreak);
router.post('/shifts/break/end', authenticatePicker, ctrl.endBreak);

// ─── Attendance ───────────────────────────────────────────────────────────────
router.get('/attendance/summary', authenticatePicker, ctrl.getAttendanceSummary);
router.get('/attendance/stats', authenticatePicker, ctrl.getAttendanceStats);
router.post('/attendance/punch-in', authenticatePicker, ctrl.punchIn);
router.post('/attendance/punch-out', authenticatePicker, ctrl.punchOut);
router.get('/attendance', authenticatePicker, ctrl.getAttendance);

// ─── Wallet ───────────────────────────────────────────────────────────────────
router.get('/wallet/balance', authenticatePicker, ctrl.getWalletBalance);
router.get('/wallet/earnings-breakdown', authenticatePicker, ctrl.getEarningsBreakdown);
router.get('/wallet/history', authenticatePicker, ctrl.getWalletHistory);
router.get('/wallet/transactions/:transactionId', authenticatePicker, ctrl.getTransactionById);
router.get('/wallet/withdrawal-requests/:requestId', authenticatePicker, ctrl.getWithdrawalRequest);
router.get('/wallet/transactions', authenticatePicker, ctrl.getTransactions);
router.get('/wallet', authenticatePicker, ctrl.getWallet);
router.post('/wallet/withdraw', authenticatePicker, ctrl.requestWithdrawal);

// ─── Documents ────────────────────────────────────────────────────────────────
router.post('/documents/upload', authenticatePicker, ctrl.uploadDocument);
router.get('/documents', authenticatePicker, ctrl.listDocuments);
router.post('/documents', authenticatePicker, ctrl.uploadDocument);

// ─── Notifications ────────────────────────────────────────────────────────────
router.get('/notifications', authenticatePicker, ctrl.getNotifications);
router.put('/notifications/read-all', authenticatePicker, ctrl.markAllNotificationsRead);
router.put('/notifications/:notificationId/read', authenticatePicker, ctrl.markNotificationRead);

// ─── Bank Accounts ────────────────────────────────────────────────────────────
router.post('/bank/verify', authenticatePicker, ctrl.verifyBankAccount);
router.get('/bank/accounts', authenticatePicker, ctrl.listBankAccounts);
router.post('/bank/accounts', authenticatePicker, ctrl.addBankAccount);
router.put('/bank/accounts/:accountId', authenticatePicker, ctrl.updateBankAccount);
router.put('/bank/accounts/:accountId/set-default', authenticatePicker, ctrl.setBankAccountDefault);
router.post('/bank/accounts/:accountId/delete', authenticatePicker, ctrl.deleteBankAccount);
router.get('/bank-accounts', authenticatePicker, ctrl.listBankAccounts);
router.post('/bank-accounts', authenticatePicker, ctrl.addBankAccount);

// ─── Training ─────────────────────────────────────────────────────────────────
router.get('/training/videos', ctrl.listTrainingVideos);
router.get('/training/videos/:videoId', authenticatePicker, ctrl.getTrainingVideoById);
router.put('/training/watch-progress', authenticatePicker, ctrl.trackWatchProgress);
router.post('/training/complete/:videoId', authenticatePicker, ctrl.completeTrainingVideo);
router.post('/training/modules/:moduleId/complete', authenticatePicker, ctrl.completeTrainingModule);
router.get('/training/user-progress', authenticatePicker, ctrl.getTrainingUserProgress);
router.get('/training/progress', authenticatePicker, ctrl.getTrainingProgress);
router.put('/training/progress', authenticatePicker, ctrl.updateTrainingProgress);
router.post('/training/assessment', authenticatePicker, ctrl.submitTrainingAssessment);

// ─── Work Locations ───────────────────────────────────────────────────────────
router.get('/work-locations', ctrl.listWorkLocations);

// ─── Locations ────────────────────────────────────────────────────────────────
router.get('/locations/current', authenticatePicker, ctrl.getCurrentLocation);
router.post('/locations/nearest', authenticatePicker, ctrl.getNearestLocation);
router.post('/locations/validate', authenticatePicker, ctrl.validateLocation);
router.post('/locations/set', authenticatePicker, ctrl.setUserLocation);
router.post('/locations/track', authenticatePicker, ctrl.trackUserLocation);
router.post('/locations/ensure-darkstore-verification', authenticatePicker, ctrl.ensureDarkstoreVerification);
router.post('/locations/set-darkstore-from-current', authenticatePicker, ctrl.setDarkstoreFromCurrentLocation);
router.post('/locations/save-darkstore-gps', authenticatePicker, ctrl.saveDarkstoreGps);
router.get('/stores/nearby', authenticatePicker, ctrl.getStoresNearby);
router.get('/locations/:locationId', authenticatePicker, ctrl.getLocationById);
router.get('/locations', authenticatePicker, ctrl.getLocations);

// ─── Performance ──────────────────────────────────────────────────────────────
router.get('/performance/summary', authenticatePicker, ctrl.getPerformanceSummary);
router.get('/performance/history', authenticatePicker, ctrl.getPerformanceHistory);
router.get('/performance', authenticatePicker, ctrl.getPerformance);

// ─── Dark Store Login ─────────────────────────────────────────────────────────
router.post('/dark-store-login', authenticatePicker, ctrl.registerAtDarkStore);
router.get('/store-otp', authenticatePicker, ctrl.getStoreOtp);

// ─── Devices ──────────────────────────────────────────────────────────────────
router.get('/devices/assigned', authenticatePicker, ctrl.getAssignedDevice);
router.post('/devices/collection-complete', authenticatePicker, ctrl.acknowledgeDeviceCollection);
router.post('/devices/upload-condition-photo', authenticatePicker, ctrl.uploadDeviceConditionPhoto);
router.post('/devices/return', authenticatePicker, ctrl.returnDevice);

// ─── Manager ──────────────────────────────────────────────────────────────────
router.post('/manager/request-otp', authenticatePicker, ctrl.requestManagerOtp);
router.post('/manager/verify-otp', authenticatePicker, ctrl.verifyManagerOtp);

// ─── Approval ─────────────────────────────────────────────────────────────────
router.post('/approval/verify-location-otp', authenticatePicker, ctrl.verifyLocationOtp);

// ─── Heartbeat ────────────────────────────────────────────────────────────────
router.post('/heartbeat', authenticatePicker, ctrl.postHeartbeat);

// ─── Presence ─────────────────────────────────────────────────────────────────
router.post('/presence/ping', authenticatePicker, ctrl.postPresencePing);

// ─── Push Token ───────────────────────────────────────────────────────────────
router.post('/push-token', authenticatePicker, ctrl.registerPushToken);

// ─── Account ──────────────────────────────────────────────────────────────────
router.post('/account/delete-request', authenticatePicker, ctrl.requestAccountDeletion);

// ─── Samples ──────────────────────────────────────────────────────────────────
router.get('/samples', ctrl.listSamples);
router.get('/samples/:id', ctrl.getSampleById);
router.post('/samples', ctrl.createSample);

// ─── Wallet: Deposit ──────────────────────────────────────────────────────────
router.post('/wallet/deposit', authenticatePicker, ctrl.depositCash);

// ─── Bulk Delivery ────────────────────────────────────────────────────────────
router.get('/bulk/batch', authenticatePicker, ctrl.getBulkBatch);
router.post('/bulk/bag/load', authenticatePicker, ctrl.loadBulkBag);
router.post('/bulk/start', authenticatePicker, ctrl.startBulkDelivery);
router.post('/bulk/stops/:stopIdx/deliver', authenticatePicker, ctrl.markBulkStopDelivered);
router.post('/bulk/stops/:stopIdx/fail', authenticatePicker, ctrl.markBulkStopFailed);

// ─── Shared Orders ────────────────────────────────────────────────────────────
router.get('/shared-orders/completed', authenticatePicker, ctrl.getCompletedSharedOrders);
router.get('/shared-orders/assignorders', authenticatePicker, ctrl.getAssignOrders);
router.get('/shared-orders/:orderId', authenticatePicker, ctrl.getSharedOrder);
router.put('/shared-orders/:orderId/status', authenticatePicker, ctrl.updateSharedOrderStatus);
router.post('/shared-orders/:orderId/complete', authenticatePicker, ctrl.completeSharedOrder);
router.get('/shared-orders', authenticatePicker, ctrl.getSharedOrders);

// ─── Issues ───────────────────────────────────────────────────────────────────
router.post('/issues', authenticatePicker, ctrl.reportIssue);

// ─── Verify ───────────────────────────────────────────────────────────────────
router.post('/verify/face', authenticatePicker, ctrl.verifyFace);

// ─── Didit ────────────────────────────────────────────────────────────────────
router.post('/didit/session', authenticatePicker, ctrl.createDiditSession);
router.get('/didit/status', authenticatePicker, ctrl.getDiditStatus);
router.post('/didit/webhook', ctrl.handleDiditWebhook);

// ─── Support ──────────────────────────────────────────────────────────────────
router.get('/support/tickets', authenticatePicker, ctrl.listSupportTickets);
router.post('/support/tickets', authenticatePicker, ctrl.createSupportTicket);

export const pickerRouter = router;

// ─── Admin Routes ─────────────────────────────────────────────────────────────

const adminRouter = Router();

// Picker listing and approvals
adminRouter.get('/approvals', authenticateAdmin, ctrl.adminListPickers);
adminRouter.get('/pickers', authenticateAdmin, ctrl.adminListPickers);
adminRouter.put('/pickers/:pickerId/approve', authenticateAdmin, ctrl.adminApprovePicker);
adminRouter.put('/pickers/:pickerId/reject', authenticateAdmin, ctrl.adminRejectPicker);
adminRouter.patch('/pickers/:id/status', authenticateAdmin, ctrl.adminUpdatePickerStatus);
adminRouter.patch('/pickers/:pickerId/assignment', authenticateAdmin, ctrl.adminUpdateAssignment);
adminRouter.post('/pickers/:pickerId/push', authenticateAdmin, ctrl.adminSendPickerPush);
adminRouter.get('/pickers/:id/action-logs', authenticateAdmin, ctrl.adminGetPickerActionLogs);
adminRouter.get('/pickers/:id/training-progress', authenticateAdmin, ctrl.adminGetPickerTrainingProgress);
adminRouter.get('/pickers/:id/face-verification', authenticateAdmin, ctrl.adminGetFaceVerification);
adminRouter.post('/pickers/:id/link-hhd', authenticateAdmin, ctrl.adminLinkHHD);
adminRouter.delete('/pickers/:id/link-hhd', authenticateAdmin, ctrl.adminUnlinkHHD);
adminRouter.patch('/pickers/:id/documents/review', authenticateAdmin, ctrl.adminReviewDocument);
adminRouter.patch('/pickers/:id/bank/:accountId/review', authenticateAdmin, ctrl.adminReviewBankAccount);
adminRouter.patch('/pickers/:id/face-verification/override', authenticateAdmin, ctrl.adminOverrideFaceVerification);
adminRouter.get('/pickers/:id', authenticateAdmin, ctrl.adminGetPickerById);

// Withdrawals
adminRouter.get('/withdrawals', authenticateAdmin, ctrl.adminListWithdrawals);
adminRouter.put('/withdrawals/:requestId/process', authenticateAdmin, ctrl.adminProcessWithdrawal);

// Attendance
adminRouter.get('/attendance/export', authenticateAdmin, ctrl.adminExportAttendance);
adminRouter.get('/attendance/live', authenticateAdmin, ctrl.adminLiveAttendance);
adminRouter.get('/attendance', authenticateAdmin, ctrl.adminGetAttendanceByMonth);

// Devices
adminRouter.get('/devices', authenticateAdmin, ctrl.adminListDevices);
adminRouter.post('/devices/assign', authenticateAdmin, ctrl.adminAssignDevice);
adminRouter.delete('/devices/:deviceId/unassign', authenticateAdmin, ctrl.adminUnassignDevice);

// Documents
adminRouter.put('/documents/:documentId/review', authenticateAdmin, ctrl.adminReviewDocument);

// Agencies
adminRouter.get('/agencies', authenticateAdmin, ctrl.adminListAgencies);
adminRouter.post('/agencies', authenticateAdmin, ctrl.adminCreateAgency);
adminRouter.post('/agencies/:agencyId/deactivate', authenticateAdmin, ctrl.adminDeactivateAgency);
adminRouter.post('/agencies/:agencyId/activate', authenticateAdmin, ctrl.adminActivateAgency);

// Store shift slots
adminRouter.get('/stores/:storeId/shift-slots', authenticateAdmin, ctrl.adminListStoreShiftSlots);
adminRouter.post('/stores/:storeId/shift-slots', authenticateAdmin, ctrl.adminCreateStoreShiftSlot);

// OT requests
adminRouter.get('/ot-requests', authenticateAdmin, ctrl.adminListOtRequests);
adminRouter.post('/ot-requests/:requestId/decision', authenticateAdmin, ctrl.adminDecideOtRequest);

// Shift change requests
adminRouter.get('/shift-change-requests', authenticateAdmin, ctrl.adminListShiftChangeRequests);
adminRouter.post('/shift-change-requests/:requestId/decision', authenticateAdmin, ctrl.adminDecideShiftChangeRequest);

// Shift reassign
adminRouter.post('/shifts/:shiftId/reassign', authenticateAdmin, ctrl.adminReassignPickerShift);

export { adminRouter as pickerAdminRouter };
export default pickerRouter;
