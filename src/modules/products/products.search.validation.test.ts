import { productSearchQuerySchema, searchSuggestionsQuerySchema } from './products.validation';

describe('productSearchQuerySchema', () => {
  it('rejects single-character q', () => {
    const parsed = productSearchQuerySchema.safeParse({ q: 'a' });
    expect(parsed.success).toBe(false);
  });

  it('rejects empty q', () => {
    const parsed = productSearchQuerySchema.safeParse({ q: '' });
    expect(parsed.success).toBe(false);
  });

  it('rejects missing q', () => {
    const parsed = productSearchQuerySchema.safeParse({});
    expect(parsed.success).toBe(false);
  });

  it('accepts two-character q with defaults', () => {
    const parsed = productSearchQuerySchema.safeParse({ q: 'to' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.q).toBe('to');
      expect(parsed.data.page).toBe(1);
      expect(parsed.data.limit).toBe(20);
    }
  });

  it('accepts longer queries and coerces pagination', () => {
    const parsed = productSearchQuerySchema.safeParse({ q: 'tomato', page: '2', limit: '10' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.page).toBe(2);
      expect(parsed.data.limit).toBe(10);
    }
  });

  it('rejects limit above 50', () => {
    const parsed = productSearchQuerySchema.safeParse({ q: 'tomato', limit: '99' });
    expect(parsed.success).toBe(false);
  });
});

describe('searchSuggestionsQuerySchema', () => {
  it('allows empty q for suggestions', () => {
    const parsed = searchSuggestionsQuerySchema.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.q).toBe('');
  });
});
