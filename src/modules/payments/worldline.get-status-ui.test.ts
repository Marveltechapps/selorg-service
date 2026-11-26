/**
 * Pure presentation rules used by getStatus for multi-attempt card payments.
 * Keep mobile / web / admin aligned: order paid OR any verified capture ⇒ PAID.
 */

function pickPaymentForStatus<T extends { status?: string; verificationError?: string; attemptNo?: number }>(
  payments: T[],
): T | undefined {
  const success = payments.find(p => p.status === 'success' && (p.verificationError || 'none') === 'none');
  return success || payments[0];
}

function resolveUiState(input: {
  orderPaymentStatus?: string;
  payment?: { status?: string; verificationError?: string } | null;
}): string {
  const orderPaid = input.orderPaymentStatus === 'paid';
  const capture =
    !!input.payment &&
    input.payment.status === 'success' &&
    (input.payment.verificationError || 'none') === 'none';
  if (orderPaid || capture) return 'PAID';
  if (!input.payment) return 'WAITING_FOR_PAYMENT';
  if (input.payment.status === 'pending') return 'PENDING_VERIFICATION';
  if (input.payment.status === 'cancelled') return 'RETRY_AVAILABLE';
  if (input.payment.status === 'failed') return 'FAILED';
  return 'WAITING_FOR_PAYMENT';
}

describe('getStatus UI for card multi-attempt', () => {
  it('prefers an older verified success over a newer cancelled retry', () => {
    const payments = [
      { attemptNo: 2, status: 'cancelled', verificationError: 'none' },
      { attemptNo: 1, status: 'success', verificationError: 'none' },
    ];
    expect(pickPaymentForStatus(payments)?.attemptNo).toBe(1);
    expect(
      resolveUiState({
        orderPaymentStatus: 'paid',
        payment: pickPaymentForStatus(payments),
      }),
    ).toBe('PAID');
  });

  it('forces PAID when the order row is paid even if latest attempt looks cancelled', () => {
    expect(
      resolveUiState({
        orderPaymentStatus: 'paid',
        payment: { status: 'cancelled', verificationError: 'none' },
      }),
    ).toBe('PAID');
  });

  it('stays pending when neither order nor capture is confirmed', () => {
    expect(
      resolveUiState({
        orderPaymentStatus: 'pending',
        payment: { status: 'pending', verificationError: 'none' },
      }),
    ).toBe('PENDING_VERIFICATION');
  });
});
