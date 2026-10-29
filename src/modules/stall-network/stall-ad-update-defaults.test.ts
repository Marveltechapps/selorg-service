/**
 * Ad update must not inject budget: 0 when the client omits budget (Zod 4).
 */
import { createAdSchema, updateAdSchema } from './stall-network.validation';

const AREA = '6ac5225a0e0054b02ad3764b';

const baseAd = {
  title: 'Monsoon hero',
  type: 'banner' as const,
  campaign: 'Monsoon',
  scope: 'stalls' as const,
  stallIds: [AREA],
  startDate: '2026-10-10',
  endDate: '2026-10-20',
};

describe('ad update schemas — budget not defaulted', () => {
  it('create still defaults budget to 0 when omitted', () => {
    const parsed = createAdSchema.parse(baseAd);
    expect(parsed.budget).toBe(0);
  });

  it('create preserves an explicit budget', () => {
    const parsed = createAdSchema.parse({ ...baseAd, budget: 25000 });
    expect(parsed.budget).toBe(25000);
  });

  it('title-only update yields no budget key', () => {
    const parsed = updateAdSchema.parse({ title: 'Updated title' });
    expect(parsed).toEqual({ title: 'Updated title' });
    expect(parsed).not.toHaveProperty('budget');
  });

  it('date-only update yields no budget key', () => {
    const parsed = updateAdSchema.parse({ startDate: '2026-10-11', endDate: '2026-10-25' });
    expect(parsed).not.toHaveProperty('budget');
    expect(parsed.startDate).toBe('2026-10-11');
  });

  it('explicit budget on update is preserved', () => {
    const parsed = updateAdSchema.parse({ budget: 15000 });
    expect(parsed.budget).toBe(15000);
  });
});
