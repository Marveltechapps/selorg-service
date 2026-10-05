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
import { PickerUser } from '../picker/picker.models';
import { AppError } from '../../utils/AppError';

const TICKET_STATUSES: TicketStatus[] = ['open', 'in_progress', 'waiting_for_customer', 'resolved', 'closed'];
const ESCALATION_TARGETS = ['darkstore', 'rider_ops', 'finance', 'admin'] as const;
const ADMIN_NOTE_TYPES = new Set(['agent_reply', 'internal_note']);
const REFUND_REASON_CODES = new Set([
  'item_damaged', 'expired', 'late_delivery', 'wrong_item', 'customer_cancelled',
  'item_not_available', 'quality_issue', 'partial_delivery', 'other',
]);
const NO_EMAIL = 'no-email@selorg.internal';

function actor(req: Request) {
  return { id: req.user?.userId || 'system', name: req.user?.name || req.user?.email || 'Admin' };
}

/** Tickets are addressable by Mongo `_id` or by their human `ticketNumber` (e.g. TKT-00012). */
function ticketFilter(idOrNumber: string): Record<string, unknown> {
  return mongoose.Types.ObjectId.isValid(idOrNumber) && /^[a-f0-9]{24}$/i.test(idOrNumber)
    ? { _id: new mongoose.Types.ObjectId(idOrNumber) }
    : { ticketNumber: idOrNumber };
}

async function findTicketOr404(idOrNumber: string) {
  const ticket = await SupportTicket.findOne(ticketFilter(idOrNumber)).lean();
  if (!ticket) throw AppError.notFound('Ticket');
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

async function findTicketOrder(ticket: Pick<SupportTicketDocument, 'orderId' | 'orderNumber'>) {
  if (ticket.orderId) return Order.findById(ticket.orderId).lean();
  if (ticket.orderNumber) return Order.findOne({ orderNumber: ticket.orderNumber }).lean();
  return null;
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

    const scope = await audienceFilter(String(req.query.audience || ''));
    const filter: Record<string, unknown> = { ...scope };
    const status = String(req.query.status || '');
    if (status === 'escalated') {
      filter.escalatedTo = { $nin: ['', null] };
      filter.status = { $nin: ['resolved', 'closed'] };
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
      SupportTicket.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      SupportTicket.countDocuments(filter),
      SupportTicket.aggregate<{ _id: string; n: number }>([{ $match: scope }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      SupportTicket.countDocuments({ ...scope, escalatedTo: { $nin: ['', null] }, status: { $nin: ['resolved', 'closed'] } }),
    ]);

    const counts: Record<string, number> = { total: 0, escalated };
    for (const s of TICKET_STATUSES) counts[s] = 0;
    for (const row of statusCounts) {
      counts[row._id] = row.n;
      counts.total += row.n;
    }

    res.json({ success: true, data, list: data, counts, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function getTicketById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req.params.id);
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
        order: order
          ? {
              _id: order._id,
              orderNumber: order.orderNumber,
              status: order.status,
              paymentStatus: order.paymentStatus,
              paymentMethod: order.paymentMethod?.methodType,
              totalBill: order.totalBill,
              refundAmount: order.refundAmount,
              createdAt: order.createdAt,
            }
          : null,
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
      customerEmail: customerEmail || NO_EMAIL,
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
    if (update.status === 'resolved' || update.status === 'closed') update.resolvedAt = new Date();
    if (update.status === 'open' || update.status === 'in_progress') update.resolvedAt = null;

    const ticket = await updateTicketOr404(req.params.id, { $set: update });
    if (update.status) await logNote(req, ticket._id, 'status_change', `Status changed to ${update.status}`);

    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function assignTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { agent, agentName } = req.body as { agent?: string; agentName?: string };
    const me = actor(req);
    const agentId = agent || me.id;
    const name = agentName || (agent ? agent : me.name);

    const current = await findTicketOr404(req.params.id);
    const set: Record<string, unknown> = { assignedToName: name, assignedAt: new Date() };
    if (mongoose.Types.ObjectId.isValid(agentId)) set.assignedTo = agentId;
    if (current.status === 'open') set.status = 'in_progress';

    const ticket = await updateTicketOr404(req.params.id, { $set: set });
    await logNote(req, ticket._id, 'assignment', `Assigned to ${name}`);

    res.json({ success: true, data: ticket });
  } catch (err) {
    next(err);
  }
}

export async function addTicketNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const ticket = await findTicketOr404(req.params.id);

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
    }

    res.status(201).json({ success: true, data: { ...note.toObject(), ticketId: ticket._id } });
  } catch (err) {
    next(err);
  }
}

export async function closeTicket(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { resolutionNote } = req.body as { resolutionNote?: string };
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
    const current = await findTicketOr404(req.params.id);

    const set: Record<string, unknown> = { escalatedTo: target, escalationType: reason || '', priority: 'urgent' };
    if (current.status === 'resolved' || current.status === 'closed' || current.status === 'open') {
      set.status = 'in_progress';
      set.resolvedAt = null;
    }
    const ticket = await updateTicketOr404(req.params.id, { $set: set });
    await logNote(req, ticket._id, 'status_change', `Escalated to ${target}${reason ? ': ' + reason : ''}`);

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
    const ticket = await findTicketOr404(req.params.id);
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
      customerEmail: ticket.customerEmail || NO_EMAIL,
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
    const ticket = await findTicketOr404(req.params.id);
    await logNote(req, ticket._id, 'internal_note', 'Redelivery scheduled');
    res.json({ success: true, data: ticket, message: 'Redelivery scheduled' });
  } catch (err) {
    next(err);
  }
}

// ─── Agents / Categories / Canned Responses / SLA ────────────────────────────

export async function listAgents(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // Return admin users who have been assigned tickets as a shortcut
    const agents = await SupportTicket.distinct('assignedToName', { assignedToName: { $exists: true, $ne: '' } });
    res.json({ success: true, data: agents.map((name) => ({ name })), total: agents.length });
  } catch (err) {
    next(err);
  }
}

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
