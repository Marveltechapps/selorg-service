import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import * as inbox from './admin-inbox.service';
import type { ListQuery } from './admin-inbox.policy';
import { CATEGORIES, SEVERITIES } from './admin-inbox.types';

function userId(req: Request): string {
  const id = req.user?.userId;
  if (!id) throw AppError.unauthorized('Sign in required');
  return id;
}

function listQuery(req: Request): ListQuery {
  const q = req.query as Record<string, unknown>;
  const str = (key: string) => (typeof q[key] === 'string' ? q[key] as string : undefined);
  return {
    status: str('status'),
    category: str('category'),
    severity: str('severity'),
    module: str('module'),
    eventType: str('eventType'),
    role: str('role'),
    q: str('q'),
    from: str('from'),
    to: str('to'),
    bucket: str('bucket'),
  };
}

export async function list(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const data = await inbox.listInbox(userId(req), listQuery(req), page, limit);
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export async function unread(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const count = await inbox.unreadCount(userId(req));
    res.json(ResponseFormatter.success({ count }));
  } catch (err) {
    next(err);
  }
}

export async function getOne(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await inbox.getInboxItem(userId(req), req.params.id);
    if (!item) throw AppError.notFound('Notification');
    res.json(ResponseFormatter.success(item));
  } catch (err) {
    next(err);
  }
}

export async function markRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await inbox.setRead(userId(req), req.params.id, true);
    if (!item) throw AppError.notFound('Notification');
    res.json(ResponseFormatter.success(item));
  } catch (err) {
    next(err);
  }
}

export async function markUnread(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const item = await inbox.setRead(userId(req), req.params.id, false);
    if (!item) throw AppError.notFound('Notification');
    res.json(ResponseFormatter.success(item));
  } catch (err) {
    next(err);
  }
}

export async function readAll(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const updated = await inbox.markAllRead(userId(req));
    res.json(ResponseFormatter.success({ updated }));
  } catch (err) {
    next(err);
  }
}

export async function remove(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ok = await inbox.archiveInboxItem(userId(req), req.params.id);
    if (!ok) throw AppError.notFound('Notification');
    res.json(ResponseFormatter.success({ archived: true }));
  } catch (err) {
    next(err);
  }
}

export async function getPrefs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json(ResponseFormatter.success(await inbox.getPreferences(userId(req))));
  } catch (err) {
    next(err);
  }
}

export async function putPrefs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const categories: Record<string, boolean> = {};
    if (body.categories && typeof body.categories === 'object') {
      for (const category of CATEGORIES) {
        const value = (body.categories as Record<string, unknown>)[category];
        if (typeof value === 'boolean') categories[category] = value;
      }
    }
    const bool = (key: string) => (typeof body[key] === 'boolean' ? (body[key] as boolean) : undefined);
    const data = await inbox.updatePreferences(userId(req), {
      toast: bool('toast'),
      sound: bool('sound'),
      email: bool('email'),
      sms: bool('sms'),
      push: bool('push'),
      whatsapp: bool('whatsapp'),
      categories,
    });
    res.json(ResponseFormatter.success(data));
  } catch (err) {
    next(err);
  }
}

export function catalog(_req: Request, res: Response): void {
  res.json(ResponseFormatter.success({ categories: CATEGORIES, severities: SEVERITIES }));
}
