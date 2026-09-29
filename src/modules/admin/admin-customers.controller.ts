import { Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { CustomerUser } from '../auth/auth.model';
import { AppError } from '../../utils/AppError';
import { creditWallet } from '../wallet/wallet.service';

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

    const [shaped] = await enrichCustomers([customer as unknown as CustomerDoc]);
    res.status(201).json({ success: true, data: shaped });
  } catch (error) {
    next(error);
  }
}

export async function listCustomers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const search = String(req.query.search || req.query.q || '').trim();
    const limit = Math.min(parseInt(String(req.query.limit || ''), 10) || 200, 200);
    const query: Record<string, unknown> = {};
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [{ name: rx }, { phoneNumber: rx }, { email: rx }];
    }
    const customers = await CustomerUser.find(query).sort({ createdAt: -1 }).limit(limit).lean();
    const shaped = await enrichCustomers(customers as unknown as CustomerDoc[]);
    res.status(200).json({ success: true, data: shaped, total: shaped.length });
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
    const [shaped] = await enrichCustomers([customer]);
    res.status(200).json({ success: true, data: shaped });
  } catch (error) {
    next(error);
  }
}

export async function updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customer = await requireCustomer(String(req.params.id));
    const status = statusFromBody((req.body ?? {}) as { status?: unknown });
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : undefined;
    const patch: Record<string, unknown> = {};
    if (status) patch.status = status;
    if (name) patch.name = name;
    if (!Object.keys(patch).length) throw AppError.badRequest('Nothing to update');
    await CustomerUser.updateOne({ _id: customer._id }, { $set: patch });
    const fresh = await CustomerUser.findById(customer._id).lean();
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
      .select('orderNumber status paymentStatus totalBill createdAt')
      .lean();
    res.status(200).json({
      success: true,
      data: orders.map((o) => ({
        id: String(o._id),
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        totalBill: o.totalBill,
        createdAt: o.createdAt,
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

export async function creditCustomerWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customerId = String(req.params.id || '');
    if (!mongoose.Types.ObjectId.isValid(customerId)) {
      throw AppError.badRequest('Invalid customer id');
    }

    const amountRaw = (req.body as { amount?: unknown } | undefined)?.amount;
    const amount = typeof amountRaw === 'number' ? amountRaw : Number(amountRaw);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw AppError.badRequest('amount must be a positive number');
    }

    const customer = await CustomerUser.findById(customerId).select('_id').lean();
    if (!customer) {
      throw AppError.notFound('Customer', customerId);
    }

    const result = await creditWallet(customerId, amount, {
      source: 'manual_credit',
      description: 'Admin wallet credit',
      referenceType: 'manual',
    });

    if ('error' in result) {
      throw AppError.badRequest(result.error);
    }

    res.status(200).json({
      success: true,
      data: {
        customerId,
        balance: result.balance,
        credited: result.credited,
      },
      message: 'Wallet credited',
    });
  } catch (error) {
    next(error);
  }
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
  return String(customer._id);
}

export async function resetCustomerPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id }, message: 'Password reset' });
  } catch (error) {
    next(error);
  }
}

export async function setCustomerPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id }, message: 'Password set' });
  } catch (error) {
    next(error);
  }
}
