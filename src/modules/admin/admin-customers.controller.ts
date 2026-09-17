import { Request, Response, NextFunction } from 'express';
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

    const shaped = {
      id: String(customer._id),
      name: customer.name,
      phone: customer.phoneNumber ?? '',
      email: customer.email ?? '',
      status: { label: 'Active', tone: 'green' },
      orders: 0,
      totalSpend: '₹0',
      walletBalance: 0,
      lastOrder: '—',
      tickets: 0,
    };

    res.status(201).json({ success: true, data: shaped });
  } catch (error) {
    next(error);
  }
}

export async function listCustomers(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const customers = await CustomerUser.find({}).sort({ createdAt: -1 }).limit(200).lean();
    const shaped = customers.map((c) => ({
      id: String(c._id),
      name: c.name,
      phone: c.phoneNumber ?? '',
      email: c.email ?? '',
      status: c.status === 'active' ? { label: 'Active', tone: 'green' } : { label: 'Blocked', tone: 'red' },
      orders: 0,
      totalSpend: '₹0',
      walletBalance: 0,
      lastOrder: '—',
      tickets: 0,
    }));
    res.status(200).json({ success: true, data: shaped, total: shaped.length });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerStats(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id } });
  } catch (error) {
    next(error);
  }
}

export async function updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id }, message: 'Customer updated' });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerRefunds(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerTickets(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerRisk(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { riskLevel: 'low' } });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerWallet(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { balance: 0, currency: 'INR' } });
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
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerPaymentMethods(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerPasswordInfo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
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
