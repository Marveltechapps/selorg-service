import { shapeRealtimePayload } from './customer-event-payload';

describe('customer realtime payload', () => {
  it('keeps chat fields the web panel needs and still emits one body', () => {
    const body = shapeRealtimePayload('chat:message', {
      messageId: 'dm-1',
      orderId: 'order-1',
      orderIds: ['order-1', 'ORD-1'],
      senderType: 'rider',
      senderId: 'rider-1',
      senderName: 'Rider',
      body: 'At the gate',
      createdAt: new Date('2026-11-05T10:00:00.000Z'),
      userId: 'user-1',
      password: 'do-not-leak',
    });
    expect(body).toMatchObject({
      event: 'chat:message',
      messageId: 'dm-1',
      orderId: 'order-1',
      senderType: 'rider',
      body: 'At the gate',
      createdAt: '2026-11-05T10:00:00.000Z',
      orderIds: ['order-1', 'ORD-1'],
    });
    expect(body.password).toBeUndefined();
  });

  it('does not attach chat fields to lifecycle events', () => {
    const body = shapeRealtimePayload('order:confirmed', {
      orderId: 'order-1',
      status: 'confirmed',
      body: 'not a chat message',
      messageId: 'dm-1',
    });
    expect(body.orderId).toBe('order-1');
    expect(body.status).toBe('confirmed');
    expect(body.messageId).toBeUndefined();
    expect(body.body).toBeUndefined();
  });
});
