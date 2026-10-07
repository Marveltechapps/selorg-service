import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { parseOrThrow } from '../admin/worker-approval.service';
import * as floor from './hhd.admin-floor.service';

function actorOf(req: Request): floor.FloorActor {
  return {
    userId: req.user?.userId,
    name: req.user?.name,
    scope: req.user?.scope,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

export async function listPickers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await floor.listEligiblePickers(req.params.orderId!, actorOf(req))));
  } catch (err) {
    next(err);
  }
}

export async function startPicking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(floor.startPickingSchema, req.body ?? {});
    const result = await floor.startPicking(req.params.orderId!, input, actorOf(req));
    res.json(ResponseFormatter.success(result, `Picking started by ${result.pickerName}`));
  } catch (err) {
    next(err);
  }
}

export async function completePicking(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(floor.completePickingSchema, req.body ?? {});
    res.json(ResponseFormatter.success(await floor.completePicking(req.params.orderId!, input, actorOf(req)), 'Picking completed'));
  } catch (err) {
    next(err);
  }
}

export async function handOver(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const input = parseOrThrow(floor.handoverSchema, req.body ?? {});
    res.json(ResponseFormatter.success(await floor.handOverToRider(req.params.orderId!, input, actorOf(req)), 'Handed over to rider'));
  } catch (err) {
    next(err);
  }
}
