import type { Request } from 'express';
import { AppError } from '../../utils/AppError';
import { hasGrant, type RbacAction } from '../../config/rbac';
import { APPROVE_ACTIONS, canDelete } from './ops-catalog';

export type OpsAct = 'view' | 'mutate' | 'delete' | 'approve';

const ACT_TO_ACTION: Record<OpsAct, RbacAction> = {
  view: 'view',
  mutate: 'edit',
  delete: 'delete',
  approve: 'approve',
};

/**
 * Ops routes are named after the dashboard page they serve, so the route is the RBAC module.
 * An action whose label reads as an approval needs `approve` on that module.
 */
export function assertOpsAccess(req: Request, route: string, act: OpsAct, actionLabel?: string): void {
  const action: RbacAction = act === 'mutate' && actionLabel && APPROVE_ACTIONS.test(actionLabel) ? 'approve' : ACT_TO_ACTION[act];
  if (!hasGrant(req.user?.permissions, route, action)) {
    throw AppError.forbidden(`Your role does not have "${action}" access to this module`);
  }
}

export function assertCanDelete(req: Request, route: string): void {
  if (!canDelete(route)) throw AppError.forbidden('This record cannot be deleted');
  assertOpsAccess(req, route, 'delete');
}

export function actor(req: Request): string {
  return req.user?.name || req.user?.email || 'Admin';
}
