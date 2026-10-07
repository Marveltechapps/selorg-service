import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as rbacService from './rbac.service';
import { parseOrThrow } from './worker-approval.service';

function actorOf(req: Request): rbacService.RoleEditActor {
  return {
    userId: req.user?.userId,
    permissions: req.user?.permissions,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

export function getCatalog(_req: Request, res: Response): void {
  res.json(ResponseFormatter.success(rbacService.getRbacCatalog()));
}

export async function listRoles(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await rbacService.listRbacRoles()));
  } catch (err) {
    next(err);
  }
}

export async function createRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(rbacService.createCustomRoleSchema, req.body);
    const role = await rbacService.createCustomRole(input, actorOf(req));
    res.status(201).json(ResponseFormatter.success(role, 'Role created'));
  } catch (err) {
    next(err);
  }
}

export async function updateRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = req.body as { permissions?: unknown };
    const role = await rbacService.updateRolePermissions(req.params.key!, body?.permissions, actorOf(req));
    res.json(ResponseFormatter.success(role, 'Role permissions saved'));
  } catch (err) {
    next(err);
  }
}

export async function resetRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const role = await rbacService.resetRolePermissions(req.params.key!, actorOf(req));
    res.json(ResponseFormatter.success(role, 'Role permissions reset to defaults'));
  } catch (err) {
    next(err);
  }
}

export async function deleteRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await rbacService.deleteCustomRole(req.params.key!, actorOf(req));
    res.json(ResponseFormatter.success({ key: req.params.key }, 'Role deleted'));
  } catch (err) {
    next(err);
  }
}
