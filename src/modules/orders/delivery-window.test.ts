import {
  RIDER_DELIVERY_WINDOW_MS,
  deliveryDeadlineFromAcceptance,
  deliveryWindowCutoff,
  isDeliveryWindowExpired,
  overdueAcceptedOrderFilter,
} from './delivery-window';

const NOW = new Date('2026-11-11T12:00:00.000Z');
const TWO_HOURS = 2 * 60 * 60 * 1000;

describe('rider delivery window', () => {
  it('is exactly 2 hours', () => {
    expect(RIDER_DELIVERY_WINDOW_MS).toBe(TWO_HOURS);
    const accepted = new Date('2026-11-06T10:42:00.000Z');
    expect(deliveryDeadlineFromAcceptance(accepted).toISOString()).toBe('2026-11-06T12:42:00.000Z');
    expect(deliveryWindowCutoff(NOW).toISOString()).toBe('2026-11-11T10:00:00.000Z');
  });

  it('cancels at exactly 2 hours and not 1ms earlier', () => {
    const accepted = new Date(NOW.getTime() - TWO_HOURS);
    const hold = { riderStage: 'accepted', status: 'getting-packed', deliveryType: 'standard', acceptedAt: accepted };
    expect(isDeliveryWindowExpired(hold, NOW)).toBe(true);
    expect(isDeliveryWindowExpired({ ...hold, acceptedAt: new Date(accepted.getTime() + 1) }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ ...hold, acceptedAt: new Date(accepted.getTime() - 1) }, NOW)).toBe(true);
  });

  it('uses the stored deadline from the acceptance timestamp, including at_store and picked_up', () => {
    const acceptedAt = new Date(NOW.getTime() - 30 * 60 * 1000);
    const deadline = deliveryDeadlineFromAcceptance(acceptedAt);
    for (const riderStage of ['accepted', 'at_store', 'picked_up']) {
      expect(isDeliveryWindowExpired({ riderStage, status: 'on-the-way', acceptedAt, deliveryDeadlineAt: deadline }, NOW)).toBe(false);
      expect(
        isDeliveryWindowExpired(
          { riderStage, status: 'on-the-way', acceptedAt, deliveryDeadlineAt: new Date(NOW.getTime() - 1) },
          NOW,
        ),
      ).toBe(true);
    }
  });

  it('does not expire offers, delivered, cancelled, or bulk orders', () => {
    const acceptedAt = new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000);
    expect(isDeliveryWindowExpired({ riderStage: 'offered', status: 'getting-packed', acceptedAt }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'delivered', acceptedAt }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'cancelled', acceptedAt }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ riderStage: 'delivered', status: 'delivered', acceptedAt }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'getting-packed', deliveryType: 'bulk', acceptedAt }, NOW)).toBe(false);
  });

  it('cleans a week-old accepted order and keeps a fresh one', () => {
    const weekAgo = new Date('2026-11-06T11:12:00.000Z');
    expect(
      isDeliveryWindowExpired(
        { riderStage: 'accepted', status: 'getting-packed', acceptedAt: weekAgo, orderNumber: 'ORD-20261106-00025' } as never,
        NOW,
      ),
    ).toBe(true);
    expect(
      isDeliveryWindowExpired(
        { riderStage: 'accepted', status: 'getting-packed', acceptedAt: new Date(NOW.getTime() - 20 * 60 * 1000) },
        NOW,
      ),
    ).toBe(false);
  });

  it('falls back to assignedAt, then createdAt, only for holds missing an acceptance stamp', () => {
    const old = new Date(NOW.getTime() - TWO_HOURS - 1000);
    const fresh = new Date(NOW.getTime() - 60 * 1000);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'confirmed', assignedAt: old }, NOW)).toBe(true);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'confirmed', createdAt: old }, NOW)).toBe(true);
    expect(isDeliveryWindowExpired({ riderStage: 'accepted', status: 'confirmed', createdAt: fresh }, NOW)).toBe(false);
    expect(isDeliveryWindowExpired({ riderStage: 'offered', status: 'getting-packed', createdAt: old }, NOW)).toBe(false);
    expect(
      isDeliveryWindowExpired({ riderStage: 'accepted', status: 'confirmed', acceptedAt: fresh, assignedAt: old }, NOW),
    ).toBe(false);
  });

  it('builds an overdue query that excludes delivered and bulk orders', () => {
    const filter = overdueAcceptedOrderFilter(NOW) as {
      deliveryType: { $ne: string };
      status: { $nin: string[] };
      riderStage: { $in: string[] };
    };
    expect(filter.deliveryType.$ne).toBe('bulk');
    expect(filter.status.$nin).toEqual(expect.arrayContaining(['delivered', 'cancelled']));
    expect(filter.riderStage.$in).toEqual(expect.arrayContaining(['accepted', 'at_store', 'picked_up']));
    expect(filter.riderStage.$in).not.toContain('offered');
    expect(filter.riderStage.$in).not.toContain('delivered');
  });
});
