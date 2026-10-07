import { Router, type NextFunction, type Request, type Response } from 'express';
import { requirePermission } from '../../middleware/auth.middleware';
import { PERMISSIONS } from '../../config/permissions';
import * as activityLogsController from './activity-logs.controller';
import { scopeKeys } from '../../middleware/scope.middleware';
import { AppError } from '../../utils/AppError';

/**
 * Sessions, access logs and the audit trail record activity across every location and account,
 * so a location-scoped caller (e.g. an Operations Admin restricted to a store group) is refused.
 */
function networkWideOnly(req: Request, _res: Response, next: NextFunction): void {
  if (scopeKeys(req, 'darkstore') === null && scopeKeys(req, 'warehouse') === null) return next();
  next(AppError.forbidden('Activity and audit logs cover every location and are only available to network-wide roles.', 'SCOPE_VIOLATION'));
}

export const sessionsRouter = Router();
sessionsRouter.use(networkWideOnly);
sessionsRouter.get('/', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.getSessions);
sessionsRouter.delete('/:id', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.revokeSession);

export const accessLogsRouter = Router();
accessLogsRouter.use(networkWideOnly);
accessLogsRouter.get('/', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.getAccessLogs);

export const auditLogsRouter = Router();
auditLogsRouter.use(networkWideOnly);
auditLogsRouter.get('/logs', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.listAuditLogs);
auditLogsRouter.get('/logs/stats', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.getAuditLogStats);
auditLogsRouter.get('/logs/:id', requirePermission(PERMISSIONS.COMPLIANCE_AUDIT_READ), activityLogsController.getAuditLog);
