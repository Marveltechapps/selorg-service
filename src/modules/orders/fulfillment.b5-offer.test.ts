/**
 * Phase 14 B5 — skip duplicate rider offer broadcast when a valid offer is live.
 */
import { shouldSkipDuplicateRiderOffer } from './fulfillment.service';

describe('B5 shouldSkipDuplicateRiderOffer', () => {
  const now = Date.parse('2026-11-02T10:00:00.000Z');

  it('skips when riderStage=offered and offerExpiresAt is in the future', () => {
    expect(
      shouldSkipDuplicateRiderOffer(
        { riderStage: 'offered', offerExpiresAt: new Date(now + 60_000) },
        now,
      ),
    ).toBe(true);
  });

  it('does not suppress when offer TTL already expired', () => {
    expect(
      shouldSkipDuplicateRiderOffer(
        { riderStage: 'offered', offerExpiresAt: new Date(now - 1) },
        now,
      ),
    ).toBe(false);
  });

  it('does not suppress when offerExpiresAt missing', () => {
    expect(shouldSkipDuplicateRiderOffer({ riderStage: 'offered', offerExpiresAt: null }, now)).toBe(
      false,
    );
  });

  it('does not suppress accepted / null / other stages (acceptance path unchanged)', () => {
    expect(
      shouldSkipDuplicateRiderOffer(
        { riderStage: 'accepted', offerExpiresAt: new Date(now + 60_000) },
        now,
      ),
    ).toBe(false);
    expect(
      shouldSkipDuplicateRiderOffer(
        { riderStage: null, offerExpiresAt: new Date(now + 60_000) },
        now,
      ),
    ).toBe(false);
    expect(
      shouldSkipDuplicateRiderOffer(
        { riderStage: 'picked_up', offerExpiresAt: new Date(now + 60_000) },
        now,
      ),
    ).toBe(false);
  });
});
