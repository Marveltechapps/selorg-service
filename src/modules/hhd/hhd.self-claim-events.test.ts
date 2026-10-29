/**
 * NEW-01: self-claim emits assignment:assigned without an inbox notification.
 */
const emits: Array<{ userId: string; event: string; body: Record<string, unknown> }> = [];
const creates: unknown[] = [];

jest.mock('../../realtime/orderRealtime', () => ({
  orderRealtime: {
    notifyHhdUser: (userId: string, event: string, body: Record<string, unknown>) => {
      emits.push({ userId: String(userId), event, body });
    },
  },
}));

jest.mock('./hhd.models', () => ({
  HHDNotification: {
    create: jest.fn(async (doc: unknown) => {
      creates.push(doc);
      return { _id: 'n1', ...(doc as object), createdAt: new Date() };
    }),
  },
}));

import { emitHhdAssignmentEvent } from './hhd.notification.service';
import { HHDNotification } from './hhd.models';

describe('NEW-01 self-claim assignment emit', () => {
  const userId = '507f1f77bcf86cd799439011';

  beforeEach(() => {
    emits.length = 0;
    creates.length = 0;
    (HHDNotification.create as jest.Mock).mockClear();
  });

  it('claim path emit creates no HHDNotification and one assignment:assigned', () => {
    emitHhdAssignmentEvent(userId, 'assigned', { orderId: 'ORD-CLAIM-1', status: 'assigned' });
    expect(creates).toHaveLength(0);
    expect(HHDNotification.create).not.toHaveBeenCalled();
    expect(emits).toHaveLength(1);
    expect(emits[0]?.userId).toBe(userId);
    expect(emits[0]?.event).toBe('assignment:assigned');
    expect(emits[0]?.body.orderId).toBe('ORD-CLAIM-1');
  });
});