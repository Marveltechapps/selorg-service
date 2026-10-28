import { classifyIdempotencyRecord } from './order.idempotency';

describe('classifyIdempotencyRecord', () => {
  it('replays a finished order and holds a claim that has not finished', () => {
    expect(classifyIdempotencyRecord({ statusCode: 201, response: { id: 'ord-1' } })).toBe('replay');
    expect(classifyIdempotencyRecord({ statusCode: 0, response: null })).toBe('in_progress');
    expect(classifyIdempotencyRecord(null)).toBe('missing');
  });
});
