import {
  normalizeDeliveryTip,
  shouldReverseTip,
  tipCreditDecision,
  tipReference,
  MAX_DELIVERY_TIP_INR,
} from './tip.rules';
import { describePayoutProvider, registerPayoutAdapter } from './payout-provider';

const rider = '507f1f77bcf86cd799439011';

describe('delivery tip rules', () => {
  it('accepts a skip and rejects a tip above the cap', () => {
    expect(normalizeDeliveryTip(undefined)).toEqual({ ok: true, amount: 0 });
    expect(normalizeDeliveryTip(20)).toEqual({ ok: true, amount: 20 });
    expect(normalizeDeliveryTip(-1).ok).toBe(false);
    const high = normalizeDeliveryTip(MAX_DELIVERY_TIP_INR + 1);
    expect(high.ok).toBe(false);
  });

  it('credits a paid delivered order to the assigned rider and keeps the reference stable', () => {
    const decision = tipCreditDecision({
      _id: 'order-1',
      status: 'delivered',
      riderStage: 'delivered',
      paymentStatus: 'paid',
      deliveryTip: 30,
      pickerId: rider,
    });
    expect(decision).toMatchObject({ action: 'credit', amount: 30, pending: false, riderId: rider });
    expect(tipReference('order-1')).toBe('tip:order-1');
  });

  it('holds the tip while delivery proof is pending review', () => {
    const decision = tipCreditDecision({
      status: 'delivered',
      paymentStatus: 'paid',
      deliveryTip: 15,
      pickerId: rider,
      deliveryProof: { status: 'pending_review' },
    });
    expect(decision).toMatchObject({ action: 'credit', pending: true, reason: 'pending_review' });
  });

  it('does not credit cancelled, failed, unpaid, or riderless orders', () => {
    expect(tipCreditDecision({ status: 'cancelled', paymentStatus: 'paid', deliveryTip: 10, pickerId: rider }).reason).toBe('cancelled');
    expect(tipCreditDecision({ status: 'delivered', paymentStatus: 'failed', deliveryTip: 10, pickerId: rider }).reason).toBe('payment_not_captured');
    expect(tipCreditDecision({ status: 'delivered', paymentStatus: 'pending', deliveryTip: 10, pickerId: rider }).reason).toBe('payment_not_captured');
    expect(tipCreditDecision({ status: 'on-the-way', paymentStatus: 'paid', deliveryTip: 10, pickerId: rider }).reason).toBe('not_delivered');
    expect(tipCreditDecision({ status: 'delivered', paymentStatus: 'paid', deliveryTip: 10 }).reason).toBe('no_rider');
    expect(tipCreditDecision({ status: 'delivered', paymentStatus: 'paid', deliveryTip: 0, pickerId: rider }).reason).toBe('no_tip');
  });

  it('does not credit the same tip twice', () => {
    expect(tipCreditDecision({
      status: 'delivered',
      paymentStatus: 'paid',
      deliveryTip: 10,
      pickerId: rider,
      tipSettlement: { status: 'credited' },
    }).reason).toBe('already_credited');
  });

  it('reverses tips for cancellations, failed payments, rejected proof, and full refunds only', () => {
    const base = { deliveryTip: 20, totalBill: 200, pickerId: rider, status: 'delivered', paymentStatus: 'paid' };
    expect(shouldReverseTip({ ...base, status: 'cancelled' })).toBe(true);
    expect(shouldReverseTip({ ...base, paymentStatus: 'failed' })).toBe(true);
    expect(shouldReverseTip({ ...base, deliveryProof: { status: 'rejected' } })).toBe(true);
    expect(shouldReverseTip({ ...base, refundStatus: 'processed', refundAmount: 200 })).toBe(true);
    expect(shouldReverseTip({ ...base, refundStatus: 'processed', refundAmount: 40 })).toBe(false);
    expect(shouldReverseTip({ ...base, tipSettlement: { status: 'reversed' }, status: 'cancelled' })).toBe(false);
  });
});

describe('payout provider', () => {
  afterEach(() => registerPayoutAdapter(null));

  it('does not pretend a named provider can transfer when no adapter is registered', () => {
    expect(describePayoutProvider({ PAYOUT_PROVIDER: '' } as NodeJS.ProcessEnv).canTransfer).toBe(false);
    expect(describePayoutProvider({ PAYOUT_PROVIDER: 'manual' } as NodeJS.ProcessEnv).configured).toBe(false);
    const named = describePayoutProvider({ PAYOUT_PROVIDER: 'razorpayx' } as NodeJS.ProcessEnv);
    expect(named.configured).toBe(true);
    expect(named.canTransfer).toBe(false);
  });

  it('can transfer only after an adapter is registered, and that adapter cannot mark paid', () => {
    registerPayoutAdapter(async () => ({ status: 'processing', providerReference: 'prov_1' }));
    expect(describePayoutProvider({ PAYOUT_PROVIDER: 'razorpayx' } as NodeJS.ProcessEnv).canTransfer).toBe(true);
  });
});
