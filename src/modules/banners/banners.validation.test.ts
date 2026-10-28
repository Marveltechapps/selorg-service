import { bannerWriteSchema } from './banners.validation';

describe('bannerWriteSchema', () => {
  it('keeps the dashboard banner fields and drops unknown counters', () => {
    const parsed = bannerWriteSchema.safeParse({
      title: 'Mango week',
      imageUrl: 'https://cdn.example/mango.jpg',
      bannerImageUrl: 'https://cdn.example/mango.jpg',
      slot: 'hero',
      isActive: true,
      soldCount: 4,
      deletedAt: '2020-01-01',
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.title).toBe('Mango week');
    expect('soldCount' in parsed.data).toBe(false);
    expect('deletedAt' in parsed.data).toBe(false);
  });

  it('accepts a pause toggle', () => {
    const parsed = bannerWriteSchema.safeParse({ isActive: false });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ isActive: false });
  });
});
