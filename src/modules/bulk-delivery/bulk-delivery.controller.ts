import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { emitOpsUpdate } from '../../services/realtime.service';
import { parseOrThrow } from '../admin/worker-approval.service';
import { darkStoreCandidates } from '../admin/staff-scope';
import * as fleet from './fleet.service';
import * as queue from './queue.service';
import * as board from './board.service';
import * as batches from './batch.service';
import * as routes from './route.service';
import * as stops from './stop.service';
import * as exceptions from './exception.service';
import * as operators from './operator.service';
import * as tracking from './tracking.service';
import {
  batchIdParams,
  batchOptionsQuerySchema,
  batchQuerySchema,
  createBatchSchema,
  createOperatorSchema,
  createRouteSchema,
  deliverStopSchema,
  exceptionParams,
  exceptionQuerySchema,
  failStopSchema,
  holdOrderSchema,
  loadQuerySchema,
  operatorParams,
  operatorQuerySchema,
  orderParams,
  queueQuerySchema,
  releaseHoldSchema,
  rescheduleSchema,
  resolveExceptionSchema,
  routeParams,
  routeQuerySchema,
  stopParams,
  stopQuerySchema,
  updateBatchSchema,
  updateOperatorSchema,
  updateRouteSchema,
} from './ops.validation';
import {
  createVehicleSchema,
  idParamsSchema,
  retireVehicleSchema,
  updateVehicleSchema,
  vehicleListQuerySchema,
  type UpdateVehicleInput,
} from './bulk-delivery.validation';

function actor(req: Request): fleet.Actor {
  return {
    userId: req.user?.userId,
    name: req.user?.name || req.user?.email || 'Admin',
    ip: req.ip,
    userAgent: req.get?.('user-agent'),
  };
}

const idOf = (req: Request) => parseOrThrow(idParamsSchema, req.params).id;

function handler(fn: (req: Request, scope: fleet.StoreScope) => Promise<unknown>, opts: { status?: number; emit?: boolean } = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const scope = await darkStoreCandidates(req);
      const data = await fn(req, scope);
      if (opts.emit) emitOpsUpdate('bulk-delivery', { by: actor(req).name });
      res.status(opts.status ?? 200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  };
}

export const listVehicles = handler((req, scope) => fleet.listVehicles(parseOrThrow(vehicleListQuerySchema, req.query), scope));
export const vehicleStoreOptions = handler((_req, scope) => fleet.storeOptions(scope));
export const assignableVehicles = handler((req, scope) =>
  fleet.assignableVehicles(scope, typeof req.query.storeId === 'string' ? req.query.storeId : undefined),
);
export const createVehicle = handler(
  (req, scope) => fleet.createVehicle(parseOrThrow(createVehicleSchema, req.body), scope, actor(req)),
  { status: 201, emit: true },
);
export const updateVehicle = handler(
  (req, scope) => fleet.updateVehicle(idOf(req), parseOrThrow(updateVehicleSchema, req.body) as UpdateVehicleInput, scope, actor(req)),
  { emit: true },
);
export const retireVehicle = handler(
  (req, scope) => fleet.retireVehicle(idOf(req), parseOrThrow(retireVehicleSchema, req.body), scope, actor(req)),
  { emit: true },
);

// ─── Dispatch queue ───────────────────────────────────────────────────────────

const orderNo = (req: Request) => parseOrThrow(orderParams, req.params).orderNumber;
const batchNo = (req: Request) => parseOrThrow(batchIdParams, req.params).batchId;
const routeNo = (req: Request) => parseOrThrow(routeParams, req.params).routeId;

export const listBoard = handler((_req, scope) => board.listBoard(scope));
export const listQueue = handler((req, scope) => queue.listQueue(parseOrThrow(queueQuerySchema, req.query), scope));
export const holdOrder = handler((req, scope) => queue.holdOrder(orderNo(req), parseOrThrow(holdOrderSchema, req.body), scope, actor(req)), { emit: true });
export const releaseHold = handler(
  (req, scope) => queue.releaseHold(orderNo(req), parseOrThrow(releaseHoldSchema, req.body ?? {}).note, scope, actor(req)),
  { emit: true },
);

// ─── Batches and load planning ────────────────────────────────────────────────

export const listBatches = handler((req, scope) => batches.listBatches(parseOrThrow(batchQuerySchema, req.query), scope));
export const batchOptions = handler((req, scope) => {
  const q = parseOrThrow(batchOptionsQuerySchema, req.query);
  return batches.batchOptions(q.storeId, scope, q.batchId);
});
export const createBatch = handler((req, scope) => batches.createBatch(parseOrThrow(createBatchSchema, req.body), scope, actor(req)), { status: 201, emit: true });
export const updateBatch = handler((req, scope) => batches.updateBatch(batchNo(req), parseOrThrow(updateBatchSchema, req.body), scope, actor(req)), { emit: true });
export const deleteBatch = handler((req, scope) => batches.deleteBatch(batchNo(req), scope, actor(req)), { emit: true });
export const listLoadPlans = handler((req, scope) => batches.listLoadPlans(parseOrThrow(loadQuerySchema, req.query), scope));
export const confirmLoad = handler((req, scope) => batches.confirmLoad(batchNo(req), scope, actor(req)), { emit: true });
export const dispatchBatch = handler((req, scope) => batches.dispatchBatch(batchNo(req), scope, actor(req)), { emit: true });

// ─── Routes ───────────────────────────────────────────────────────────────────

export const listRoutes = handler((req, scope) => routes.listRoutes(parseOrThrow(routeQuerySchema, req.query), scope));
export const createRoute = handler((req, scope) => routes.createRoute(parseOrThrow(createRouteSchema, req.body), scope, actor(req)), { status: 201, emit: true });
export const updateRoute = handler((req, scope) => routes.updateRoute(routeNo(req), parseOrThrow(updateRouteSchema, req.body), scope, actor(req)), { emit: true });
export const publishRoute = handler((req, scope) => routes.publishRoute(routeNo(req), scope, actor(req)), { emit: true });

// ─── Run sheet ────────────────────────────────────────────────────────────────

export const listStops = handler((req, scope) => stops.listStops(parseOrThrow(stopQuerySchema, req.query), scope));
export const deliverStop = handler((req, scope) => {
  const p = parseOrThrow(stopParams, req.params);
  return stops.markStopDelivered(p.batchId, p.stopId, parseOrThrow(deliverStopSchema, req.body ?? {}), scope, actor(req));
}, { emit: true });
export const failStop = handler((req, scope) => {
  const p = parseOrThrow(stopParams, req.params);
  return stops.markStopFailed(p.batchId, p.stopId, parseOrThrow(failStopSchema, req.body), scope, actor(req));
}, { emit: true });

// ─── Exceptions ───────────────────────────────────────────────────────────────

const excNo = (req: Request) => parseOrThrow(exceptionParams, req.params).exceptionId;
export const listExceptions = handler((req, scope) => exceptions.listExceptions(parseOrThrow(exceptionQuerySchema, req.query), scope));
export const resolveException = handler(
  (req, scope) => exceptions.resolveException(excNo(req), parseOrThrow(resolveExceptionSchema, req.body), scope, actor(req)),
  { emit: true },
);
export const rescheduleException = handler(
  (req, scope) => exceptions.rescheduleException(excNo(req), parseOrThrow(rescheduleSchema, req.body), scope, actor(req)),
  { emit: true },
);

// ─── Vehicle operators ────────────────────────────────────────────────────────

export const listOperators = handler((req, scope) => operators.listOperators(parseOrThrow(operatorQuerySchema, req.query), scope));
export const listTracking = handler((_req, scope) => tracking.listTracking(scope));
export const createOperator = handler(
  (req, scope) => operators.createOperator(parseOrThrow(createOperatorSchema, req.body), scope, actor(req)),
  { status: 201, emit: true },
);
export const updateOperator = handler(
  (req, scope) => operators.updateOperator(parseOrThrow(operatorParams, req.params).id, parseOrThrow(updateOperatorSchema, req.body), scope, actor(req)),
  { emit: true },
);
