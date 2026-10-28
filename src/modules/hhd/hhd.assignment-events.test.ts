/**
 * PHI-01: assignment lifecycle events reach only the intended HSD user room.
 */
const emits: Array<{ userId: string; event: string; body: Record<string, unknown> }> = [];

jest.mock('../../realtime/orderRealtime', () => ({
  orderRealtime: {
    notifyHhdUser: (userId: string, event: string, body: Record<string, unknown>) => {
      emits.push({ userId: String(userId), event, body });
    },
  },
}));

jest.mock('./hhd.models', () => ({
  HHDNotification: { create: jest.fn(async (doc: Record<string, unknown>) => ({ _id: 'n1', ...doc, createdAt: new Date() })) },
}));

import { emitHhdAssignmentEvent, notifyHhdOrderAssignment } from './hhd.notification.service';

describe('PHI-01 HSD assignment realtime events', () => {
  const userA = '507f1f77bcf86cd799439011';
  const userB = '507f1f77bcf86cd799439012';
  const stranger = '507f1f77bcf86cd799439099';

  beforeEach(() => {
    emits.length = 0;
  });

  it('emits assignment:assigned to the assignee exactly once on notifyHhdOrderAssignment', async () => {
    await notifyHhdOrderAssignment('ORD-1', userA);
    const assigned = emits.filter((e) => e.event === 'assignment:assigned');
    expect(assigned).toHaveLength(1);
    expect(assigned[0]?.userId).toBe(userA);
    expect(assigned[0]?.body.orderId).toBe('ORD-1');
    expect(emits.some((e) => e.userId === stranger)).toBe(false);
  });

  it('emits assignment:released to the previous owner on reassignment', async () => {
    await notifyHhdOrderAssignment('ORD-2', userA, userB);
    expect(emits.filter((e) => e.event === 'assignment:assigned' && e.userId === userA)).toHaveLength(1);
    expect(emits.filter((e) => e.event === 'assignment:released' && e.userId === userB)).toHaveLength(1);
    expect(emits.some((e) => e.userId === stranger)).toBe(false);
  });

  it('does not emit when user id is invalid', () => {
    emitHhdAssignmentEvent('not-an-id', 'expired', { orderId: 'ORD-3' });
    expect(emits).toHaveLength(0);
  });

  it('does not emit when orderId is missing', () => {
    emitHhdAssignmentEvent(userA, 'cancelled', { orderId: '' });
    expect(emits).toHaveLength(0);
  });

  it('emitHhdAssignmentEvent targets a single user with the correct event name', () => {
    emitHhdAssignmentEvent(userA, 'expired', { orderId: 'ORD-4', reason: 'stale' });
    emitHhdAssignmentEvent(userA, 'released', { orderId: 'ORD-5', reason: 'off-shift' });
    emitHhdAssignmentEvent(userA, 'cancelled', { orderId: 'ORD-6' });
    expect(emits.map((e) => e.event)).toEqual([
      'assignment:expired',
      'assignment:released',
      'assignment:cancelled',
    ]);
    expect(emits.every((e) => e.userId === userA)).toBe(true);
  });
});
