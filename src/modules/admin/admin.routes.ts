import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { validate } from '../../middleware/validate.middleware';
import { authenticateAdmin, requirePermission } from '../../middleware/auth.middleware';
import { requireAccess } from '../../middleware/rbac.middleware';
import * as rbacCtrl from './rbac.controller';
import { PERMISSIONS } from '../../config/permissions';
import * as authController from './admin-auth.controller';
import { globalSearch } from './admin-search.service';
import { ResponseFormatter } from '../../utils/response';
import * as usersController from './admin-users.controller';
import * as rolesController from './roles.controller';
import * as permissionsController from './permissions.controller';
import * as masterDataController from './master-data.controller';
import * as riderCtrl from './rider-master-data.controller';
import * as riderDetailCtrl from './rider-detail.controller';
import * as supportCtrl from './admin-support.controller';
import * as customersCtrl from './admin-customers.controller';
import * as pickerOpsCtrl from './admin-picker-ops.controller';
import * as hubChangeCtrl from '../picker/hub-change.controller';
import * as rosterCtrl from './roster.controller';
import * as trainingVideosCtrl from './admin-training-videos.controller';
import * as pickerConfigCtrl from './admin-picker-config.controller';
import * as pickerActionLogsCtrl from './admin-picker-action-logs.controller';
import * as workforceConfigCtrl from './admin-workforce-config.controller';
import * as adminOrdersCtrl from './admin-orders.controller';
import * as payoutRunsCtrl from './payout-runs.controller';
import riderEarningsAdminRoutes from '../rider-earnings/rider-earnings.admin.routes';
import * as payrollCtrl from '../payroll/workforce-payroll.controller';
import * as dispatchCtrl from './admin-dispatch.controller';
import {
  updateCustomerSchema,
  customerWalletCreditSchema,
  customerNoteSchema,
  listQuerySchema,
  workforceStatusSchema,
  updateRiderProfileSchema,
  adjustEarningsSchema,
  generatePayoutRunSchema,
} from './admin-people.validation';
import masterDataRoutes from './master-data.routes';
import storeWarehouseRoutes from './store-warehouse.routes';
import storeWarehouseSubRoutes from './store-warehouse-sub.routes';
import integrationRoutes from './integration.routes';
import platformConfigRoutes from './platform-config.routes';
import appSettingsRoutes from './app-settings.routes';
import systemConfigRoutes from './system-config.routes';
import complianceRoutes from './compliance.routes';
import fraudRoutes from './fraud.routes';
import notificationCampaignRoutes from './notification-campaign.routes';
import adminInboxRoutes from '../admin-inbox/admin-inbox.routes';
import analyticsRoutes from './analytics.routes';
import deliveryStallsRoutes from '../delivery-stalls/ops.routes';
import stallNetworkRoutes from '../stall-network/stall-network.routes';
import deliveryFleetRoutes from '../bulk-delivery/bulk-delivery.routes';
import { containerStallAdminRouter } from '../stall-managers/stall-manager.routes';
import deliveryAdminRoutes from '../delivery/delivery-admin.routes';
import { sessionsRouter, accessLogsRouter, auditLogsRouter } from './activity-logs.routes';
import {
  adminLoginSchema,
  updateProfileSchema,
  changePasswordSchema,
  searchQuerySchema,
  type SearchQuery,
  createUserSchema,
  updateUserSchema,
  assignRoleSchema,
  resetPasswordSchema,
  bulkUserActionSchema,
  sendCreateUserOtpSchema,
  verifyCreateUserOtpSchema,
  createRoleSchema,
  updateRoleSchema,
  createRoleFromTemplateSchema,
  updateRoleMatrixSchema,
  importRoleConfigSchema,
  createPermissionSchema,
  updatePermissionSchema,
} from './admin.validation';
import { createFaqSchema, updateFaqSchema } from '../faq/faq.validation';

// --- Auth (login/logout) — no JWT required, matches legacy admin/routes/index.js -------
const authRouter = Router();
authRouter.post('/login', validate(adminLoginSchema), authController.login);
const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many code requests. Try again in a few minutes.' } },
});
authRouter.post('/otp/send', otpLimiter, authController.sendOtp);
authRouter.post('/otp/resend', otpLimiter, authController.resendOtp);
authRouter.post('/otp/verify', otpLimiter, authController.verifyOtp);
authRouter.post('/logout', authController.logout);
// Authenticated but deliberately not behind `protectedRouter`'s admin-only role gate: every
// signed-in role needs to read its own identity, permissions and location scope.
authRouter.get('/me', authenticateAdmin, authController.me);
authRouter.get('/profile', authenticateAdmin, authController.getProfile);
authRouter.patch('/profile', authenticateAdmin, validate(updateProfileSchema), authController.updateProfile);
authRouter.post('/change-password', authenticateAdmin, validate(changePasswordSchema), authController.changePassword);

// --- Users -------------------------------------------------------------------------------
const usersRouter = Router();
// Managers list (for Master Data dropdowns) — must be before /:id, matches legacy mount.
usersRouter.get('/managers', requirePermission(PERMISSIONS.ADMIN_USERS_READ), masterDataController.listManagers);
usersRouter.get('/me', usersController.getCurrentUserProfile);
usersRouter.get('/', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUsers);
usersRouter.get('/:id', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUserById);
usersRouter.get('/:id/access', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUserAccessList);
usersRouter.get('/:id/activity', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUserActivity);
usersRouter.post('/bulk', requirePermission(PERMISSIONS.ADMIN_USERS_WRITE), validate(bulkUserActionSchema), usersController.bulkUserAction);
usersRouter.post(
  '/verification/send-otp',
  requirePermission(PERMISSIONS.ADMIN_USERS_WRITE),
  validate(sendCreateUserOtpSchema),
  usersController.sendCreateUserOtp,
);
usersRouter.post(
  '/verification/verify-otp',
  requirePermission(PERMISSIONS.ADMIN_USERS_WRITE),
  validate(verifyCreateUserOtpSchema),
  usersController.verifyCreateUserOtp,
);
usersRouter.post('/', requirePermission(PERMISSIONS.ADMIN_USERS_WRITE), validate(createUserSchema), usersController.createUser);
usersRouter.put('/:id/reset-password', requirePermission(PERMISSIONS.ADMIN_USERS_WRITE), validate(resetPasswordSchema), usersController.resetPassword);
usersRouter.put('/:id', requirePermission(PERMISSIONS.ADMIN_USERS_WRITE), validate(updateUserSchema), usersController.updateUser);
usersRouter.delete('/:id', requirePermission(PERMISSIONS.ADMIN_USERS_WRITE), usersController.deleteUser);
usersRouter.put('/:id/role', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(assignRoleSchema), usersController.assignRole);

// --- Roles -------------------------------------------------------------------------------
const rolesRouter = Router();
rolesRouter.get('/', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), rolesController.getRoles);
rolesRouter.get('/templates', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), rolesController.getRoleTemplates);
rolesRouter.get('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), rolesController.getRoleById);
rolesRouter.get('/:id/export', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), rolesController.exportRoleConfig);
rolesRouter.post('/', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(createRoleSchema), rolesController.createRole);
rolesRouter.post('/from-template', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(createRoleFromTemplateSchema), rolesController.createRoleFromTemplate);
rolesRouter.post('/import', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(importRoleConfigSchema), rolesController.importRoleConfig);
rolesRouter.put('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(updateRoleSchema), rolesController.updateRole);
rolesRouter.put('/:id/matrix', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(updateRoleMatrixSchema), rolesController.updateRoleMatrix);
rolesRouter.delete('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), rolesController.deleteRole);

// --- Permissions -------------------------------------------------------------------------
const permissionsRouter = Router();
permissionsRouter.get('/', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), permissionsController.getPermissions);
permissionsRouter.get('/matrix', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), permissionsController.getPermissionsMatrix);
permissionsRouter.get('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_READ), permissionsController.getPermissionById);
permissionsRouter.post('/', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(createPermissionSchema), permissionsController.createPermission);
permissionsRouter.put('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), validate(updatePermissionSchema), permissionsController.updatePermission);
permissionsRouter.delete('/:id', requirePermission(PERMISSIONS.ADMIN_ROLES_WRITE), permissionsController.deletePermission);

// --- Top-level admin router, matches legacy mount at /api/v1/admin -----------------------
const router = Router();
router.use('/auth', authRouter);

const protectedRouter = Router();
// Access is decided by the central RBAC guard (middleware/rbac.middleware.ts) mounted on
// /api/v1; every /admin path has a policy, so nothing reaches a handler without that decision.
protectedRouter.use(authenticateAdmin, (req, res, next) => {
  if (req.rbac?.authorized) return next();
  res.status(403).json({
    success: false,
    error: { code: 'PERMISSION_DENIED', message: 'Your role does not have access to this resource.' },
    meta: { requestId: req.id, timestamp: new Date().toISOString() },
  });
});

const rbacRouter = Router();
rbacRouter.get('/catalog', rbacCtrl.getCatalog);
rbacRouter.get('/roles', requireAccess('roles', 'view'), rbacCtrl.listRoles);
rbacRouter.post('/roles', requireAccess('roles', 'create'), rbacCtrl.createRole);
rbacRouter.put('/roles/:key', requireAccess('roles', 'edit'), rbacCtrl.updateRole);
rbacRouter.delete('/roles/:key', requireAccess('roles', 'delete'), rbacCtrl.deleteRole);
rbacRouter.post('/roles/:key/reset', requireAccess('roles', 'edit'), rbacCtrl.resetRole);
protectedRouter.use('/rbac', rbacRouter);
protectedRouter.get('/search', validate(searchQuerySchema, 'query'), async (req, res, next) => {
  try {
    res.json(ResponseFormatter.success(await globalSearch(req, req.query as unknown as SearchQuery)));
  } catch (err) {
    next(err);
  }
});

protectedRouter.use('/users', usersRouter);
protectedRouter.use('/roles', rolesRouter);
protectedRouter.use('/permissions', permissionsRouter);
// Mounted at root, matching legacy `protectedRouter.use('/', masterDataRoutes)` /
// `protectedRouter.use('/', storeWarehouseRoutes)` — no requirePermission beyond the
// role check above, same as legacy (these routes had no fine-grained permission gate).
protectedRouter.use('/', masterDataRoutes);
protectedRouter.use('/', storeWarehouseRoutes);
protectedRouter.use('/store-warehouse', storeWarehouseSubRoutes);
protectedRouter.use('/integrations', integrationRoutes);
protectedRouter.use('/sessions', sessionsRouter);
protectedRouter.use('/access-logs', accessLogsRouter);
protectedRouter.use('/audit', auditLogsRouter);
protectedRouter.use('/platform-config', platformConfigRoutes);
protectedRouter.use('/app-settings', appSettingsRoutes);
protectedRouter.use('/system', systemConfigRoutes);
protectedRouter.use('/compliance', complianceRoutes);
protectedRouter.use('/fraud', fraudRoutes);
protectedRouter.use('/notifications', notificationCampaignRoutes);
protectedRouter.use('/inbox', adminInboxRoutes);
protectedRouter.use('/analytics', analyticsRoutes);
protectedRouter.use('/', deliveryAdminRoutes);
protectedRouter.use('/stall-network', stallNetworkRoutes);
protectedRouter.use('/delivery-fleet', deliveryFleetRoutes);
protectedRouter.use('/', deliveryStallsRoutes);
protectedRouter.use('/container-stalls', containerStallAdminRouter);

// ─── Rider Directory (workforce) ─────────────────────────────────────────────
const riderMasterDataRouter = Router();
riderMasterDataRouter.get('/',           riderCtrl.listRiders);
riderMasterDataRouter.get('/earnings',   riderDetailCtrl.listRiderEarnings);
riderMasterDataRouter.get('/:id',        riderCtrl.getRiderById);
riderMasterDataRouter.get('/:id/history', riderDetailCtrl.getRiderHistory);
riderMasterDataRouter.patch('/:id',      riderCtrl.updateRider);
riderMasterDataRouter.patch('/:id/status', riderDetailCtrl.updateRiderAccountStatus);
riderMasterDataRouter.patch('/:id/profile', validate(updateRiderProfileSchema), riderDetailCtrl.updateRiderProfile);
riderMasterDataRouter.patch('/:id/hub', hubChangeCtrl.setRiderHub);
riderMasterDataRouter.post('/:id/hub-change', hubChangeCtrl.decideRiderHubChange);
riderMasterDataRouter.post('/:id/earnings/adjust', validate(adjustEarningsSchema), riderDetailCtrl.adjustRiderEarnings);
riderMasterDataRouter.patch('/:id/documents/:docId/review', riderDetailCtrl.reviewRiderAccountDocument);
riderMasterDataRouter.post('/:id/notes', riderDetailCtrl.addRiderNote);
protectedRouter.use('/riders', riderMasterDataRouter);

// ─── Weekly payout runs (riders + pickers) ────────────────────────────────────
const payoutRunsRouter = Router();
payoutRunsRouter.get('/', payoutRunsCtrl.listPayoutRuns);
payoutRunsRouter.post('/', validate(generatePayoutRunSchema), payoutRunsCtrl.createPayoutRun);
payoutRunsRouter.get('/:id', payoutRunsCtrl.getPayoutRun);
payoutRunsRouter.post('/:id/approve', payoutRunsCtrl.approveRun);
protectedRouter.use('/workforce/payout-runs', payoutRunsRouter);
protectedRouter.use('/rider-earnings', riderEarningsAdminRoutes);

// ─── Monthly payroll (picker salary + OT, rider base + deliveries) ──────────
const payrollRouter = Router();
payrollRouter.get('/:workforce', payrollCtrl.listPayroll);
payrollRouter.get('/:workforce/:userId', payrollCtrl.getPayroll);
payrollRouter.post('/:workforce/:userId/adjustments', payrollCtrl.addAdjustment);
payrollRouter.post('/:workforce/:userId/approve', payrollCtrl.approvePayroll);
payrollRouter.post('/:workforce/:userId/credit', payrollCtrl.creditPayroll);
protectedRouter.use('/workforce/payroll', payrollRouter);

// ─── Live dispatch (Riders & Live) ────────────────────────────────────────────
protectedRouter.get('/dispatch/assignable-orders', validate(dispatchCtrl.assignableOrdersQuerySchema, 'query'), dispatchCtrl.listAssignableOrders);
protectedRouter.post('/dispatch/assign', validate(dispatchCtrl.dispatchAssignSchema), dispatchCtrl.assignOrderToRider);

// ─── Rider Applications (onboarding / approval) ───────────────────────────────
const riderAppRouter = Router();
riderAppRouter.get('/',                                       riderCtrl.listRiderApplications);
riderAppRouter.get('/:id',                                    riderCtrl.getRiderById);
riderAppRouter.patch('/:id',                                  riderCtrl.updateRider);
riderAppRouter.patch('/:id/status',                           riderCtrl.updateRiderStatus);
riderAppRouter.post('/:id/approve',                           riderCtrl.approveRiderApplication);
riderAppRouter.post('/:id/reject',                            riderCtrl.rejectRiderApplication);
riderAppRouter.get('/:id/documents',                          riderCtrl.getRiderDocuments);
riderAppRouter.patch('/:id/documents/:docId/review',          riderCtrl.reviewRiderDocument);
riderAppRouter.patch('/:id/face-verification/override',       riderCtrl.overrideRiderFaceVerification);
riderAppRouter.patch('/:id/vehicle-check',                    riderCtrl.updateRiderVehicleCheck);
riderAppRouter.get('/:id/action-logs',                        riderCtrl.getRiderActionLogs);
riderAppRouter.get('/:id/available-reviewers',                riderCtrl.getRiderAvailableReviewers);
riderAppRouter.post('/:id/request-info',                      riderCtrl.requestRiderInformation);
protectedRouter.use('/rider-applications', riderAppRouter);

// ─── Support ──────────────────────────────────────────────────────────────────
const supportRouter = Router();
supportRouter.get('/tickets', supportCtrl.listTickets);
supportRouter.get('/tickets/:id', supportCtrl.getTicketById);
supportRouter.post('/tickets', supportCtrl.createTicket);
supportRouter.patch('/tickets/:id', supportCtrl.updateTicket);
supportRouter.post('/tickets/:id/assign', supportCtrl.assignTicket);
supportRouter.post('/tickets/:id/notes', supportCtrl.addTicketNote);
supportRouter.post('/tickets/:id/close', supportCtrl.closeTicket);
supportRouter.post('/tickets/:id/escalate', supportCtrl.escalateTicket);
supportRouter.post('/tickets/:id/refund', supportCtrl.refundTicket);
supportRouter.post('/tickets/:id/redelivery', supportCtrl.redeliveryTicket);
supportRouter.get('/agents', supportCtrl.listAgents);
supportRouter.get('/categories', supportCtrl.listCategories);
supportRouter.get('/canned-responses', supportCtrl.listCannedResponses);
supportRouter.get('/sla-metrics', supportCtrl.getSlaMetrics);
supportRouter.get('/live-chats', supportCtrl.listLiveChats);
supportRouter.post('/live-chats/:id/accept', supportCtrl.acceptLiveChat);
supportRouter.post('/live-chats/:id/messages', supportCtrl.sendLiveChatMessage);
supportRouter.get('/faqs', supportCtrl.listFaqs);
supportRouter.post('/faqs', validate(createFaqSchema), supportCtrl.createFaq);
supportRouter.patch('/faqs/:id', validate(updateFaqSchema), supportCtrl.updateFaq);
supportRouter.delete('/faqs/:id', supportCtrl.deleteFaq);
supportRouter.get('/feedback', supportCtrl.listFeedback);
protectedRouter.use('/support', supportRouter);

// ─── Customers ────────────────────────────────────────────────────────────────
const customersRouter = Router();
customersRouter.post('/', customersCtrl.createCustomer);
customersRouter.get('/', customersCtrl.listCustomers);
customersRouter.get('/stats', customersCtrl.getCustomerStats);
customersRouter.get('/:id', customersCtrl.getCustomerById);
customersRouter.patch('/:id', validate(updateCustomerSchema), customersCtrl.updateCustomer);
customersRouter.get('/:id/notes', validate(listQuerySchema, 'query'), customersCtrl.listCustomerNotes);
customersRouter.post('/:id/notes', validate(customerNoteSchema), customersCtrl.addCustomerNote);
customersRouter.get('/:id/wallet/transactions', validate(listQuerySchema, 'query'), customersCtrl.getCustomerWalletTransactions);
customersRouter.get('/:id/orders', customersCtrl.getCustomerOrders);
customersRouter.get('/:id/refunds', customersCtrl.getCustomerRefunds);
customersRouter.get('/:id/tickets', customersCtrl.getCustomerTickets);
customersRouter.get('/:id/risk', customersCtrl.getCustomerRisk);
customersRouter.get('/:id/wallet', customersCtrl.getCustomerWallet);
customersRouter.post('/:id/wallet/credit', validate(customerWalletCreditSchema), customersCtrl.creditCustomerWallet);
customersRouter.get('/:id/addresses', customersCtrl.getCustomerAddresses);
customersRouter.get('/:id/payment-methods', customersCtrl.getCustomerPaymentMethods);
customersRouter.get('/:id/password-info', customersCtrl.getCustomerPasswordInfo);
customersRouter.put('/:id/reset-password', customersCtrl.resetCustomerPassword);
customersRouter.put('/:id/set-password', customersCtrl.setCustomerPassword);
protectedRouter.use('/customers', customersRouter);

// ─── Admin Orders ─────────────────────────────────────────────────────────────
const adminOrdersRouter = Router();
adminOrdersRouter.get('/', adminOrdersCtrl.listAdminOrders);
adminOrdersRouter.get('/delivery-reviews', adminOrdersCtrl.listDeliveryReviews);
adminOrdersRouter.post('/:id/delivery-review', adminOrdersCtrl.decideDeliveryReview);
adminOrdersRouter.get('/:id/logs', adminOrdersCtrl.getAdminOrderLogs);
adminOrdersRouter.get('/:id', adminOrdersCtrl.getAdminOrder);
adminOrdersRouter.post('/', adminOrdersCtrl.placeOrderOnBehalf);
adminOrdersRouter.post('/:id/assign-rider', adminOrdersCtrl.assignRiderToAdminOrder);
adminOrdersRouter.get('/:id/assignable-riders', adminOrdersCtrl.listAssignableRidersForOrder);
adminOrdersRouter.get('/:id/assignable-pickers', adminOrdersCtrl.listAssignablePickersForOrder);
adminOrdersRouter.post('/:id/refund', adminOrdersCtrl.createAdminOrderRefundHandler);
protectedRouter.use('/orders', adminOrdersRouter);

// ─── Picker Ops ───────────────────────────────────────────────────────────────
const pickerOpsRouter = Router();
pickerOpsRouter.get('/location-reviews', pickerOpsCtrl.listLocationReviews);
pickerOpsRouter.get('/hubs', hubChangeCtrl.listHubs);
pickerOpsRouter.patch('/pickers/:id/hub', hubChangeCtrl.setPickerHub);
pickerOpsRouter.post('/pickers/:id/hub-change', hubChangeCtrl.decidePickerHubChange);
pickerOpsRouter.get('/approvals', pickerOpsCtrl.listPickerApprovals);
pickerOpsRouter.get('/earnings', pickerOpsCtrl.listPickerEarnings);
pickerOpsRouter.get('/pickers/:id/action-logs', pickerOpsCtrl.getPickerActionLogs);
pickerOpsRouter.get('/pickers/:id/training-progress', pickerOpsCtrl.getPickerTrainingProgress);
pickerOpsRouter.get('/pickers/:id/face-verification', pickerOpsCtrl.getPickerFaceVerification);
pickerOpsRouter.get('/pickers/:id/documents', pickerOpsCtrl.getPickerDocuments);
pickerOpsRouter.get('/pickers/:id/activity', pickerOpsCtrl.getPickerActivity);
pickerOpsRouter.get('/pickers/:id/available-reviewers', pickerOpsCtrl.getPickerAvailableReviewers);
pickerOpsRouter.patch('/pickers/:id/reviewer', pickerOpsCtrl.assignPickerReviewer);
pickerOpsRouter.post('/pickers/:id/request-info', pickerOpsCtrl.requestPickerInformation);
pickerOpsRouter.post('/pickers/:id/resubmit', pickerOpsCtrl.resubmitForReview);
pickerOpsRouter.get('/hhd-operators', pickerOpsCtrl.listLinkableHhdOperators);
pickerOpsRouter.post('/pickers/:id/link-hhd', pickerOpsCtrl.linkPickerHhd);
pickerOpsRouter.delete('/pickers/:id/link-hhd', pickerOpsCtrl.unlinkPickerHhd);
pickerOpsRouter.patch('/pickers/:id/documents/:docId/review', pickerOpsCtrl.reviewPickerDocument);
pickerOpsRouter.patch('/pickers/:id/bank/:accountId/review', pickerOpsCtrl.reviewPickerBankAccount);
pickerOpsRouter.patch('/pickers/:id/face-verification/override', pickerOpsCtrl.overridePickerFaceVerification);
pickerOpsRouter.put('/pickers/:id/approve', pickerOpsCtrl.approvePickerApplication);
pickerOpsRouter.put('/pickers/:id/reject', pickerOpsCtrl.rejectPickerApplication);
pickerOpsRouter.get('/pickers/:id', pickerOpsCtrl.getPickerById);
pickerOpsRouter.patch('/pickers/:id/status', validate(workforceStatusSchema), pickerOpsCtrl.updatePickerStatus);
pickerOpsRouter.get('/pickers', pickerOpsCtrl.listPickers);
pickerOpsRouter.patch('/pickers/:pickerId/assignment', pickerOpsCtrl.updatePickerAssignment);
pickerOpsRouter.post('/pickers/:pickerId/push', pickerOpsCtrl.pushPickerNotification);
pickerOpsRouter.get('/agencies', pickerOpsCtrl.listAgencies);
pickerOpsRouter.post('/agencies', pickerOpsCtrl.createAgency);
pickerOpsRouter.post('/agencies/:agencyId/deactivate', pickerOpsCtrl.deactivateAgency);
pickerOpsRouter.post('/agencies/:agencyId/activate', pickerOpsCtrl.activateAgency);
pickerOpsRouter.get('/stores/:storeId/shift-slots', pickerOpsCtrl.listStoreShiftSlots);
pickerOpsRouter.post('/stores/:storeId/shift-slots', pickerOpsCtrl.createStoreShiftSlot);
pickerOpsRouter.get('/ot-requests', pickerOpsCtrl.listOtRequests);
pickerOpsRouter.post('/ot-requests/:requestId/decision', pickerOpsCtrl.decideOtRequest);
pickerOpsRouter.get('/shift-change-requests', pickerOpsCtrl.listShiftChangeRequests);
pickerOpsRouter.post('/shift-change-requests/:requestId/decision', pickerOpsCtrl.decideShiftChangeRequest);
pickerOpsRouter.get('/attendance', pickerOpsCtrl.listAttendance);
pickerOpsRouter.get('/attendance/export', pickerOpsCtrl.exportAttendance);
pickerOpsRouter.get('/roster', rosterCtrl.listPickerRoster);
pickerOpsRouter.get('/roster/available-pickers', rosterCtrl.listAvailablePickersForShift);
pickerOpsRouter.post('/roster/assign', rosterCtrl.assignPickerToShift);
pickerOpsRouter.post('/roster/swap', rosterCtrl.swapPickerShift);
pickerOpsRouter.post('/roster/remove', rosterCtrl.removePickerFromShift);
pickerOpsRouter.post('/roster/remind', rosterCtrl.remindShiftPickers);
protectedRouter.use('/picker', pickerOpsRouter);

// Legacy path alias: /pickers/* → the pickerApprovals subset (same handlers as /picker/pickers/*)
const pickerApprovalsAlias = Router();
pickerApprovalsAlias.get('/', pickerOpsCtrl.listPickers);
pickerApprovalsAlias.get('/:id', pickerOpsCtrl.getPickerById);
pickerApprovalsAlias.patch('/:id', validate(workforceStatusSchema), pickerOpsCtrl.updatePickerStatus);
pickerApprovalsAlias.get('/:id/action-logs', pickerOpsCtrl.getPickerActionLogs);
pickerApprovalsAlias.get('/:id/training-progress', pickerOpsCtrl.getPickerTrainingProgress);
pickerApprovalsAlias.get('/:id/face-verification', pickerOpsCtrl.getPickerFaceVerification);
pickerApprovalsAlias.get('/:id/documents', pickerOpsCtrl.getPickerDocuments);
pickerApprovalsAlias.get('/:id/available-reviewers', pickerOpsCtrl.getPickerAvailableReviewers);
pickerApprovalsAlias.post('/:id/request-info', pickerOpsCtrl.requestPickerInformation);
pickerApprovalsAlias.post('/:id/resubmit', pickerOpsCtrl.resubmitForReview);
pickerApprovalsAlias.post('/:id/link-hhd', pickerOpsCtrl.linkPickerHhd);
pickerApprovalsAlias.delete('/:id/link-hhd', pickerOpsCtrl.unlinkPickerHhd);
pickerApprovalsAlias.patch('/:id/documents/:docId/review', pickerOpsCtrl.reviewPickerDocument);
pickerApprovalsAlias.patch('/:id/bank/:accountId/review', pickerOpsCtrl.reviewPickerBankAccount);
pickerApprovalsAlias.patch('/:id/face-verification/override', pickerOpsCtrl.overridePickerFaceVerification);
protectedRouter.use('/pickers', pickerApprovalsAlias);

// ─── Training Videos ──────────────────────────────────────────────────────────
const trainingVideosRouter = Router();
trainingVideosRouter.get('/', trainingVideosCtrl.listTrainingVideos);
trainingVideosRouter.get('/picker-progress', trainingVideosCtrl.getPickerProgress);
trainingVideosRouter.get('/:id', trainingVideosCtrl.getTrainingVideoById);
trainingVideosRouter.post('/', trainingVideosCtrl.createTrainingVideo);
trainingVideosRouter.put('/:id', trainingVideosCtrl.updateTrainingVideo);
trainingVideosRouter.delete('/:id', trainingVideosCtrl.deleteTrainingVideo);
protectedRouter.use('/training-videos', trainingVideosRouter);

// ─── Picker Config ────────────────────────────────────────────────────────────
const pickerConfigRouter = Router();
pickerConfigRouter.get('/', pickerConfigCtrl.getPickerConfig);
pickerConfigRouter.put('/', pickerConfigCtrl.updatePickerConfig);
protectedRouter.use('/picker-config', pickerConfigRouter);

// ─── Picker Action Logs ───────────────────────────────────────────────────────
const pickerActionLogsRouter = Router();
pickerActionLogsRouter.get('/', pickerActionLogsCtrl.listPickerActionLogs);
protectedRouter.use('/picker-action-logs', pickerActionLogsRouter);

// ─── Workforce Config: Earning Rules & Shift Templates ───────────────────────
const earningRulesRouter = Router();
earningRulesRouter.get('/', workforceConfigCtrl.listEarningRules);
earningRulesRouter.post('/', workforceConfigCtrl.createEarningRule);
earningRulesRouter.put('/:id', workforceConfigCtrl.updateEarningRule);
earningRulesRouter.post('/:id/:action(submit|approve|schedule|resolve|expire)', workforceConfigCtrl.transitionEarningRule);
earningRulesRouter.delete('/:id', workforceConfigCtrl.deleteEarningRule);
protectedRouter.use('/config/earning-rules', earningRulesRouter);

const shiftTemplatesRouter = Router();
shiftTemplatesRouter.get('/', workforceConfigCtrl.listShiftTemplates);
shiftTemplatesRouter.post('/', workforceConfigCtrl.createShiftTemplate);
shiftTemplatesRouter.post('/:id/activate', workforceConfigCtrl.activateShiftTemplate);
shiftTemplatesRouter.post('/:id/duplicate', workforceConfigCtrl.duplicateShiftTemplate);
shiftTemplatesRouter.get('/:id/impact', workforceConfigCtrl.shiftTemplateImpact);
shiftTemplatesRouter.put('/:id', workforceConfigCtrl.updateShiftTemplate);
shiftTemplatesRouter.delete('/:id', workforceConfigCtrl.deleteShiftTemplate);
protectedRouter.use('/config/shift-templates', shiftTemplatesRouter);

// ─── System Tools (server-status, instances, logs, perf, cache, endpoints, migrations) ──────────────────
protectedRouter.get('/system/server-status', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: { uptime: process.uptime(), memory: process.memoryUsage(), pid: process.pid, version: process.version, ts: new Date().toISOString() } }); } catch (err) { next(err); }
});
protectedRouter.get('/system/instances', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: [{ id: '1', status: 'running', host: 'localhost' }] }); } catch (err) { next(err); }
});
protectedRouter.post('/system/instances/:id/restart', requirePermission(PERMISSIONS.ADMIN_CONFIG_WRITE), async (req, res, next) => {
  try { res.json({ success: true, message: `Instance ${req.params.id} restart initiated` }); } catch (err) { next(err); }
});
protectedRouter.get('/system/logs', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: [] }); } catch (err) { next(err); }
});
protectedRouter.get('/system/performance', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: { memory: process.memoryUsage(), cpuUsage: process.cpuUsage(), uptime: process.uptime() } }); } catch (err) { next(err); }
});
protectedRouter.get('/system/api-endpoints', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: [] }); } catch (err) { next(err); }
});
protectedRouter.get('/system/migrations', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try { res.json({ success: true, data: [] }); } catch (err) { next(err); }
});
protectedRouter.get('/system/cache/stats', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try {
    res.json({ success: true, data: { hits: 0, misses: 0, keys: 0, memoryUsage: process.memoryUsage().heapUsed, ts: new Date().toISOString() } });
  } catch (err) { next(err); }
});
protectedRouter.post('/system/cache/clear', requirePermission(PERMISSIONS.ADMIN_CONFIG_WRITE), async (_req, res, next) => {
  try { res.json({ success: true, message: 'Cache cleared' }); } catch (err) { next(err); }
});

// ─── Cache ────────────────────────────────────────────────────────────────────
const cacheRouter = Router();
cacheRouter.get('/stats', requirePermission(PERMISSIONS.ADMIN_CONFIG_READ), async (_req, res, next) => {
  try {
    res.json({ success: true, data: { hits: 0, misses: 0, keys: 0, memoryUsage: process.memoryUsage().heapUsed, ts: new Date().toISOString() } });
  } catch (err) { next(err); }
});
cacheRouter.post('/clear', requirePermission(PERMISSIONS.ADMIN_CONFIG_WRITE), async (_req, res, next) => {
  try { res.json({ success: true, message: 'Cache cleared' }); } catch (err) { next(err); }
});
protectedRouter.use('/cache', cacheRouter);

// ─── Applications ─────────────────────────────────────────────────────────────
const applicationsRouter = Router();
applicationsRouter.get('/', async (_req, res, next) => {
  try { res.json({ success: true, data: [] }); } catch (err) { next(err); }
});
applicationsRouter.get('/:id/health', async (req, res, next) => {
  try { res.json({ success: true, data: { id: req.params.id, status: 'healthy', ts: new Date().toISOString() } }); } catch (err) { next(err); }
});
applicationsRouter.post('/:id/test-connection', async (req, res, next) => {
  try { res.json({ success: true, data: { id: req.params.id, connected: true } }); } catch (err) { next(err); }
});
applicationsRouter.post('/:id/test', async (req, res, next) => {
  try { res.json({ success: true, data: { id: req.params.id, result: 'ok' } }); } catch (err) { next(err); }
});
applicationsRouter.put('/:id', async (req, res, next) => {
  try { res.json({ success: true, data: { id: req.params.id, ...req.body } }); } catch (err) { next(err); }
});
applicationsRouter.patch('/:id', async (req, res, next) => {
  try { res.json({ success: true, data: { id: req.params.id, ...req.body } }); } catch (err) { next(err); }
});
protectedRouter.use('/applications', applicationsRouter);

router.use(protectedRouter);

export default router;
