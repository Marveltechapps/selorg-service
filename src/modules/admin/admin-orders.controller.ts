import type { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { Order } from '../orders/order.model';
import { Product } from '../products/products.model';
import { CustomerUser } from '../auth/auth.model';
import { CustomerAddress } from '../addresses/addresses.model';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';


export async function listAdminOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.customerId) filter.userId = req.query.customerId;
    if (req.query.date) {
      // Interpret date as IST (UTC+5:30) — orders stored in UTC
      const day = String(req.query.date);
      filter.createdAt = {
        $gte: new Date(`${day}T00:00:00+05:30`),
        $lte: new Date(`${day}T23:59:59.999+05:30`),
      };
    }
    const [orders, total] = await Promise.all([
      Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);

    // Enrich with customer name and phone for admin display
    const userIds = [...new Set(orders.map((o) => String(o.userId)).filter(Boolean))];
    const users = userIds.length
      ? await CustomerUser.find({ _id: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) } })
          .select('name phoneNumber savedCheckoutContact')
          .lean()
      : [];
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const enriched = orders.map((o) => {
      const u = userMap.get(String(o.userId)) as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } } | undefined;
      return {
        ...o,
        customer_name: u?.name || u?.savedCheckoutContact?.fullName || '',
        customer_phone: u?.phoneNumber || u?.savedCheckoutContact?.phone || '',
      };
    });

    res.status(200).json({ success: true, data: enriched, meta: { total, page, limit } });
  } catch (err) {
    next(err);
  }
}

export async function getAdminOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const order = await Order.findOne(
      mongoose.Types.ObjectId.isValid(id) ? { _id: id } : { orderNumber: id }
    ).lean();
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    const user = order.userId
      ? await CustomerUser.findById(order.userId).select('name phoneNumber savedCheckoutContact').lean() as { name?: string; phoneNumber?: string; savedCheckoutContact?: { fullName?: string; phone?: string } } | null
      : null;
    const enriched = {
      ...order,
      customer_name: user?.name || user?.savedCheckoutContact?.fullName || '',
      customer_phone: user?.phoneNumber || user?.savedCheckoutContact?.phone || '',
    };
    res.status(200).json({ success: true, data: enriched });
  } catch (err) {
    next(err);
  }
}

export async function getAdminOrderLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const order = await Order.findOne(
      mongoose.Types.ObjectId.isValid(id) ? { _id: id } : { orderNumber: id }
    ).select('timeline').lean();
    if (!order) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }
    const logs = (order.timeline ?? []).map((entry: Record<string, unknown>) => ({
      status: entry.status,
      timestamp: entry.timestamp,
      note: entry.note ?? '',
      actor: entry.actor ?? 'system',
    }));
    res.status(200).json({ success: true, data: logs });
  } catch (err) {
    next(err);
  }
}

export async function placeOrderOnBehalf(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { customerId, items, paymentMethod, deliveryNotes, couponCode } = req.body as {
      customerId?: string;
      items: { productId: string; quantity: number }[];
      paymentMethod?: string;
      deliveryNotes?: string;
      couponCode?: string;
    };

    if (!customerId) throw AppError.badRequest('customerId is required');
    if (!Array.isArray(items) || items.length === 0) throw AppError.badRequest('items must be a non-empty array');

    const customer = await CustomerUser.findById(customerId).lean();
    if (!customer) throw AppError.notFound('Customer');

    // Resolve product details and build order lines
    const productIds = items.map((i) => i.productId);
    const products = await Product.find({ _id: { $in: productIds } }).lean();
    const productMap = new Map(products.map((p) => [String(p._id), p]));

    const orderItems: Record<string, unknown>[] = [];
    let subtotal = 0;

    for (const item of items) {
      const product = productMap.get(item.productId);
      if (!product) throw AppError.badRequest(`Product ${item.productId} not found`);
      const qty = Math.max(1, item.quantity || 1);
      const price = Number(product.price || 0);
      const lineTotal = price * qty;
      subtotal += lineTotal;
      orderItems.push({
        productId: new mongoose.Types.ObjectId(item.productId),
        productName: product.name,
        variantSize: String(product.size || product.uom || '1 unit'),
        quantity: qty,
        price,
        originalPrice: Number(product.mrp || price),
        image: product.imageUrl || product.thumbnailUrl || '',
        itemStatus: 'pending',
        substituteProductName: '',
      });
    }

    // Use customer's first delivery address if available
    const address = await CustomerAddress.findOne({ userId: customerId }).lean();

    const orderNumber = `ADM-${Date.now().toString(36).toUpperCase()}`;
    const paymentMethodType = paymentMethod ?? 'cash';

    const order = await Order.create({
      userId: new mongoose.Types.ObjectId(customerId),
      orderNumber,
      status: 'confirmed',
      items: orderItems,
      itemTotal: subtotal,
      deliveryFee: 0,
      totalTax: 0,
      discount: 0,
      totalBill: subtotal,
      paymentMethod: { methodType: paymentMethodType, displayLabel: paymentMethodType === 'cash' ? 'Cash on Delivery' : paymentMethodType },
      deliveryAddress: address
        ? { line1: (address as Record<string, unknown>).line1, line2: (address as Record<string, unknown>).line2, city: (address as Record<string, unknown>).city, pincode: (address as Record<string, unknown>).pincode }
        : null,
      deliveryNotes: deliveryNotes || '',
      checkoutCouponCode: couponCode || undefined,
    });

    logger.info('[AdminOrder] placed on behalf', { orderId: String(order._id), customerId, adminId: req.user?.userId });
    res.status(201).json({ success: true, data: order });
  } catch (err) {
    next(err);
  }
}
