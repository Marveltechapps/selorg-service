import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import { hasGrant } from '../../config/rbac';
import * as usersService from './admin-users.service';
import type {
  CreateUserInput,
  UpdateUserInput,
  AssignRoleInput,
  ResetPasswordInput,
  BulkUserActionInput,
  SendCreateUserOtpInput,
  VerifyCreateUserOtpInput,
} from './admin.validation';

function actorOf(req: Request): usersService.UserActor {
  return {
    userId: req.user?.userId,
    email: req.user?.email,
    permissions: req.user?.permissions,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

export async function getUsers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, roleId, department, search } = req.query as Record<string, string | undefined>;
    const data = hasGrant(req.user?.permissions, 'users', 'view')
      ? await usersService.getUsers({ status, roleId, department, search })
      : await usersService.getLinkableWarehouseUsers(req.user?.scope, search);
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function getUserById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await usersService.getUserById(req.params.id);
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function getUserAccessList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await usersService.getUserAccessList(req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function getUserActivity(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const limit = Number(req.query.limit) || 20;
    res.json(ResponseFormatter.success(await usersService.getUserActivity(req.params.id, limit)));
  } catch (err) {
    next(err);
  }
}

export async function getCurrentUserProfile(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await usersService.getCurrentUserProfile(req.user?.userId, req.user?.email);
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function sendCreateUserOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, name } = req.body as SendCreateUserOtpInput;
    const data = await usersService.sendCreateUserOtp(email, req.user?.userId, req.user?.email, name);
    res.status(200).json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function verifyCreateUserOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { email, otp, verificationRequestId } = req.body as VerifyCreateUserOtpInput;
    const data = await usersService.verifyCreateUserOtp(email, otp, verificationRequestId);
    res.status(200).json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function createUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await usersService.createUser(req.body as CreateUserInput, req.user?.email, actorOf(req));
    res.status(201).json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function updateUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await usersService.updateUser(req.params.id, req.body as UpdateUserInput, actorOf(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function deleteUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await usersService.deleteUser(req.params.id, req.user?.email, actorOf(req));
    res.json(ResponseFormatter.success(null, 'User deleted successfully'));
  } catch (err) {
    next(err);
  }
}

export async function assignRole(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { roleId } = req.body as AssignRoleInput;
    const data = await usersService.assignRole(req.params.id, roleId, actorOf(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function resetPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { sendEmail } = req.body as ResetPasswordInput;
    const data = await usersService.resetPassword(req.params.id, sendEmail !== false, actorOf(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function bulkUserAction(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.user) throw AppError.unauthorized();
    const data = await usersService.bulkUserAction(req.body as BulkUserActionInput, actorOf(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}
