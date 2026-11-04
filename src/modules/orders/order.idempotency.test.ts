import { classifyIdempotencyRecord, shortDedupeExpired, shortOrderDedupeKey, SHORT_DEDUPE_WINDOW_MS } from './order.idempotency';

describe('classifyIdempotencyRecord', () => {
  it('replays a finished order and holds a claim that has not finished', () => {
    expect(classifyIdempotencyRecord({ statusCode: 201, response: { id: 'ord-1' } })).toBe('replay');
    expect(classifyIdempotencyRecord({ statusCode: 0, response: null })).toBe('in_progress');
    expect(classifyIdempotencyRecord(null)).toBe('missing');
  });

  it('treats the same cart as one order only inside the double-tap window', () => {
    const body = {
      addressId: 'addr-1',
      paymentMethodType: 'cash' as const,
      items: [
        { productId: 'b', quantity: 1 },
        { productId: 'a', quantity: 2 },
      ],
    };
    const first = shortOrderDedupeKey('user-1', body);
    const reordered = shortOrderDedupeKey('user-1', {
      ...body,
      items: [
        { productId: 'a', quantity: 2 },
        { productId: 'b', quantity: 1 },
      ],
    });
    expect(first).toBe(reordered);
    expect(shortOrderDedupeKey('user-2', body)).not.toBe(first);
    expect(shortOrderDedupeKey('user-1', { ...body, items: [{ productId: 'a', quantity: 3 }] })).not.toBe(first);
    expect(shortDedupeExpired(first!, new Date(Date.now() - 1000))).toBe(false);
    expect(shortDedupeExpired(first!, new Date(Date.now() - SHORT_DEDUPE_WINDOW_MS - 1000))).toBe(true);
    expect(shortDedupeExpired('client-key', new Date(0))).toBe(false);
  });
});
