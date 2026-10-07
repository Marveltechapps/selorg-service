import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../../utils/AppError';
import { hasGrant } from '../../config/rbac';
import { ResponseFormatter } from '../../utils/response';
import * as ordersService from './orders.service';
import { statusCodeOf } from './order-pricing-guard';
import { Order } from './order.model';
import { orderFilter } from './order.repository';
import { scopeKeys } from '../../middleware/scope.middleware';
import { applyStoreScope } from '../admin/admin-orders.controller';
import { assertDarkStoreAccess } from '../admin/staff-scope';
import type { CreateOrderInput, RateOrderInput, VerifyOrderOtpInput, UpdateOrderStatusInput } from './order.validation';
import {
  persistCustomerOrderIdempotency,
  readCustomerIdempotencyKey,
  replayCustomerOrderIdempotency,
} from './order.idempotency';

/** A dark-store-scoped admin may only touch orders that belong to one of their stores. */
async function assertOrderInScope(req: Request, idOrNumber: string): Promise<void> {
  if (scopeKeys(req, 'darkstore') === null) return;
  const order = await Order.findOne(orderFilter(idOrNumber)).select('storeId').lean();
  if (!order) return;
  await assertDarkStoreAccess(req, order.storeId);
}

function requireCustomerId(req: Request): string {
  if (!req.customer?._id) throw AppError.unauthorized();
  return req.customer._id;
}

/** TS can't narrow `Record<string, unknown> | { error: string }` via `'error' in x` alone. */
function errorOf(x: unknown): string | null {
  return x && typeof x === 'object' && 'error' in x ? String((x as { error: unknown }).error) : null;
}

export async function list(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const page = parseInt(String(req.query.page || ''), 10) || 1;
    const limit = Math.min(parseInt(String(req.query.limit || ''), 10) || 20, 100);
    const status = (req.query.status as string) || undefined;
    const result = await ordersService.listOrders(userId, page, limit, status);
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function getDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const order = await ordersService.getOrderById(userId, req.params.id);
    if (!order) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success(order));
  } catch (err) {
    next(err);
  }
}

export async function create(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const idempotencyKey = readCustomerIdempotencyKey(req);
    if (idempotencyKey) {
      const replay = await replayCustomerOrderIdempotency(userId, idempotencyKey);
      if (replay) {
        res.status(replay.statusCode).json(ResponseFormatter.success(replay.body));
        return;
      }
    }

    const order = await ordersService.createOrder(userId, req.body as CreateOrderInput);
    const err = errorOf(order);
    if (err) {
      const statusCode = statusCodeOf(order, 400);
      res.status(statusCode).json(ResponseFormatter.error(err, statusCode));
      return;
    }
    if (idempotencyKey) {
      await persistCustomerOrderIdempotency(userId, idempotencyKey, order, 201);
    }
    res.status(201).json(ResponseFormatter.success(order));
  } catch (err) {
    next(err);
  }
}

export async function cancel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const body = req.body as { reason?: string; refundMethod?: 'wallet' | 'bank_transfer'; bankAccount?: { accountHolder: string; accountNumber: string; ifsc: string; bankName: string } };
    const order = await ordersService.cancelOrder(userId, req.params.id, body?.reason, {
      method: body?.refundMethod,
      bankAccount: body?.bankAccount,
    });
    if (!order) throw AppError.notFound('Order');
    const err = errorOf(order);
    if (err) {
      res.status(400).json(ResponseFormatter.error(err, 400));
      return;
    }
    res.status(200).json(ResponseFormatter.success(order));
  } catch (err) {
    next(err);
  }
}

export async function status(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const order = await ordersService.getOrderById(userId, req.params.id);
    if (!order) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success({ status: order.status, ...order }));
  } catch (err) {
    next(err);
  }
}

export async function rate(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const { rating, comment } = req.body as RateOrderInput;
    const order = await Order.findOneAndUpdate({ _id: req.params.id, userId }, { ratingScore: rating, ratingComment: comment || '' }, { new: true });
    if (!order) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success({ message: 'Rating recorded', rating: order.ratingScore }));
  } catch (err) {
    next(err);
  }
}

export async function verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const { otp } = req.body as VerifyOrderOtpInput;
    const order = await Order.findOne({ _id: req.params.id, userId });
    if (!order) throw AppError.notFound('Order');

    if (order.otpVerified) {
      res.status(200).json(ResponseFormatter.success({ verified: true, message: 'OTP already verified' }));
      return;
    }

    order.otpAttempts = (order.otpAttempts || 0) + 1;
    if (order.otpAttempts > 5) {
      await order.save();
      res.status(429).json(ResponseFormatter.error('Too many OTP attempts', 429));
      return;
    }

    if (order.deliveryOtp === otp) {
      order.otpVerified = true;
      order.status = 'delivered';
      order.deliveredAt = new Date();
      // COD stays cod_pending until the rider cash deposit settles it.
      order.timeline.push({ status: 'delivered', timestamp: new Date(), note: 'OTP verified, order delivered', actor: 'rider' });
      await order.save();
      res.status(200).json(ResponseFormatter.success({ verified: true, message: 'OTP verified successfully' }));
    } else {
      await order.save();
      res.status(400).json(ResponseFormatter.error('Invalid OTP', 400, { attemptsRemaining: 5 - order.otpAttempts }));
    }
  } catch (err) {
    next(err);
  }
}

export async function canCancel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const result = await ordersService.canCustomerCancel(userId, req.params.id);
    // Expose both `allowed` (cancellation service) and `canCancel` (customer app contract).
    res.status(200).json(
      ResponseFormatter.success({
        ...result,
        canCancel: result.allowed,
      }),
    );
  } catch (err) {
    next(err);
  }
}

export async function active(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const order = await ordersService.getActiveOrder(userId);
    res.status(200).json(ResponseFormatter.success(order || null));
  } catch (err) {
    next(err);
  }
}

export async function tracking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const order = await ordersService.getOrderTracking(userId, req.params.id);
    if (!order) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success(order));
  } catch (err) {
    next(err);
  }
}

/** Dashboard/rider status transition — admin-authenticated, not customer-authenticated (matches legacy `authenticateToken` on this route). */
export async function updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status: newStatus, actor, note, riderId } = req.body as UpdateOrderStatusInput;
    if (!newStatus) {
      res.status(400).json(ResponseFormatter.error('status is required', 400));
      return;
    }
    if (
      String(newStatus).toLowerCase() === 'cancelled' &&
      !hasGrant(req.user?.permissions, 'orders', 'cancel') &&
      !hasGrant(req.user?.permissions, 'ds-orders', 'cancel')
    ) {
      throw AppError.forbidden('You do not have permission to cancel orders', 'FORBIDDEN');
    }
    await assertOrderInScope(req, req.params.id!);
    const staff = req.user?.name || req.user?.email;
    const result = await ordersService.updateCustomerOrderStatus(req.params.id, newStatus, {
      actor: actor || (staff ? `admin · ${staff}` : undefined),
      note,
      riderId,
    });
    const statusErr = errorOf(result);
    if (statusErr) {
      res.status(400).json(ResponseFormatter.error(statusErr, 400));
      return;
    }
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function reorder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const result = await ordersService.reorderItems(userId, req.params.id);
    const reorderErr = errorOf(result);
    if (reorderErr) {
      res.status(400).json(ResponseFormatter.error(reorderErr, 400));
      return;
    }
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

// ─── Admin (dashboard) endpoints ──────────────────────────────────────────────

export async function adminList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = parseInt(String(req.query.page || ''), 10) || 1;
    const limit = Math.min(parseInt(String(req.query.limit || ''), 10) || 20, 200);
    const status = (req.query.status as string) || undefined;
    const riderId = (req.query.riderId as string) || undefined;
    const search = (req.query.search as string) || undefined;
    const date = (req.query.date as string) || undefined;
    const scope: Record<string, unknown> = {};
    await applyStoreScope(req, scope);
    const result = await ordersService.adminListOrders(page, limit, { status, storeFilter: scope.storeId, riderId, search, date });
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function adminGetDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertOrderInScope(req, req.params.id!);
    const order = await ordersService.adminGetOrderById(req.params.id);
    if (!order) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success(order));
  } catch (err) {
    next(err);
  }
}

export async function adminAddNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const note = String(req.body?.note || '').trim();
    if (!note) throw AppError.badRequest('note is required');
    await assertOrderInScope(req, req.params.id!);
    const logs = await ordersService.adminAddOrderNote(req.params.id, note, String(req.body?.visibility || 'Ops team'));
    if (!logs) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success({ data: logs }));
  } catch (err) {
    next(err);
  }
}

const CONTACT_CHANNELS = ['Call', 'SMS', 'WhatsApp', 'Push notification'];

export async function adminContactCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const channel = String(req.body?.channel || '');
    const template = String(req.body?.template || '').trim();
    if (!CONTACT_CHANNELS.includes(channel)) throw AppError.badRequest('Choose a contact channel');
    if (!template) throw AppError.badRequest('template is required');
    await assertOrderInScope(req, req.params.id!);
    const result = await ordersService.adminContactCustomer(
      req.params.id,
      { channel, template, message: String(req.body?.message || '').slice(0, 1000) },
      req.user?.name || req.user?.email || 'admin',
    );
    if (!result) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success(result));
  } catch (err) {
    next(err);
  }
}

export async function adminGetLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await assertOrderInScope(req, req.params.id!);
    const logs = await ordersService.adminGetOrderLogs(req.params.id);
    if (!logs) throw AppError.notFound('Order');
    res.status(200).json(ResponseFormatter.success({ data: logs }));
  } catch (err) {
    next(err);
  }
}
