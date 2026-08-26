import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { HHDOrder, HHDItem, HHDCompletedOrder } from './hhd.models';
import { ORDER_STATUS, ORDER_PRIORITY } from './hhd.constants';

/**
 * GET /orders
 * Query: { status, page, limit }
 */
export async function getOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { status, page = 1, limit = 10 } = req.query as Record<string, string | undefined>;
    const userId = req.hhdUser?.id;
    const query: Record<string, unknown> = { userId };
    if (status) query.status = status;
    const skip = (Number(page) - 1) * Number(limit);
    const orders = await HHDOrder.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit));
    const total = await HHDOrder.countDocuments(query);
    res.status(200).json({
      success: true,
      count: orders.length,
      total,
      page: Number(page),
      pages: Math.ceil(total / Number(limit)),
      data: orders,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /orders/:orderId
 */
export async function getOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { orderId } = req.params;
    const userId = req.hhdUser?.id;
    let order = await HHDOrder.findOne({ orderId, userId });
    if (!order) order = await HHDOrder.findOne({ orderId });
    const items = await HHDItem.find({ orderId });
    if (!order && items.length === 0) {
      return next(new AppError(`Order not found with id of ${orderId}`, 404, 'NOT_FOUND'));
    }
    res.status(200).json({ success: true, data: { order: order ?? null, items } });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /orders
 * Body: { orderId, zone, itemCount, targetTime, priority, items[] }
 */
export async function createOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    const { orderId, zone, itemCount, targetTime, priority, items } = req.body as {
      orderId: string;
      zone: string;
      itemCount: number;
      targetTime?: number;
      priority?: string;
      items?: Array<Record<string, unknown>>;
    };

    const existingOrder = await HHDOrder.findOne({ orderId });
    if (existingOrder) {
      return next(new AppError(`Order ${orderId} already exists`, 400, 'CONFLICT'));
    }

    const order = await HHDOrder.create({
      orderId,
      userId,
      zone,
      itemCount,
      targetTime,
      priority:
        priority && Object.values(ORDER_PRIORITY).includes(priority as never)
          ? priority
          : ORDER_PRIORITY.HIGH,
      status: ORDER_STATUS.RECEIVED,
      startedAt: new Date(),
    });

    if (items && Array.isArray(items)) {
      await HHDItem.insertMany(items.map((item) => ({ orderId, ...item })));
    }

    logger.info('[HHD Order] Created', { orderId, userId });
    res.status(201).json({ success: true, data: order });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /orders/:orderId/status
 * Body: { status, bagId, rackLocation, riderName, riderId, pickTime, priority }
 */
export async function updateOrderStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { orderId } = req.params;
    const { status, bagId, rackLocation, riderName, riderId, pickTime, priority } = req.body as {
      status?: string;
      bagId?: string;
      rackLocation?: string;
      riderName?: string;
      riderId?: string;
      pickTime?: number;
      priority?: string;
    };
    const userId = req.hhdUser?.id;

    const order = await HHDOrder.findOne({ orderId, userId });
    if (!order) {
      return next(new AppError(`Order not found with id of ${orderId}`, 404, 'NOT_FOUND'));
    }

    if (status) order.status = status as (typeof order.status);
    if (bagId) order.bagId = bagId;
    if (rackLocation) order.rackLocation = rackLocation;
    if (riderName) order.riderName = riderName;
    if (riderId) order.riderId = riderId;
    if (pickTime) order.pickTime = pickTime;
    if (priority && Object.values(ORDER_PRIORITY).includes(priority as never)) {
      order.priority = priority as (typeof order.priority);
    }
    if (status === ORDER_STATUS.PICKING && !order.startedAt) order.startedAt = new Date();
    if (status === ORDER_STATUS.COMPLETED) order.completedAt = new Date();

    await order.save();

    res.status(200).json({ success: true, data: order });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /orders/status/:status
 */
export async function getOrdersByStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { status } = req.params;
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User ID is required', 401, 'AUTH_REQUIRED'));
    }
    const orders = await HHDOrder.find({ userId, status }).sort({ createdAt: -1 });
    res.status(200).json({ success: true, count: orders.length, data: orders });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /orders/assignorders/status/:status
 * Reads directly from the raw `assignorders` collection.
 */
export async function getAssignOrdersByStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { status } = req.params;
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User ID is required', 401, 'AUTH_REQUIRED'));
    }
    const assignOrdersCollection = mongoose.connection.collection('assignorders');
    const orders = await assignOrdersCollection
      .find({ status, userId: new mongoose.Types.ObjectId(userId) })
      .sort({ createdAt: -1 })
      .toArray();
    res.status(200).json({ success: true, count: orders.length, data: orders });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /orders/assignorders/:orderId/status
 * Body: { status }
 */
export async function updateAssignOrderStatus(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { orderId } = req.params;
    const { status } = req.body as { status: string };
    if (!status) {
      return next(new AppError('Status is required', 400, 'BAD_REQUEST'));
    }

    const assignOrdersCollection = mongoose.connection.collection('assignorders');
    const order = await assignOrdersCollection.findOne({ orderId });
    if (!order) {
      return next(
        new AppError(`AssignOrder not found with id of ${orderId}`, 404, 'NOT_FOUND'),
      );
    }

    const updateData: Record<string, unknown> = { status, updatedAt: new Date() };
    if (status === ORDER_STATUS.COMPLETED || status === 'completed') {
      updateData.completedAt = new Date();
    }

    await assignOrdersCollection.updateOne({ orderId }, { $set: updateData });
    const updatedOrder = await assignOrdersCollection.findOne({ orderId });

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: `AssignOrder status updated to ${status}`,
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /orders/completed
 */
export async function getCompletedOrders(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.hhdUser?.id;
    if (!userId) {
      return next(new AppError('User ID is required', 401, 'AUTH_REQUIRED'));
    }
    const completedOrders = await HHDCompletedOrder.find({ userId })
      .sort({ completedAt: -1 })
      .exec();
    res.status(200).json({ success: true, count: completedOrders.length, data: completedOrders });
  } catch (error) {
    next(error);
  }
}
