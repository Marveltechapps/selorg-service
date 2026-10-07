import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { emitOpsUpdate } from '../../services/realtime.service';
import { parseOrThrow } from '../admin/worker-approval.service';
import { actor, assertOpsAccess } from '../delivery-stalls/ops-access';
import {
  assignBulkPicker,
  assignBulkRider,
  bulkOrderOptions,
  cancelBulkOrder,
  createBulkOrder,
  getBulkOrder,
  listBulkOrders,
  listProducts,
  setBulkPayment,
  setBulkStatus,
  updateBulkOrder,
  type BulkOrderStatus,
  type BulkPaymentStatus,
} from './bulk-order.service';
import { cancelBulkOrderSchema, createBulkOrderSchema, updateBulkOrderSchema } from './bulk-order.validation';

const orderId = (req: Request) => String(req.params.id ?? req.params.bulkOrderId);

export async function products(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'view');
    const storeId = req.query.storeId ? String(req.query.storeId) : undefined;
    res.json(ResponseFormatter.success(await listProducts(storeId)));
  } catch (err) { next(err); }
}

export async function options(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'view');
    res.json(ResponseFormatter.success(await bulkOrderOptions()));
  } catch (err) { next(err); }
}

export async function list(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'view');
    const data = await listBulkOrders({
      q: req.query.q ? String(req.query.q) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      paymentStatus: req.query.paymentStatus ? String(req.query.paymentStatus) : undefined,
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      pageSize: req.query.pageSize ? Number(req.query.pageSize) : 50,
    });
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
}

export async function get(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'view');
    res.json(ResponseFormatter.success(await getBulkOrder(orderId(req))));
  } catch (err) { next(err); }
}

export async function create(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await createBulkOrder(parseOrThrow(createBulkOrderSchema, req.body ?? {}), actor(req));
    emitOpsUpdate('bulk-delivery');
    res.status(201).json(ResponseFormatter.success(data, 'Bulk order created'));
  } catch (err) { next(err); }
}

export async function update(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await updateBulkOrder(orderId(req), parseOrThrow(updateBulkOrderSchema, req.body ?? {}), actor(req));
    emitOpsUpdate('bulk-delivery');
    res.json(ResponseFormatter.success(data, 'Bulk order updated'));
  } catch (err) { next(err); }
}

export async function setStatus(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await setBulkStatus(orderId(req), req.body?.status as BulkOrderStatus, actor(req), req.body?.note);
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
}

export async function setPayment(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await setBulkPayment(orderId(req), req.body?.paymentStatus as BulkPaymentStatus, actor(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
}

export async function assignPicker(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await assignBulkPicker(orderId(req), String(req.body?.pickerId ?? req.body?.picker ?? ''), actor(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
}

export async function assignRider(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await assignBulkRider(orderId(req), String(req.body?.riderId ?? req.body?.rider ?? ''), actor(req));
    res.json(ResponseFormatter.success(data));
  } catch (err) { next(err); }
}

export async function cancel(req: Request, res: Response, next: NextFunction) {
  try {
    assertOpsAccess(req, 'bulk-orders', 'mutate');
    const data = await cancelBulkOrder(orderId(req), parseOrThrow(cancelBulkOrderSchema, req.body ?? {}), actor(req));
    emitOpsUpdate('bulk-delivery');
    res.json(ResponseFormatter.success(data, 'Bulk order cancelled'));
  } catch (err) { next(err); }
}
