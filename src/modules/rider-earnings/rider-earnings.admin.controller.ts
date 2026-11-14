import { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import {
  confirmWeeklyPayout,
  earningsOverview,
  exportWeeklyPayouts,
  failWeeklyPayout,
  generateWeeklyRiderPayouts,
  listDeliveryTips,
  listFailedEarnings,
  listWeeklyPayouts,
  processWeeklyPayout,
  rejectWeeklyPayout,
  riderLedger,
} from './weekly-payout.service';

function actorId(req: Request): string {
  return req.user?.userId || req.user?.email || 'admin';
}

export async function overview(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await earningsOverview()));
  } catch (err) { next(err); }
}

export async function tips(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    res.json(ResponseFormatter.success(await listDeliveryTips({ page, limit })));
  } catch (err) { next(err); }
}

export async function payouts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, weekKey, riderId } = req.query as Record<string, string>;
    res.json(ResponseFormatter.success(await listWeeklyPayouts({
      status,
      weekKey,
      riderId,
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 20,
    })));
  } catch (err) { next(err); }
}

export async function generate(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await generateWeeklyRiderPayouts();
    res.status(201).json(ResponseFormatter.success(result, 'Weekly payout records generated'));
  } catch (err) { next(err); }
}

export async function exportCsv(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const weekKey = typeof req.query.weekKey === 'string' ? req.query.weekKey : undefined;
    res.json(ResponseFormatter.success(await exportWeeklyPayouts(weekKey)));
  } catch (err) { next(err); }
}

export async function processOne(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await processWeeklyPayout(req.params.id)));
  } catch (err) { next(err); }
}

export async function confirm(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const reference = String(req.body?.paymentReference || req.body?.utr || '');
    res.json(ResponseFormatter.success(await confirmWeeklyPayout(req.params.id, reference, actorId(req), 'admin_utr')));
  } catch (err) { next(err); }
}

export async function reject(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await rejectWeeklyPayout(req.params.id, String(req.body?.reason || ''))));
  } catch (err) { next(err); }
}

export async function fail(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await failWeeklyPayout(req.params.id, String(req.body?.reason || ''))));
  } catch (err) { next(err); }
}

export async function failed(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await listFailedEarnings()));
  } catch (err) { next(err); }
}

export async function ledger(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await riderLedger(req.params.riderId)));
  } catch (err) { next(err); }
}
