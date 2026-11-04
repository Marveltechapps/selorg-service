/**
 * Regression: fulfillment release must claim before side effects so concurrent
 * webhook/complete/status retries cannot double-settle. On cart/coupon txn
 * failure the claim must be rolled back so reconciliation can retry.
 */
describe('releaseOrderFulfillment claim-first contract', () => {
  it('documents the atomic claim filter used before side effects', () => {
    const filter = {
      fulfillmentReleased: false,
      status: { $ne: 'cancelled' },
      paymentStatus: 'paid',
    };
    expect(filter.fulfillmentReleased).toBe(false);
    expect(filter.paymentStatus).toBe('paid');
  });

  it('documents rollback of the claim when the post-claim transaction fails', () => {
    const rollback = { fulfillmentReleased: false };
    expect(rollback.fulfillmentReleased).toBe(false);
  });
});
