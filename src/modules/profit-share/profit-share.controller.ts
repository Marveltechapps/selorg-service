import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../utils/AppError';
import { ResponseFormatter } from '../../utils/response';
import { recordAuditLog } from '../../services/audit.service';
import * as service from './profit-share.service';

type Handler = (req: Request, res: Response) => Promise<void>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};

function customerId(req: Request): string {
  if (!req.customer?._id) throw AppError.unauthorized();
  return String(req.customer._id);
}

function adminActor(req: Request): string {
  if (!req.user?.userId) throw AppError.unauthorized();
  return req.user.name || req.user.email || req.user.userId;
}

// ─── Customer ───────────────────────────────────────────────────────────────

export const getSummary = wrap(async (req, res) => {
  res.json(ResponseFormatter.success(await service.customerSummary(customerId(req))));
});

export const listMyShares = wrap(async (req, res) => {
  const page = Math.max(1, parseInt(String(req.query.page || ''), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || ''), 10) || 20));
  const { items, total } = await service.customerShares(customerId(req), page, limit);
  res.json(ResponseFormatter.paginated(items, total, page, limit));
});

export const getOrderShare = wrap(async (req, res) => {
  res.json(ResponseFormatter.success(await service.customerShareForOrder(customerId(req), String(req.params.orderId))));
});

export const estimate = wrap(async (req, res) => {
  customerId(req);
  const raw = (req.body as { items?: unknown })?.items;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) throw AppError.badRequest('items must be a non-empty array (max 200)');
  const items = raw.map((r) => {
    const it = r as Record<string, unknown>;
    return {
      productId: String(it.productId || ''),
      quantity: Number(it.quantity) || 0,
      price: Number(it.price) || 0,
      gstRate: it.gstRate === undefined ? undefined : Number(it.gstRate) || 0,
    };
  });
  const r = await service.estimateForItems(items);
  // Customers see the estimate, not per-product cost or margin.
  res.json(ResponseFormatter.success({ enabled: r.enabled, percent: r.percent, estimatedShare: r.share }));
});

export const getPayoutAccount = wrap(async (req, res) => {
  res.json(ResponseFormatter.success(await service.getPayoutAccount(customerId(req))));
});

export const savePayoutAccount = wrap(async (req, res) => {
  const account = await service.savePayoutAccount(customerId(req), (req.body || {}) as Record<string, unknown>);
  res.json(ResponseFormatter.success(account, 'Payout account saved'));
});

// ─── Admin ──────────────────────────────────────────────────────────────────

export const adminGetSettings = wrap(async (_req, res) => {
  res.json(ResponseFormatter.success(service.toSettingsView(await service.getSettings())));
});

export const adminUpdateSettings = wrap(async (req, res) => {
  const actor = adminActor(req);
  const body = (req.body || {}) as { percent?: unknown; enabled?: unknown };
  const updated = await service.updateSettings(body, actor);
  void recordAuditLog({
    module: 'profit-share',
    action: 'settings.update',
    entityType: 'profit_share_settings',
    entityId: 'default',
    userId: req.user?.userId,
    details: { percent: updated.percent, enabled: updated.enabled },
  });
  res.json(ResponseFormatter.success(service.toSettingsView(updated), 'Profit share settings saved'));
});

export const adminSummary = wrap(async (_req, res) => {
  res.json(ResponseFormatter.success(await service.adminSummary()));
});

export const adminListShares = wrap(async (req, res) => {
  const r = await service.adminListShares({
    status: req.query.status ? String(req.query.status) : undefined,
    search: req.query.search ? String(req.query.search) : undefined,
    page: Number(req.query.page) || 1,
    limit: Number(req.query.limit) || 25,
  });
  res.json(ResponseFormatter.paginated(r.items, r.total, r.page, r.limit));
});

export const adminMarkPaid = wrap(async (req, res) => {
  const actor = adminActor(req);
  const body = (req.body || {}) as { ids?: unknown; paymentReference?: unknown };
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : req.params.id ? [String(req.params.id)] : [];
  const r = await service.markSharesPaid(ids, String(body.paymentReference || ''), actor);
  void recordAuditLog({
    module: 'profit-share',
    action: 'payout.mark_paid',
    entityType: 'profit_share',
    entityId: ids.join(','),
    userId: req.user?.userId,
    details: { paid: r.paid, results: r.results, paymentReference: String(body.paymentReference || '') },
  });
  res.json(ResponseFormatter.success(r, `${r.paid} profit share(s) marked paid`));
});

export const adminSyncNow = wrap(async (req, res) => {
  const orderId = (req.body as { orderId?: unknown })?.orderId;
  if (orderId) {
    res.json(ResponseFormatter.success({ outcome: await service.syncOrderProfitShare(String(orderId)) }));
    return;
  }
  res.json(ResponseFormatter.success(await service.syncRecentProfitShares()));
});
