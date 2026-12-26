import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import {
  SupportTicket,
  SupportTicketNote,
  type SupportTicketDocument,
  type TicketStatus,
} from '../support/support-ticket.model';
import { getNextTicketNumber } from '../support/support.repository';
import { Order } from '../orders/order.model';
import { RefundRequest } from '../orders/refund-request.model';
import { CustomerUser } from '../auth/auth.model';
import { FaqItem } from '../faq/faq.model';
import { PickerNotification, PickerUser } from '../picker/picker.models';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import { resolvePermissionsForRole } from './rbac.service';
import { hasGrant } from '../../config/rbac';
import { Notification } from '../notifications/notifications.model';
import { CATEGORIES } from '../notifications/notifications.constants';
import { orderRealtime } from '../../realtime/orderRealtime';
import { sendTransactionalEmail } from '../../services/email.service';
import { logger } from '../../utils/logger';
import { AppError } from '../../utils/AppError';
import { brandNoEmailAddress } from '../../config/brand';
import { publishCustomerSupportChat } from '../../services/realtime.service';

const TICKET_STATUSES: TicketStatus[] = ['open', 'in_progress', 'waiting_for_customer', 'resolved', 'closed'];
const TICKET_PRIORITIES = ['low', 'medium', 'high', 'urgent'];
const ESCALATION_TARGETS = ['darkstore', 'rider_ops', 'finance', 'admin'] as const;
const ADMIN_NOTE_TYPES = new Set(['agent_reply', 'internal_note']);
const REFUND_REASON_CODES = new Set([
  'item_damaged', 'expired', 'late_delivery', 'wrong_item', 'customer_cancelled',
  'item_not_available', 'quality_issue', 'partial_delivery', 'other',
]);
const noEmail = () => brandNoEmailAddress();

function actor(req: Request) {
  return { id: req.user?.userId || 'system', name: req.user?.name || req.user?.email || 'Admin' };
}

/** Tickets are addressable by Mongo `_id` or by their human `ticketNumber` (e.g. TKT-00012). */
function ticketFilter(idOrNumber: string): Record<string, unknown> {
  return mongoose.Types.ObjectId.isValid(idOrNumber) && /^[a-f0-9]{24}$/i.test(idOrNumber)
    ? { _id: new mongoose.Types.ObjectId(idOrNumber) }
    : { ticketNumber: idOrNumber };
}

type QueueAction = 'view' | 'create' | 'edit' | 'assign' | 'refund';

/** The route admits any support queue; this pins the caller to the queue the ticket belongs to. */
function assertQueueAccess(req: Request, moduleId: AgentModule, action: QueueAction): void {
  if (!hasGrant(req.user?.permissions, moduleId, action)) {
    throw new AppError(`You don't have ${action} access to the ${moduleId} queue`, 403, 'FORBIDDEN');
  }
}

async function findTicketOr404(req: Request, action: QueueAction) {
  const ticket = await SupportTicket.findOne(ticketFilter(req.params.id)).lean();
  if (!ticket) throw AppError.notFound('Ticket');
  assertQueueAccess(req, agentModuleFor(ticket), action);
  return ticket;
}

async function updateTicketOr404(idOrNumber: string, update: Record<string, unknown>) {
  const ticket = await SupportTicket.findOneAndUpdate(ticketFilter(idOrNumber), update, { new: true, runValidators: true }).lean();
  if (!ticket) throw AppError.notFound('Ticket');
  return ticket;
}

async function logNote(req: Request, ticketId: unknown, type: 'status_change' | 'assignment' | 'internal_note', content: string) {
  await SupportTicketNote.create({
    ticketId,
    authorId: actor(req).id,
    authorName: actor(req).name,
    type,
    content,
    isInternal: true,
  });
}

const AGENT_MODULES = ['support', 'rider-support', 'picker-support'] as const;
type AgentModule = (typeof AGENT_MODULES)[number];

function agentModuleFor(ticket: { channel?: string; workforceRole?: string }): AgentModule {
  if (ticket.channel !== WORKER_CHANNEL) return 'support';
  return ticket.workforceRole === 'rider' ? 'rider-support' : 'picker-support';
}

/** Active dashboard users whose role can work tickets in `moduleId` (`<module>.edit`). */
async function supportAgents(moduleId: AgentModule = 'support'): Promise<Array<{ id: string; name: string; email: string }>> {
  const users = await DashboardLoginUser.find().select('name email role customRoleId').lean();
  const inactive = new Set(
    (await AdminDirectoryUser.find({ status: { $ne: 'active' } }).select('email').lean()).map((u) => String(u.email).toLowerCase()),
  );
  return users
    .filter((u) => !inactive.has(String(u.email).toLowerCase()))
    .filter((u) => hasGrant(resolvePermissionsForRole(u.role, [], u.customRoleId ? String(u.customRoleId) : null), moduleId, 'edit'))
    .map((u) => ({ id: String(u._id), name: String(u.name || u.email), email: String(u.email) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function fireAndForget(label: string, task: () => Promise<unknown>): void {
  task().catch((err) => logger.warn(`[support] ${label} failed`, { error: (err as Error)?.message }));
}

async function notifyCustomerOfReply(
  ticket: Pick<SupportTicketDocument, '_id' | 'ticketNumber' | 'subject' | 'customerId' | 'customerEmail' | 'customerName' | 'channel'>,
  noteId: unknown,
  content: string,
): Promise<void> {
  const title = `Update on your support ticket ${ticket.ticketNumber}`;
  const body = content.length > 160 ? `${content.slice(0, 157)}…` : content;
  if (ticket.channel === WORKER_CHANNEL) {
    if (ticket.customerId && mongoose.isValidObjectId(ticket.customerId)) {
      await PickerNotification.create({
        userId: ticket.customerId,
        type: 'support_reply',
        title,
        body,
        data: { ticketId: String(ticket._id), ticketNumber: ticket.ticketNumber },
      });
    }
    return;
  }
  if (ticket.customerId && mongoose.isValidObjectId(ticket.customerId) && (await CustomerUser.exists({ _id: ticket.customerId }))) {
    const created = await Notification.create({
      userId: new mongoose.Types.ObjectId(ticket.customerId),
      title,
      body,
      read: false,
      category: CATEGORIES.SYSTEM,
      data: { ticketId: String(ticket._id), ticketNumber: ticket.ticketNumber, type: 'support_reply' },
      dedupeKey: `ticket:${String(ticket._id)}:note:${String(noteId)}`,
      deliveryStatus: 'pending',
    });
    orderRealtime.publishInboxNotification(ticket.customerId, created);
  }
  if (ticket.customerEmail && ticket.customerEmail !== noEmail()) {
    await sendTransactionalEmail({
      to: ticket.customerEmail,
      subject: `${title}: ${ticket.subject}`,
      text: `Hi ${ticket.customerName || 'there'},\n\nOur support team replied to your ticket ${ticket.ticketNumber}:\n\n${content}`,
    });
  }
}

export async function listAgents(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const requested = String(req.query.module || 'support');
    const moduleId = (AGENT_MODULES as readonly string[]).includes(requested) ? (requested as AgentModule) : 'support';
    assertQueueAccess(req, moduleId, 'view');
    res.json({ success: true, data: await supportAgents(moduleId) });
  } catch (err) {
    next(err);
  }
}

function orderSummary(order: {
  _id: unknown;
  orderNumber?: string;
  status?: string;
  paymentStatus?: string;
  paymentMethod?: { methodType?: string } | null;
  totalBill?: number;
  refundAmount?: number;
  createdAt?: Date;
} | null | undefined) {
  if (!order) return null;
  return {
    _id: order._id,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod?.methodType,
    totalBill: order.totalBill,
    refundAmount: order.refundAmount,
    createdAt: order.createdAt,
  };
}

async function findTicketOrder(ticket: Pick<SupportTicketDocument, 'orderId' | 'orderNumber'>) {
  const storedId = ticket.orderId ? String(ticket.orderId) : '';
  const storedNumber = String(ticket.orderNumber || '');
  if (storedId && mongoose.isValidObjectId(storedId)) {
    const byId = await Order.findById(storedId).lean();
    if (byId) return byId;
  }
  if (mongoose.isValidObjectId(storedNumber)) {
    const byId = await Order.findById(storedNumber).lean();
    if (byId) return byId;
  }
  if (storedNumber) return Order.findOne({ orderNumber: storedNumber }).lean();
  return null;
}

/** Replaces a stored order id with the live order number, status, and payment from the order record. */
async function attachOrders<T extends { orderId?: unknown; orderNumber?: string }>(tickets: T[]) {
  const ids: mongoose.Types.ObjectId[] = [];
  const numbers: string[] = [];
  for (const ticket of tickets) {
    const id = ticket.orderId ? String(ticket.orderId) : '';
    const num = String(ticket.orderNumber || '');
    if (id && mongoose.isValidObjectId(id)) ids.push(new mongoose.Types.ObjectId(id));
    if (mongoose.isValidObjectId(num)) ids.push(new mongoose.Types.ObjectId(num));
    else if (num) numbers.push(num);
  }
  const uniqueIds = [...new Map(ids.map((id) => [String(id), id])).values()];
  const or: Record<string, unknown>[] = [];
  if (uniqueIds.length) or.push({ _id: { $in: uniqueIds } });
  if (numbers.length) or.push({ orderNumber: { $in: [...new Set(numbers)] } });
  const orders = or.length
    ? await Order.find({ $or: or }).select('orderNumber status paymentStatus paymentMethod totalBill refundAmount createdAt').lean()
    : [];
  const byId = new Map(orders.map((order) => [String(order._id), order]));
  const byNumber = new Map(orders.map((order) => [String(order.orderNumber || ''), order]));
  return tickets.map((ticket) => {
    const num = String(ticket.orderNumber || '');
    const order =
      (ticket.orderId ? byId.get(String(ticket.orderId)) : undefined) ||
      (mongoose.isValidObjectId(num) ? byId.get(num) : undefined) ||
      (num ? byNumber.get(num) : undefined) ||
      null;
    const summary = orderSummary(order);
    return {
      ...ticket,
      orderNumber: summary?.orderNumber || (mongoose.isValidObjectId(num) ? '' : ticket.orderNumber) || '',
      order: summary,
    };
  });
}

const WORKER_CHANNEL = 'rider_app';

/** Tags untagged `rider_app` tickets with the raising worker's role so they can be split by queue. */
async function backfillTicketWorkforceRoles(): Promise<void> {
  const untagged = await SupportTicket.find({ channel: WORKER_CHANNEL, workforceRole: { $exists: false } })
    .select('_id customerId')
    .limit(500)
    .lean();
  if (untagged.length === 0) return;

  const ids = [...new Set(untagged.map((t) => t.customerId).filter((id): id is string => !!id && mongoose.isValidObjectId(id)))];
  const users = await PickerUser.find({ _id: { $in: ids } }).select('_id workforceRole').lean();
  const riderIds = new Set(users.filter((u) => u.workforceRole === 'rider').map((u) => String(u._id)));
  const known = new Set(users.map((u) => String(u._id)));

  const ops = untagged
    .filter((t) => t.customerId && known.has(t.customerId))
    .map((t) => ({
      updateOne: {
        filter: { _id: t._id },
        update: { $set: { workforceRole: riderIds.has(t.customerId as string) ? 'rider' : 'picker' } },
      },
    }));
  if (ops.length) await SupportTicket.bulkWrite(ops);
}

/** `audience` splits the shared collection: customer tickets vs the rider and picker app queues. */
async function audienceFilter(audience: string): Promise<Record<string, unknown>> {
  if (audience === 'customer') return { channel: { $ne: WORKER_CHANNEL } };
  if (audience === 'rider' || audience === 'picker') {
    await backfillTicketWorkforceRoles();
    return { channel: WORKER_CHANNEL, workforceRole: audience };
  }
  return {};
}

// ─── Tickets ──────────────────────────────────────────────────────────────────

export async function listTickets(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(200, parseInt(req.query.limit as string) || 20);
    const skip = (page - 1) * limit;

    const audience = String(req.query.audience || '');
    assertQueueAccess(req, audience === 'rider' ? 'rider-support' : audience === 'picker' ? 'picker-support' : 'support', 'view');
    const scope = await audienceFilter(audience);
    const filter: Record<string, unknown> = { ...scope };
    const status = String(req.query.status || '');
    const escalatedFilter = {
      escalatedTo: { $in: [...ESCALATION_TARGETS] },
      status: { $nin: ['resolved', 'closed'] },
    };
    if (status === 'escalated') {
      Object.assign(filter, escalatedFilter);
    } else if (status === 'active') {
      filter.status = { $nin: ['resolved', 'closed'] };
    } else if (status === 'done') {
      filter.status = { $in: ['resolved', 'closed'] };
    } else if (status) {
      filter.status = status;
    }
    if (req.query.category) filter.category = req.query.category;
    if (req.query.priority) filter.priority = req.query.priority;
    if (req.query.assignedTo) filter.assignedTo = req.query.assignedTo;
    if (req.query.channel && !scope.channel) filter.channel = req.query.channel;
    if (req.query.q) {
      const re = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ subject: re }, { ticketNumber: re }, { customerName: re }, { customerEmail: re }, { customerPhone: re }, { orderNumber: re }];
    }

    const [data, total, statusCounts, escalated] = await Promise.all([
      SupportTicket.find(filter).sort(status === 'escalated' ? { updatedAt: -1 } : { createdAt: -1 }).skip(skip).limit(limit).lean(),
      SupportTicket.countDocuments(filter),
      SupportTicket.aggregate<{ _id: string; n: number }>([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      SupportTicket.countDocuments({ ...scope, ...escalatedFilter }),
    ]);

    const counts: Record<string, number> = { total: 0, escalated };
    for (const s of TICKET_STATUSES) counts[s] = 0;
    for (const row of statusCounts) {
      counts[row._id] = row.n;
      counts.total += row.n;
    }

    const tickets = await attachOrders(data);
    const meta = { total, page, limit, totalPages: Math.ceil(total / limit) };
    if (req.query.shape === 'wrapped') {
      res.json({ success: true, data: { tickets, counts, meta } });
      return;
    }
    res.json({ success: true, data: tickets, list: tickets, counts, meta });
  } catch (err) {
    next(err);
  }
}

export async function getTicketById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req, 'view');
    const [notes, order, refund] = await Promise.all([
      SupportTicketNote.find({ ticketId: ticket._id }).sort({ createdAt: 1 }).lean(),
      findTicketOrder(ticket),
      ticket.linkedRefundId ? RefundRequest.findById(ticket.linkedRefundId).lean() : RefundRequest.findOne({ ticketId: ticket._id }).sort({ createdAt: -1 }).lean(),
    ]);
    res.json({
      success: true,
      data: {
        ...ticket,
        notes,
        orderNumber: order?.orderNumber || (mongoose.isValidObjectId(String(ticket.orderNumber || '')) ? '' : ticket.orderNumber) || '',
        order: orderSummary(order),
        refund: refund
          ? { _id: refund._id, amount: refund.amount, status: refund.status, refundMethod: refund.refundMethod, createdAt: refund.createdAt }
          : null,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function createTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    assertQueueAccess(req, 'support', 'create');
    const body = req.body as Record<string, string | string[] | undefined>;
    const subject = String(body.subject || '').trim();
    if (!subject) throw AppError.badRequest('subject is required');

    let customerName = String(body.customerName || '').trim();
    let customerEmail = String(body.customerEmail || '').trim();
    let customerPhone = String(body.customerPhone || '').trim();
    let customerId = body.customerId ? String(body.customerId) : undefined;
    let orderId: mongoose.Types.ObjectId | undefined;
    const orderNumber = String(body.orderNumber || '').trim() || undefined;

    if (orderNumber) {
      const order = await Order.findOne({ orderNumber }).lean();
      if (!order) throw AppError.badRequest(`Order ${orderNumber} not found`);
      orderId = order._id as mongoose.Types.ObjectId;
      customerId = customerId || String(order.userId);
      customerName = customerName || order.customerName;
      customerPhone = customerPhone || order.customerPhone;
      if (!customerEmail) {
        const user = await CustomerUser.findById(order.userId).select('email name phoneNumber').lean();
        customerEmail = user?.email || '';
        customerName = customerName || user?.name || '';
        customerPhone = customerPhone || user?.phoneNumber || '';
      }
    }

    if (!customerName && !customerPhone && !customerEmail) {
      throw AppError.badRequest('Provide an order number, or the customer name, phone or email');
    }

    const ticket = await SupportTicket.create({
      ticketNumber: await getNextTicketNumber(),
      subject,
      description: String(body.description || ''),
      category: body.category || 'order',
      priority: body.priority || 'medium',
      channel: body.channel || 'phone',
      customerName: customerName || customerPhone || customerEmail,
      customerEmail: customerEmail || noEmail(),
      customerPhone,
      customerId,
      orderId,
      orderNumber,
      tags: body.tags ? (Array.isArray(body.tags) ? body.tags : [body.tags]) : [],
    });

    if (ticket.description) {
      await SupportTicketNote.create({
        ticketId: ticket._id,
        authorId: actor(req).id,
        authorName: actor(req).name,
        type: 'internal_note',
        content: ticket.description,
        isInternal: true,
      });
    }

    const { safeNotify } = await import('../admin-inbox/admin-inbox.service');
    const priority = String(ticket.priority || 'medium');
    safeNotify({
      eventType: priority === 'urgent' || priority === 'high' ? 'HIGH_PRIORITY_COMPLAINT' : 'TICKET_CREATED',
      sourceService: 'admin-support',
      entityId: String(ticket._id),
      orderId: orderId ? String(orderId) : undefined,
      orderNumber,
      customerName: ticket.customerName,
      status: String(ticket.status || 'open'),
      title: priority === 'urgent' || priority === 'high' ? 'High priority complaint' : 'Support ticket created',
      message: `${ticket.ticketNumber}: ${ticket.subject}`,
      actionUrl: '/support',
    });

    res.status(201).json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function updateTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const allowed = ['status', 'priority', 'category', 'tags', 'resolutionNote', 'slaBreached', 'slaDeadline'];
    const update: Record<string, unknown> = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }
    if (update.status !== undefined && !TICKET_STATUSES.includes(update.status as TicketStatus)) {
      throw AppError.badRequest(`status must be one of: ${TICKET_STATUSES.join(', ')}`);
    }
    if (update.priority !== undefined && !TICKET_PRIORITIES.includes(String(update.priority))) {
      throw AppError.badRequest(`priority must be one of: ${TICKET_PRIORITIES.join(', ')}`);
    }
    if (update.status === 'resolved' || update.status === 'closed') update.resolvedAt = new Date();
    if (update.status === 'open' || update.status === 'in_progress') update.resolvedAt = null;
    if (update.status === 'open') update.escalatedTo = '';

    const before = await findTicketOr404(req, 'edit');
    const ticket = await updateTicketOr404(req.params.id, { $set: update });
    if (update.status && update.status !== before.status) {
      await logNote(req, ticket._id, 'status_change', `Status changed from ${before.status} to ${update.status}`);
    }
    if (update.priority && update.priority !== before.priority) {
      await logNote(req, ticket._id, 'status_change', `Priority changed from ${before.priority} to ${update.priority}`);
    }

    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function assignTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { agent } = req.body as { agent?: string };
    const me = actor(req);
    let agentId = me.id;
    let name = me.name;
    let agentEmail = '';
    const current = await findTicketOr404(req, 'assign');
    if (agent) {
      const chosen = (await supportAgents(agentModuleFor(current))).find((a) => a.id === agent);
      if (!chosen) throw AppError.badRequest('That user is not an active agent for this support queue');
      agentId = chosen.id;
      name = chosen.name;
      agentEmail = chosen.email;
    }

    const set: Record<string, unknown> = { assignedToName: name, assignedAt: new Date() };
    if (/^[a-f\d]{24}$/i.test(agentId)) set.assignedTo = agentId;
    if (current.status === 'open') set.status = 'in_progress';

    const ticket = await updateTicketOr404(req.params.id, { $set: set });
    const from = current.assignedToName ? ` (was ${current.assignedToName})` : '';
    await logNote(req, ticket._id, 'assignment', `Assigned to ${name}${from}`);
    if (agentEmail && agentId !== me.id) {
      fireAndForget('assignee email', () =>
        sendTransactionalEmail({
          to: agentEmail,
          subject: `Ticket ${ticket.ticketNumber} assigned to you`,
          text: `Hi ${name},\n\n${me.name} assigned support ticket ${ticket.ticketNumber} to you.\n\nSubject: ${ticket.subject}\nCustomer: ${ticket.customerName}\nPriority: ${ticket.priority}`,
        }),
      );
    }

    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function addTicketNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req, 'edit');

    const { text, content: bodyContent, isInternal, type } = req.body as Record<string, string | boolean>;
    const noteContent = String(text ?? bodyContent ?? '').trim();
    if (!noteContent) throw AppError.badRequest('text is required');

    const internal = isInternal === true || isInternal === 'true' || type === 'internal_note';
    const noteType = ADMIN_NOTE_TYPES.has(String(type)) ? String(type) : internal ? 'internal_note' : 'agent_reply';

    const note = await SupportTicketNote.create({
      ticketId: ticket._id,
      authorId: actor(req).id,
      authorName: actor(req).name,
      type: noteType,
      content: noteContent,
      isInternal: internal,
    });

    if (!internal) {
      const set: Record<string, unknown> = {};
      if (ticket.status === 'open' || ticket.status === 'waiting_for_customer') set.status = 'in_progress';
      if (ticket.responseTime == null) set.responseTime = Math.round((Date.now() - new Date(ticket.createdAt).getTime()) / 60000);
      if (Object.keys(set).length) await SupportTicket.updateOne({ _id: ticket._id }, { $set: set });
      fireAndForget('customer reply notification', () => notifyCustomerOfReply(ticket, note._id, noteContent));
    }

    publishCustomerSupportChat({
      ticketId: String(ticket._id),
      channel: ticket.channel,
      from: 'agent',
    });

    res.status(201).json({ success: true, data: { ...note.toObject(), ticketId: ticket._id } });
  } catch (err) {
    next(err);
  }
}

export async function closeTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { resolutionNote } = req.body as { resolutionNote?: string };
    await findTicketOr404(req, 'edit');
    const ticket = await updateTicketOr404(req.params.id, {
      $set: { status: 'closed', resolvedAt: new Date(), resolutionNote: resolutionNote || '' },
    });
    await logNote(req, ticket._id, 'status_change', resolutionNote ? `Closed: ${resolutionNote}` : 'Ticket closed');
    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function escalateTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { escalateTo, reason } = req.body as { escalateTo?: string; reason?: string };
    const target = (ESCALATION_TARGETS as readonly string[]).includes(String(escalateTo)) ? String(escalateTo) : 'admin';
    const current = await findTicketOr404(req, 'edit');

    const set: Record<string, unknown> = { escalatedTo: target, escalationType: reason || '', priority: 'urgent' };
    if (current.status === 'resolved' || current.status === 'closed' || current.status === 'open') {
      set.status = 'in_progress';
      set.resolvedAt = null;
    }
    const ticket = await updateTicketOr404(req.params.id, { $set: set });
    const bumped = current.priority !== 'urgent' ? ` (priority ${current.priority} → urgent)` : '';
    await logNote(req, ticket._id, 'status_change', `Escalated to ${target}${reason ? ': ' + reason : ''}${bumped}`);

    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

/**
 * Raises a pending refund request for the ticket's order. It lands in the Returns & Refunds
 * queue, where finance approves and initiates the actual payout.
 */
export async function refundTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req, 'refund');
    const order = await findTicketOrder(ticket);
    if (!order) throw AppError.badRequest('This ticket is not linked to an order, so a refund cannot be raised');
    if (order.paymentStatus !== 'paid') throw AppError.badRequest(`Order ${order.orderNumber} is not paid (payment status: ${order.paymentStatus})`);

    const existing = await RefundRequest.findOne({ orderId: String(order._id), status: { $in: ['pending', 'approved', 'processed', 'escalated'] } }).lean();
    if (existing) throw AppError.conflict(`A refund (${existing.status}) already exists for order ${order.orderNumber}`);

    const maxRefundable = Math.max(0, (order.totalBill || 0) - (order.refundAmount || 0));
    const amount = req.body.amount != null ? Number(req.body.amount) : maxRefundable;
    if (!Number.isFinite(amount) || amount <= 0) throw AppError.badRequest('amount must be greater than 0');
    if (amount > maxRefundable) throw AppError.badRequest(`amount cannot exceed ₹${maxRefundable}`);

    const reasonCode = REFUND_REASON_CODES.has(String(req.body.reasonCode)) ? String(req.body.reasonCode) : 'other';
    const refundMethod = ['original_payment', 'wallet'].includes(String(req.body.refundMethod)) ? String(req.body.refundMethod) : 'original_payment';
    const reasonText = String(req.body.reason || ticket.subject || 'Raised from support ticket');
    const me = actor(req);

    const refund = await RefundRequest.create({
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      customerId: String(order.userId),
      customerName: ticket.customerName || order.customerName || 'Customer',
      customerEmail: ticket.customerEmail || noEmail(),
      customerPhone: ticket.customerPhone || order.customerPhone || '',
      reasonCode,
      reasonText,
      amount,
      currency: 'INR',
      status: 'pending',
      channel: 'customer_support',
      refundMethod,
      ticketId: ticket._id,
      timeline: [{ status: 'pending', actor: me.name, note: `Raised from ticket ${ticket.ticketNumber}` }],
    });

    await SupportTicket.updateOne({ _id: ticket._id }, { $set: { linkedRefundId: refund._id } });
    await logNote(req, ticket._id, 'internal_note', `Refund of ₹${amount} raised for order ${order.orderNumber} — pending approval in Returns & Refunds`);

    res.status(201).json({ success: true, data: refund, message: 'Refund request created' });
  } catch (err) {
    next(err);
  }
}

export async function redeliveryTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req, 'edit');
    await logNote(req, ticket._id, 'internal_note', 'Redelivery scheduled');
    res.json({ success: true, data: ticket, message: 'Redelivery scheduled' });
  } catch (err) {
    next(err);
  }
}

// ─── Agents / Categories / Canned Responses / SLA ────────────────────────────

export async function listCategories(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const categories = ['order', 'payment', 'delivery', 'account', 'technical', 'feedback'];
    res.json({ success: true, data: categories });
  } catch (err) {
    next(err);
  }
}

export async function listCannedResponses(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({
      success: true,
      data: [
        { id: '1', title: 'Order delayed', body: 'We apologize for the delay. Your order is on its way and will arrive shortly.' },
        { id: '2', title: 'Refund processed', body: 'Your refund has been processed and will reflect in your account within 5–7 business days.' },
        { id: '3', title: 'Item missing', body: 'We are sorry to hear an item was missing. We will arrange a redelivery or refund immediately.' },
        { id: '4', title: 'Account issue', body: 'Our team is looking into your account issue. We will update you within 24 hours.' },
      ],
    });
  } catch (err) {
    next(err);
  }
}

export async function getSlaMetrics(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const [total, open, breached, resolved] = await Promise.all([
      SupportTicket.countDocuments(),
      SupportTicket.countDocuments({ status: { $in: ['open', 'in_progress'] } }),
      SupportTicket.countDocuments({ slaBreached: true }),
      SupportTicket.countDocuments({ status: { $in: ['resolved', 'closed'] } }),
    ]);
    res.json({
      success: true,
      data: {
        total,
        open,
        resolved,
        breached,
        complianceRate: total > 0 ? (((total - breached) / total) * 100).toFixed(1) + '%' : '100%',
      },
    });
  } catch (err) {
    next(err);
  }
}

// ─── Live Chats (uses support-chat module — these are pass-through stubs) ────

export async function listLiveChats(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: [], total: 0 });
  } catch (err) {
    next(err);
  }
}

export async function acceptLiveChat(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.json({ success: true, data: { id: req.params.id }, message: 'Chat accepted' });
  } catch (err) {
    next(err);
  }
}

export async function sendLiveChatMessage(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: { chatId: req.params.id }, message: 'Message sent' });
  } catch (err) {
    next(err);
  }
}

// ─── FAQs ─────────────────────────────────────────────────────────────────────

export async function listFaqs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await FaqItem.find().sort({ createdAt: -1 }).lean();
    res.json({ success: true, data, total: data.length });
  } catch (err) {
    next(err);
  }
}

export async function createFaq(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const faq = await FaqItem.create(req.body);
    res.status(201).json({ success: true, data: faq });
  } catch (err) {
    next(err);
  }
}

export async function updateFaq(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const faq = await FaqItem.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true }).lean();
    if (!faq) throw AppError.notFound('FAQ');
    res.json({ success: true, data: faq });
  } catch (err) {
    next(err);
  }
}

export async function deleteFaq(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    await FaqItem.findByIdAndDelete(req.params.id);
    res.json({ success: true, message: 'FAQ deleted' });
  } catch (err) {
    next(err);
  }
}

// ─── Feedback ─────────────────────────────────────────────────────────────────

export async function listFeedback(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.min(100, parseInt(req.query.limit as string) || 20);
    const data = await SupportTicket.find({ category: 'feedback' })
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    const total = await SupportTicket.countDocuments({ category: 'feedback' });
    res.json({ success: true, data, total });
  } catch (err) {
    next(err);
  }
}
