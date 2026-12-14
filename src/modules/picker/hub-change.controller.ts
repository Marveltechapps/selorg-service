import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import {
  acknowledgeHubChange,
  adminSetHub,
  decideHubChange,
  getAppHubChange,
  listAssignableHubs,
  requestHubChange,
} from './hub-change.service';

function pickerId(req: Request): string {
  const id = req.pickerId;
  if (!id) throw Object.assign(new Error('Picker authentication required'), { statusCode: 401 });
  return id;
}

function hubIdOf(body: unknown): string {
  const hubId = String((body as { hubId?: unknown } | null)?.hubId || '').trim();
  if (!hubId) throw AppError.badRequest('Choose a hub.');
  return hubId;
}

export async function getMine(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await getAppHubChange(pickerId(req))));
  } catch (error) {
    next(error);
  }
}

export async function requestMine(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const reason = String(req.body?.reason || '');
    res.status(201).json(ResponseFormatter.success(
      await requestHubChange(pickerId(req), hubIdOf(req.body), reason),
      'Hub change requested',
    ));
  } catch (error) {
    next(error);
  }
}

export async function acknowledgeMine(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await acknowledgeHubChange(pickerId(req)), 'Hub change noted'));
  } catch (error) {
    next(error);
  }
}

export async function listHubs(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await listAssignableHubs()));
  } catch (error) {
    next(error);
  }
}

export async function setPickerHub(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(
      await adminSetHub(String(req.params.id), hubIdOf(req.body), 'picker', req),
      'Hub updated',
    ));
  } catch (error) {
    next(error);
  }
}

export async function setRiderHub(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(
      await adminSetHub(String(req.params.id), hubIdOf(req.body), 'rider', req),
      'Hub updated',
    ));
  } catch (error) {
    next(error);
  }
}

export async function decidePickerHubChange(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decision = String(req.body?.decision || '');
    res.json(ResponseFormatter.success(
      await decideHubChange(String(req.params.id), 'picker', decision, String(req.body?.note || ''), req),
      decision === 'approve' ? 'Hub change approved' : 'Hub change declined',
    ));
  } catch (error) {
    next(error);
  }
}

export async function decideRiderHubChange(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const decision = String(req.body?.decision || '');
    res.json(ResponseFormatter.success(
      await decideHubChange(String(req.params.id), 'rider', decision, String(req.body?.note || ''), req),
      decision === 'approve' ? 'Hub change approved' : 'Hub change declined',
    ));
  } catch (error) {
    next(error);
  }
}
