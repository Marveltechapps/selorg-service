import { Order } from './order.model';
import { inferInstrumentFieldsFromWorldline } from './paymentMethodDisplay';

export type MarkOrderPaidOutcome = 'paid' | 'already_paid' | 'cancelled' | 'missing';

/**
 * Conditionally mark an order paid. Never use a stale in-memory Order.save() —
 * a concurrent void/cancel can release inventory while a snapshot still looks pending.
 */
export async function markOrderPaidAtomically(
  orderId: string,
  worldlinePayment: Record<string, unknown> = {},
): Promise<MarkOrderPaidOutcome> {
  const fields = inferInstrumentFieldsFromWorldline(worldlinePayment);
  const setFields: Record<string, unknown> = { paymentStatus: 'paid' };
  if (fields.instrument) setFields['paymentMethod.instrument'] = fields.instrument;
  if (fields.displayLabel) setFields['paymentMethod.displayLabel'] = fields.displayLabel;
  if (fields.paymentMode) setFields['paymentMethod.paymentMode'] = fields.paymentMode;
  // Mobile used to create online orders as methodType "upi" even for cards.
  // Persist the real instrument so Admin Payments shows Card vs UPI correctly.
  if (fields.methodType) setFields['paymentMethod.methodType'] = fields.methodType;

  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: { $ne: 'cancelled' }, paymentStatus: { $ne: 'paid' } },
    { $set: setFields },
    { new: true },
  );
  if (updated) return 'paid';

  const current = await Order.findById(orderId).select('status paymentStatus').lean<{ status?: string; paymentStatus?: string } | null>();
  if (!current) return 'missing';
  if (current.status === 'cancelled') return 'cancelled';
  if (current.paymentStatus === 'paid') return 'already_paid';
  return 'missing';
}
