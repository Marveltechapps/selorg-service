import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import { authenticateAdmin, requireRole, requirePermission } from '../../middleware/auth.middleware';
import { PERMISSIONS } from '../../config/permissions';
import * as authController from './admin-auth.controller';
import * as usersController from './admin-users.controller';
import * as rolesController from './roles.controller';
import * as permissionsController from './permissions.controller';
import * as masterDataController from './master-data.controller';
import masterDataRoutes from './master-data.routes';
import storeWarehouseRoutes from './store-warehouse.routes';
import integrationRoutes from './integration.routes';
import platformConfigRoutes from './platform-config.routes';
import appSettingsRoutes from './app-settings.routes';
import systemConfigRoutes from './system-config.routes';
import complianceRoutes from './compliance.routes';
import fraudRoutes from './fraud.routes';
import notificationCampaignRoutes from './notification-campaign.routes';
import analyticsRoutes from './analytics.routes';
import { sessionsRouter, accessLogsRouter, auditLogsRouter } from './activity-logs.routes';
import {
  adminLoginSchema,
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

// --- Auth (login/logout) — no JWT required, matches legacy admin/routes/index.js -------
const authRouter = Router();
authRouter.post('/login', validate(adminLoginSchema), authController.login);
authRouter.post('/logout', authController.logout);

// --- Users -------------------------------------------------------------------------------
const usersRouter = Router();
// Managers list (for Master Data dropdowns) — must be before /:id, matches legacy mount.
usersRouter.get('/managers', requirePermission(PERMISSIONS.ADMIN_USERS_READ), masterDataController.listManagers);
usersRouter.get('/me', usersController.getCurrentUserProfile);
usersRouter.get('/', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUsers);
usersRouter.get('/:id', requirePermission(PERMISSIONS.ADMIN_USERS_READ), usersController.getUserById);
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
protectedRouter.use(authenticateAdmin, requireRole('admin', 'super_admin'));
protectedRouter.use('/users', usersRouter);
protectedRouter.use('/roles', rolesRouter);
protectedRouter.use('/permissions', permissionsRouter);
// Mounted at root, matching legacy `protectedRouter.use('/', masterDataRoutes)` /
// `protectedRouter.use('/', storeWarehouseRoutes)` — no requirePermission beyond the
// role check above, same as legacy (these routes had no fine-grained permission gate).
protectedRouter.use('/', masterDataRoutes);
protectedRouter.use('/', storeWarehouseRoutes);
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
protectedRouter.use('/analytics', analyticsRoutes);
router.use(protectedRouter);

export default router;
