import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { CustomerUser } from '../auth/auth.model';
import { AppError } from '../../utils/AppError';
import { creditWallet, roundInr } from '../wallet/wallet.service';
import { CustomerWallet } from '../wallet/wallet.model';
import { WalletTransaction } from '../wallet/wallet-transaction.model';
import { Order } from '../orders/order.model';
import { RefundRequest } from '../orders/refund-request.model';
import { CustomerAddress } from '../addresses/addresses.model';
import { SupportTicket } from '../support/support-ticket.model';
import { PaymentMethod } from '../payments/payment-method.model';
import { claimPublicId, ensurePublicIds } from '../../utils/publicUserId';
import { CustomerNote } from './customer-note.model';
import { auditAdminAction, diffFields } from './admin-audit';
import type { CustomerNoteInput, CustomerWalletCreditInput, UpdateCustomerInput } from './admin-people.validation';
import { disconnectCustomerSockets } from '../../realtime/orderRealtime';
import { invalidateCustomerAuthCache } from '../../middleware/customer-auth-cache';
import { parseCustomerListQuery } from './admin-customers.query';
import { ResponseFormatter } from '../../utils/response';

type CustomerDoc = {
  _id: mongoose.Types.ObjectId;
  uniqueId?: string;
  name?: string;
  phoneNumber?: string;
  email?: string;
  status?: string;
};

function statusBadge(status?: string): { label: string; tone: string } {
  if (status === 'blocked') return { label: 'Blocked', tone: 'red' };
  if (status === 'inactive') return { label: 'Inactive', tone: 'grey' };
  return { label: 'Active', tone: 'green' };
}

function formatInr(amount: number): string {
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

function formatWhen(value?: Date | string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

async function enrichCustomers(customers: CustomerDoc[]) {
  const ids = customers.map((c) => c._id);
  const idStrings = ids.map((id) => String(id));
  const [orderAgg, wallets, ticketAgg] = await Promise.all([
    Order.aggregate([
      { $match: { userId: { $in: ids }, status: { $ne: 'cancelled' } } },
      {
        $group: {
          _id: '$userId',
          orders: { $sum: 1 },
          spend: { $sum: { $cond: [{ $eq: ['$paymentStatus', 'paid'] }, '$totalBill', 0] } },
          lastOrder: { $max: '$createdAt' },
        },
      },
    ]),
    CustomerWallet.find({ customerId: { $in: ids } }).select('customerId balance').lean(),
    SupportTicket.aggregate([
      { $match: { customerId: { $in: idStrings }, status: { $nin: ['resolved', 'closed'] } } },
      { $group: { _id: '$customerId', tickets: { $sum: 1 } } },
    ]),
  ]);

  const orders = new Map(orderAgg.map((r) => [String(r._id), r as { orders: number; spend: number; lastOrder?: Date }]));
  const walletById = new Map(wallets.map((w) => [String(w.customerId), w.balance ?? 0]));
  const tickets = new Map(ticketAgg.map((r) => [String(r._id), r.tickets as number]));

  return customers.map((c) => {
    const id = String(c._id);
    const stats = orders.get(id);
    return {
      id,
      uniqueId: c.uniqueId || '',
      name: c.name ?? '',
      phone: c.phoneNumber ?? '',
      email: c.email ?? '',
      status: statusBadge(c.status),
      orders: String(stats?.orders ?? 0),
      totalSpend: formatInr(stats?.spend ?? 0),
      walletBalance: walletById.get(id) ?? 0,
      lastOrder: formatWhen(stats?.lastOrder),
      tickets: String(tickets.get(id) ?? 0),
    };
  });
}

async function requireCustomer(id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw AppError.badRequest('Invalid customer id');
  const customer = await CustomerUser.findById(id).lean();
  if (!customer) throw AppError.notFound('Customer', id);
  return customer as CustomerDoc;
}

export async function createCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { name, email, phoneNumber } = req.body as { name?: string; email?: string; phoneNumber?: string };
    if (!name?.trim()) throw AppError.badRequest('name is required');
    if (!email?.trim() && !phoneNumber?.trim()) throw AppError.badRequest('email or phoneNumber is required');

    const normalizedEmail = email?.trim().toLowerCase() || undefined;
    const normalizedPhone = phoneNumber?.replace(/\D/g, '').slice(-10) || undefined;

    if (normalizedEmail) {
      const existing = await CustomerUser.findOne({ email: normalizedEmail }).lean();
      if (existing) throw new AppError('A customer with this email already exists', 409, 'EMAIL_EXISTS');
    }
    if (normalizedPhone) {
      const existing = await CustomerUser.findOne({ phoneNumber: normalizedPhone }).lean();
      if (existing) throw new AppError('A customer with this phone number already exists', 409, 'PHONE_EXISTS');
    }

    const customer = await CustomerUser.create({
      name: name.trim(),
      email: normalizedEmail,
      phoneNumber: normalizedPhone,
      status: 'active',
      onboardingCompleted: false,
      phoneVerified: false,
    });
    const uniqueId = await claimPublicId(CustomerUser, customer._id, 'CUS');
    customer.set('uniqueId', uniqueId);

    const [shaped] = await enrichCustomers([customer as unknown as CustomerDoc]);
    res.status(201).json({ success: true, data: shaped });
  } catch (error) {
    next(error);
  }
}

export async function listCustomers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { page, limit, search, skip } = parseCustomerListQuery(req.query);
    const query: Record<string, unknown> = {};
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [{ name: rx }, { phoneNumber: rx }, { email: rx }, { uniqueId: rx }];
    }
    const [customers, total] = await Promise.all([
      CustomerUser.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      CustomerUser.countDocuments(query),
    ]);
    await ensurePublicIds(CustomerUser, customers, () => 'CUS');
    const shaped = await enrichCustomers(customers as unknown as CustomerDoc[]);
    res.status(200).json({ ...ResponseFormatter.paginated(shaped, total, page, limit), total });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const [total, active, blocked, walletAgg] = await Promise.all([
      CustomerUser.countDocuments({}),
      CustomerUser.countDocuments({ status: 'active' }),
      CustomerUser.countDocuments({ status: 'blocked' }),
      CustomerWallet.aggregate([{ $group: { _id: null, balance: { $sum: '$balance' }, wallets: { $sum: 1 } } }]),
    ]);
    res.status(200).json({
      success: true,
      data: {
        total,
        active,
        blocked,
        walletFloat: walletAgg[0]?.balance ?? 0,
        wallets: walletAgg[0]?.wallets ?? 0,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    await ensurePublicIds(CustomerUser, [customer], () => 'CUS');
    const [shaped] = await enrichCustomers([customer]);
    res.status(200).json({ success: true, data: shaped });
  } catch (error) {
    next(error);
  }
}

/** PATCH /admin/customers/:id — edit profile fields and/or block, unblock, deactivate. */
export async function updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const input = req.body as UpdateCustomerInput;
    const patch: Record<string, unknown> = {};
    const unset: Record<string, 1> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.status !== undefined) patch.status = input.status;
    if (input.email !== undefined) {
      if (input.email) {
        const taken = await CustomerUser.exists({ email: input.email, _id: { $ne: customer._id } });
        if (taken) throw AppError.conflict('Another customer already uses this email', 'EMAIL_EXISTS');
        patch.email = input.email;
      } else {
        unset.email = 1;
      }
    }
    if (input.phoneNumber !== undefined) {
      const taken = await CustomerUser.exists({ phoneNumber: input.phoneNumber, _id: { $ne: customer._id } });
      if (taken) throw AppError.conflict('Another customer already uses this phone number', 'PHONE_EXISTS');
      patch.phoneNumber = input.phoneNumber;
    }

    const changes = diffFields(
      { name: customer.name ?? null, email: customer.email ?? null, phoneNumber: customer.phoneNumber ?? null, status: customer.status ?? 'active' },
      { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.email !== undefined ? { email: input.email || null } : {}),
        ...(input.phoneNumber !== undefined ? { phoneNumber: input.phoneNumber } : {}), ...(input.status !== undefined ? { status: input.status } : {}) },
    );
    if (!Object.keys(changes).length) throw new AppError('No changes to save', 400, 'NO_CHANGES');

    await CustomerUser.updateOne({ _id: customer._id }, { $set: patch, ...(Object.keys(unset).length ? { $unset: unset } : {}) });
    invalidateCustomerAuthCache(String(customer._id));

    if (input.status === 'blocked' || input.status === 'inactive') {
      disconnectCustomerSockets(String(customer._id));
    }

    const statusChange = changes.status;
    const action = statusChange
      ? statusChange.to === 'blocked' ? 'customer_block' : statusChange.from === 'blocked' ? 'customer_unblock' : 'customer_status_change'
      : 'customer_update';
    await auditAdminAction(req, {
      module: 'customers',
      action,
      entityType: 'Customer',
      entityId: String(customer._id),
      severity: statusChange?.to === 'blocked' ? 'warning' : 'info',
      details: { changes, reason: input.reason ?? null },
    });

    const fresh = await CustomerUser.findById(customer._id).lean();
    await ensurePublicIds(CustomerUser, [fresh as unknown as CustomerDoc], () => 'CUS');
    const [shaped] = await enrichCustomers([fresh as unknown as CustomerDoc]);
    res.status(200).json({ success: true, data: shaped, message: 'Customer updated' });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const orders = await Order.find({ userId: customer._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .select(
        'orderNumber status paymentStatus totalBill itemTotal deliveryFee discount createdAt deliveredAt deliveryMode deliverySlotLabel paymentMethod.displayLabel paymentMethod.methodType deliveryAddress items.productName items.variantSize items.quantity items.price items.image',
      )
      .lean();
    res.status(200).json({
      success: true,
      data: orders.map((o) => ({
        id: String(o._id),
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        totalBill: o.totalBill,
        itemTotal: o.itemTotal,
        deliveryFee: o.deliveryFee,
        discount: o.discount,
        createdAt: o.createdAt,
        deliveredAt: o.deliveredAt,
        deliveryMode: o.deliveryMode,
        deliverySlotLabel: o.deliverySlotLabel,
        paymentMethod: o.paymentMethod?.displayLabel || o.paymentMethod?.methodType || '',
        deliveryAddress: o.deliveryAddress
          ? [o.deliveryAddress.line1, o.deliveryAddress.line2, o.deliveryAddress.city, o.deliveryAddress.pincode]
              .filter(Boolean)
              .join(', ')
          : '',
        items: (o.items ?? []).map((it) => ({
          name: String(it.productName ?? ''),
          variant: String(it.variantSize ?? ''),
          quantity: Number(it.quantity ?? 0),
          price: Number(it.price ?? 0),
          image: String(it.image ?? ''),
        })),
      })),
      total: orders.length,
    });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerRefunds(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const id = customer._id;
    const refunds = await RefundRequest.find({ $or: [{ customerId: id }, { customerId: String(id) }] })
      .sort({ requestedAt: -1 })
      .limit(50)
      .lean();
    res.status(200).json({ success: true, data: refunds, total: refunds.length });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerTickets(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const tickets = await SupportTicket.find({ customerId: String(customer._id) }).sort({ createdAt: -1 }).limit(50).lean();
    res.status(200).json({ success: true, data: tickets, total: tickets.length });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerRisk(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const [refunds, cancelled, orders] = await Promise.all([
      RefundRequest.countDocuments({ $or: [{ customerId: customer._id }, { customerId: String(customer._id) }] }),
      Order.countDocuments({ userId: customer._id, status: 'cancelled' }),
      Order.countDocuments({ userId: customer._id }),
    ]);
    const cancelRate = orders > 0 ? cancelled / orders : 0;
    const riskLevel = customer.status === 'blocked' || refunds >= 3 || cancelRate > 0.4 ? 'high' : refunds > 0 || cancelRate > 0.15 ? 'medium' : 'low';
    res.status(200).json({ success: true, data: { riskLevel, refunds, cancelled, orders } });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const wallet = await CustomerWallet.findOne({ customerId: customer._id }).lean();
    res.status(200).json({
      success: true,
      data: {
        balance: wallet?.balance ?? 0,
        currency: wallet?.currency ?? 'INR',
        isActive: wallet?.isActive ?? false,
      },
    });
  } catch (error) {
    next(error);
  }
}

/** POST /admin/customers/:id/wallet/credit — goodwill / manual credit with a recorded reason. */
export async function creditCustomerWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const customerId = String(customer._id);
    if (customer.status === 'blocked') throw AppError.conflict('Unblock the customer before crediting their wallet', 'CUSTOMER_BLOCKED');
    const { amount, reason } = req.body as CustomerWalletCreditInput;

    const result = await creditWallet(customerId, amount, {
      source: 'manual_credit',
      description: reason,
      referenceType: 'manual',
    });
    if ('error' in result) throw AppError.badRequest(result.error);

    await auditAdminAction(req, {
      module: 'customers',
      action: 'customer_wallet_credit',
      entityType: 'Customer',
      entityId: customerId,
      details: { amount: result.credited, reason, changes: { balance: { from: roundInr(result.balance - result.credited), to: result.balance } } },
    });

    res.status(200).json({
      success: true,
      data: { customerId, balance: result.balance, credited: result.credited },
      message: 'Wallet credited',
    });
  } catch (error) {
    next(error);
  }
}

/** GET /admin/customers/:id/wallet/transactions — latest wallet ledger entries. */
export async function getCustomerWalletTransactions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const { limit } = req.query as unknown as { limit: number };
    const rows = await WalletTransaction.find({ customerId: customer._id })
      .sort({ createdAt: -1 })
      .limit(limit)
      .select('type amount balanceAfter source description referenceId createdAt')
      .lean();
    const data = rows.map((t) => ({
      id: String(t._id),
      type: t.type,
      amount: t.amount,
      balanceAfter: t.balanceAfter,
      source: t.source,
      description: t.description ?? '',
      createdAt: t.createdAt,
    }));
    res.status(200).json({ success: true, data, total: data.length });
  } catch (error) {
    next(error);
  }
}

/** GET /admin/customers/:id/notes */
export async function listCustomerNotes(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const { limit } = req.query as unknown as { limit: number };
    const [rows, total] = await Promise.all([
      CustomerNote.find({ customerId: customer._id }).sort({ createdAt: -1 }).limit(limit).lean(),
      CustomerNote.countDocuments({ customerId: customer._id }),
    ]);
    res.status(200).json({ success: true, data: rows.map(toNoteShape), total });
  } catch (error) {
    next(error);
  }
}

/** POST /admin/customers/:id/notes — internal note visible to dashboard staff only. */
export async function addCustomerNote(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const { note } = req.body as CustomerNoteInput;
    const authorId = req.user?.userId;
    const created = await CustomerNote.create({
      customerId: customer._id,
      note,
      ...(authorId && mongoose.isValidObjectId(authorId) ? { authorId } : {}),
      authorName: req.user?.name || req.user?.email || undefined,
    });
    await auditAdminAction(req, {
      module: 'customers',
      action: 'customer_note_add',
      entityType: 'Customer',
      entityId: String(customer._id),
      details: { noteId: String(created._id), length: note.length },
    });
    res.status(201).json({ success: true, data: toNoteShape(created.toObject()), message: 'Note added' });
  } catch (error) {
    next(error);
  }
}

function toNoteShape(n: { _id: unknown; note: string; authorName?: string; createdAt: Date }) {
  return { id: String(n._id), note: n.note, author: n.authorName || 'Admin', createdAt: n.createdAt };
}

export async function getCustomerAddresses(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const addresses = await CustomerAddress.find({ userId: customer._id }).sort({ isDefault: -1, order: 1 }).lean();
    res.status(200).json({ success: true, data: addresses, total: addresses.length });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerPaymentMethods(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const methods = await PaymentMethod.find({ userId: customer._id }).select('type last4 brand upiId walletName isDefault').lean();
    res.status(200).json({ success: true, data: methods, total: methods.length });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerPasswordInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await CustomerUser.findById(req.params.id).select('passwordHash passwordLastChangedAt passwordLastChangedBy').lean();
    if (!customer) throw AppError.notFound('Customer', String(req.params.id));
    res.status(200).json({
      success: true,
      data: {
        passwordLastChangedAt: customer.passwordLastChangedAt ?? null,
        passwordLastChangedBy: customer.passwordLastChangedBy ?? null,
        hasPassword: Boolean(customer.passwordHash),
      },
    });
  } catch (error) {
    next(error);
  }
}

async function writeCustomerPassword(id: string, password: unknown) {
  const customer = await requireCustomer(id);
  if (typeof password !== 'string' || password.length < 8) {
    throw AppError.badRequest('password must be at least 8 characters');
  }
  const passwordHash = await bcrypt.hash(password, 10);
  await CustomerUser.updateOne(
    { _id: customer._id },
    { $set: { passwordHash, passwordLastChangedAt: new Date(), passwordLastChangedBy: 'admin' } },
  );
  invalidateCustomerAuthCache(String(customer._id));
  return String(customer._id);
}

export async function resetCustomerPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = await writeCustomerPassword(String(req.params.id), req.body?.password);
    res.status(200).json({ success: true, data: { id }, message: 'Password reset' });
  } catch (error) {
    next(error);
  }
}

export async function setCustomerPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const id = await writeCustomerPassword(String(req.params.id), req.body?.password);
    res.status(200).json({ success: true, data: { id }, message: 'Password set' });
  } catch (error) {
    next(error);
  }
}
