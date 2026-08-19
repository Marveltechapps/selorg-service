import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { AppError } from '../../utils/AppError';
import * as notificationsService from './notifications.service';
import type {
  ListNotificationsQuery,
  UpdatePreferencesInput,
  RegisterPushTokenInput,
  RegisterWebPushInput,
  RemoveTokenInput,
} from './notifications.validation';

function requireCustomerId(req: Request): string {
  if (!req.customer?._id) throw AppError.unauthorized();
  return req.customer._id;
}

// --- Preferences -----------------------------------------------------------

export async function getPreferencesHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await notificationsService.getPreferences(requireCustomerId(req))));
  } catch (err) {
    next(err);
  }
}

export async function updatePreferencesHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await notificationsService.updatePreferences(requireCustomerId(req), req.body as UpdatePreferencesInput);
    if (result.error) {
      res.status(400).json({ success: false, message: result.error });
      return;
    }
    res.status(200).json(ResponseFormatter.success(result.preferences));
  } catch (err) {
    next(err);
  }
}

// --- Inbox ---------------------------------------------------------------

export async function list(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = requireCustomerId(req);
    const q = req.query as ListNotificationsQuery;
    const page = q.page ? Number(q.page) : 1;
    const limit = Math.min(q.limit ? Number(q.limit) : 50, 100);
    const unreadOnly = q.unread === '1' || q.unread === 'true';
    const result = await notificationsService.listByUserId(userId, page, limit, { category: q.category, unreadOnly });
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
}

export async function unreadCount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const count = await notificationsService.getUnreadCount(requireCustomerId(req));
    res.status(200).json(ResponseFormatter.success({ unreadCount: count }));
  } catch (err) {
    next(err);
  }
}

export async function markOneRead(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await notificationsService.markRead(requireCustomerId(req), req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function markOneUnread(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await notificationsService.markUnread(requireCustomerId(req), req.params.id)));
  } catch (err) {
    next(err);
  }
}

export async function markAllReadHandler(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await notificationsService.markAllRead(requireCustomerId(req));
    res.status(200).json(ResponseFormatter.success(null));
  } catch (err) {
    next(err);
  }
}

export async function deleteOne(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await notificationsService.removeOne(requireCustomerId(req), req.params.id)));
  } catch (err) {
    next(err);
  }
}

export function vapidPublicKey(_req: Request, res: Response, next: NextFunction): void {
  try {
    res.status(200).json(ResponseFormatter.success(notificationsService.vapidPublicKey()));
  } catch (err) {
    next(err);
  }
}

// --- Push tokens -------------------------------------------------------------

export async function registerToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await notificationsService.registerToken(requireCustomerId(req), req.body as RegisterPushTokenInput);
    res.status(200).json({ success: true, message: 'Push token registered', data });
  } catch (err) {
    next(err);
  }
}

export async function registerWebPush(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await notificationsService.registerWebPush(requireCustomerId(req), req.body as RegisterWebPushInput, req.headers['user-agent']);
    res.status(200).json({ success: true, message: 'Web Push subscription registered' });
  } catch (err) {
    next(err);
  }
}

export async function removeToken(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { token } = req.body as RemoveTokenInput;
    await notificationsService.removeToken(requireCustomerId(req), token);
    res.status(200).json({ success: true, message: 'Push token removed' });
  } catch (err) {
    next(err);
  }
}

export async function removeAllTokens(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const deactivated = await notificationsService.removeAllTokens(requireCustomerId(req));
    res.status(200).json({ success: true, message: 'All push tokens removed', data: { deactivated } });
  } catch (err) {
    next(err);
  }
}
