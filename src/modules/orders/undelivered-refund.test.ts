import { undeliveredRefundPlan } from './undelivered-refund';

describe('undelivered delivery refund', () => {
  it('refunds a prepaid order in full, including the delivery charge inside totalBill', () => {
    const plan = undeliveredRefundPlan({
      paymentStatus: 'paid',
      paymentMethod: { methodType: 'upi' },
      totalBill: 141,
      walletDeduction: 0,
    });
    expect(plan).toEqual({ action: 'refund', walletCredit: 0, externalRefund: 141, walletReference: 'cancel' });
  });

  it('returns a wallet payment to the wallet and does not open a gateway refund', () => {
    const plan = undeliveredRefundPlan({
      paymentStatus: 'paid',
      paymentMethod: { methodType: 'wallet' },
      totalBill: 80,
      walletDeduction: 80,
    });
    expect(plan).toEqual({ action: 'refund', walletCredit: 80, externalRefund: 0, walletReference: 'cancel' });
  });

  it('splits a mixed wallet and online payment without double-counting the wallet portion', () => {
    const plan = undeliveredRefundPlan({
      paymentStatus: 'paid',
      paymentMethod: { methodType: 'upi' },
      totalBill: 100,
      walletDeduction: 40,
    });
    expect(plan).toEqual({ action: 'refund', walletCredit: 40, externalRefund: 60, walletReference: 'cancel-wallet' });
  });

  it('does not refund cash on delivery or an unpaid order', () => {
    expect(
      undeliveredRefundPlan({ paymentStatus: 'cod_pending', paymentMethod: { methodType: 'cash' }, totalBill: 41 }),
    ).toEqual({ action: 'none', reason: 'cod' });
    expect(
      undeliveredRefundPlan({ paymentStatus: 'pending', paymentMethod: { methodType: 'upi' }, totalBill: 41 }),
    ).toEqual({ action: 'none', reason: 'not_paid' });
  });

  it('does not refund twice when settlement already finished', () => {
    expect(
      undeliveredRefundPlan({
        paymentStatus: 'paid',
        paymentMethod: { methodType: 'upi' },
        totalBill: 141,
        refundStatus: 'processed',
        refundId: 'ref-1',
      }),
    ).toEqual({ action: 'none', reason: 'already_settled' });
    expect(
      undeliveredRefundPlan({
        paymentStatus: 'paid',
        paymentMethod: { methodType: 'wallet' },
        totalBill: 80,
        walletDeduction: 80,
        walletRefundedAt: new Date(),
      }),
    ).toEqual({ action: 'none', reason: 'nothing_due' });
  });
});
