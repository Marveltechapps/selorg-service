import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import {
  HHDItem,
  HHDScannedItem,
  HHDUser,
  IHHDItem,
} from './hhd.models';
import { ORDER_STATUS, ITEM_STATUS } from './hhd.constants';
import { assertOrderTransition } from './hhd.order-state';
import { computeOrderProgress, mapItemView } from './hhd.mappers';
import { emitOpsUpdate } from '../../services/realtime.service';
import { hydrateHhdItemsForOrder } from './hhd.catalog';
import { touchAssignment } from './hhd.assignment.service';

const BARCODE_TYPES = new Set(['qr', 'ean13', 'ean8', 'code128', 'code39', 'upc', 'other']);

export type ScanVerdict = 'success' | 'duplicate' | 'reject';

export type PickScanResult = {
  verdict: ScanVerdict;
  message?: string;
  item: Record<string, unknown> | null;
  orderProgress: ReturnType<typeof computeOrderProgress>;
  orderStatus: string;
};

export type RegisterPickScanInput = {
  orderId: string;
  barcodeData: string;
  barcodeType?: string;
  deviceId?: string;
  /** Line the operator is picking; a code for any other line is rejected without counting. */
  expectedItemId?: string;
  metadata?: Record<string, unknown>;
};

function normalizeBarcodeType(raw?: string): string {
  const t = String(raw || 'other').toLowerCase();
  return BARCODE_TYPES.has(t) ? t : 'other';
}

function lineCodes(item: IHHDItem): string[] {
  return [item.barcode, item.itemCode, item.sku, item.crate]
    .map((value) => String(value || '').trim().toLowerCase())
    .filter(Boolean);
}

function capMetadata(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw).slice(0, 50)) {
    if (typeof value === 'string') {
      out[key] = value.length > 500 ? value.slice(0, 500) : value;
    } else if (value == null || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      try {
        out[key] = JSON.parse(JSON.stringify(value));
      } catch {
        out[key] = String(value);
      }
    }
  }
  return out;
}

async function writeAuditRow(
  userId: string,
  input: RegisterPickScanInput,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await HHDScannedItem.create({
    barcodeData: input.barcodeData,
    barcodeType: normalizeBarcodeType(input.barcodeType),
    orderId: input.orderId,
    userId,
    deviceId: input.deviceId,
    metadata: { ...capMetadata(input.metadata), ...extra },
    scannedAt: new Date(),
  });
  emitOpsUpdate('scanner', { orderId: input.orderId, deviceId: input.deviceId });
}

async function bumpAccuracy(
  userId: string,
  field: 'successfulUnits' | 'misScans' | 'rescans',
): Promise<void> {
  await HHDUser.updateOne(
    { _id: new mongoose.Types.ObjectId(userId) },
    { $inc: { [`accuracyStats.${field}`]: 1 } },
  ).catch(() => {});
}

/**
 * Shared pick-scan registration used by POST /items/scan and POST /scanned-items.
 * Always writes an audit row. Returns HTTP-200 verdict payloads (including reject/duplicate).
 */
export async function registerPickScan(
  userId: string,
  input: RegisterPickScanInput,
): Promise<PickScanResult> {
  const orderId = String(input.orderId || '').trim();
  const barcodeData = String(input.barcodeData || '').trim();

  if (!orderId || !barcodeData) {
    throw new AppError('Please provide orderId and barcodeData', 400, 'VALIDATION_ERROR');
  }
  if (barcodeData.length > 128) {
    throw new AppError('barcodeData must be at most 128 characters', 400, 'VALIDATION_ERROR');
  }

  const order = await touchAssignment(orderId, userId);

  const pickable =
    order.status === ORDER_STATUS.RECEIVED ||
    order.status === ORDER_STATUS.BAG_SCANNED ||
    order.status === ORDER_STATUS.PICKING;
  if (!pickable) {
    throw new AppError(
      `Order is not pickable in status '${order.status}'`,
      409,
      'ORDER_NOT_PICKABLE',
    );
  }

  const items = await hydrateHhdItemsForOrder(orderId);
  const code = barcodeData.toLowerCase();
  const matchesCode = (it: IHHDItem): boolean => lineCodes(it).includes(code);
  const expectedItemId = String(input.expectedItemId || '').trim();
  const expected = expectedItemId
    ? items.find((it) => String(it._id) === expectedItemId)
    : undefined;
  const match = (expected && matchesCode(expected) ? expected : items.find(matchesCode)) as
    | IHHDItem
    | undefined;

  const progressBefore = computeOrderProgress(items);

  if (!match) {
    await writeAuditRow(userId, input, { verdict: 'reject' });
    await bumpAccuracy(userId, 'misScans');
    return {
      verdict: 'reject',
      message: `This barcode isn't on order ${orderId}. Scan the barcode printed on ${items.find((it) => Number(it.scannedQuantity ?? 0) < Number(it.quantity ?? 1) && it.status !== ITEM_STATUS.NOT_FOUND)?.name || 'the next item'}.`,
      item: null,
      orderProgress: progressBefore,
      orderStatus: order.status,
    };
  }

  if (expectedItemId && String(match._id) !== expectedItemId) {
    await writeAuditRow(userId, input, {
      verdict: 'reject',
      itemId: String(match._id),
      expectedItemId,
    });
    await bumpAccuracy(userId, 'misScans');
    return {
      verdict: 'reject',
      message: expected
        ? `That is ${match.name || match.itemCode}. Scan ${expected.name || expected.itemCode} first.`
        : `That is ${match.name || match.itemCode}, not the item being picked.`,
      item: mapItemView(match),
      orderProgress: progressBefore,
      orderStatus: order.status,
    };
  }

  const qty = Number(match.quantity ?? 1);
  const updated = await HHDItem.findOneAndUpdate(
    {
      _id: match._id,
      orderId,
      $expr: { $lt: [{ $ifNull: ['$scannedQuantity', 0] }, { $ifNull: ['$quantity', 1] }] },
    },
    { $inc: { scannedQuantity: 1 }, $set: { scannedAt: new Date() } },
    { new: true },
  );

  if (!updated) {
    await writeAuditRow(userId, input, { verdict: 'duplicate', itemId: String(match._id) });
    await bumpAccuracy(userId, 'rescans');
    return {
      verdict: 'duplicate',
      message: 'This unit is already in the bag.',
      item: mapItemView(match),
      orderProgress: progressBefore,
      orderStatus: order.status,
    };
  }

  if (Number(updated.scannedQuantity ?? 0) >= qty && updated.status !== ITEM_STATUS.SCANNED) {
    updated.status = ITEM_STATUS.SCANNED;
    await updated.save();
  }

  if (
    order.status === ORDER_STATUS.BAG_SCANNED ||
    order.status === ORDER_STATUS.RECEIVED
  ) {
    assertOrderTransition(order.status, ORDER_STATUS.PICKING);
    order.status = ORDER_STATUS.PICKING;
    if (!order.startedAt) order.startedAt = new Date();
    await order.save();
  }

  const refreshed = await HHDItem.find({ orderId }).sort({ createdAt: 1 });
  const orderProgress = computeOrderProgress(refreshed);

  await writeAuditRow(userId, input, {
    verdict: 'success',
    itemId: String(updated._id),
    scannedQuantity: updated.scannedQuantity,
  });
  await bumpAccuracy(userId, 'successfulUnits');

  return {
    verdict: 'success',
    item: mapItemView(updated),
    orderProgress,
    orderStatus: order.status,
  };
}

/** Audit-only path when no orderId is supplied (still writes a scanned-items row). */
export async function writeScanAuditOnly(
  userId: string,
  input: Omit<RegisterPickScanInput, 'orderId'> & { orderId?: string },
): Promise<Record<string, unknown>> {
  const barcodeData = String(input.barcodeData || '').trim();
  if (!barcodeData) {
    throw new AppError('Please provide barcodeData', 400, 'VALIDATION_ERROR');
  }

  const doc = await HHDScannedItem.create({
    barcodeData,
    barcodeType: normalizeBarcodeType(input.barcodeType),
    orderId: input.orderId,
    userId,
    deviceId: input.deviceId,
    metadata: capMetadata(input.metadata),
    scannedAt: new Date(),
  });
  emitOpsUpdate('scanner', { orderId: input.orderId, deviceId: input.deviceId });

  return {
    id: String(doc._id),
    barcodeData: doc.barcodeData,
    barcodeType: doc.barcodeType,
    orderId: doc.orderId ?? null,
    deviceId: doc.deviceId ?? null,
    scannedAt: doc.scannedAt,
  };
}
