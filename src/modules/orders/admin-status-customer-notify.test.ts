import { emitAdminStatusToCustomer, type AdminStatusRealtimeDeps } from './admin-status-customer-notify';
import { EVENT_TYPES } from '../../events/eventTypes';

describe('emitAdminStatusToCustomer (REG-03)', () => {
  function deps(): AdminStatusRealtimeDeps & {
    customerCalls: unknown[][];
    hhdCalls: unknown[][];
    riderCalls: unknown[][];
    inboxCalls: unknown[];
  } {
    const customerCalls: unknown[][] = [];
    const hhdCalls: unknown[][] = [];
    const riderCalls: unknown[][] = [];
    const inboxCalls: unknown[] = [];
    return {
      customerCalls,
      hhdCalls,
      riderCalls,
      inboxCalls,
      notifyCustomer: ((...args: unknown[]) => {
        customerCalls.push(args);
      }) as AdminStatusRealtimeDeps['notifyCustomer'],
      notifyHhdHub: ((...args: unknown[]) => {
        hhdCalls.push(args);
      }) as AdminStatusRealtimeDeps['notifyHhdHub'],
      notifyRiders: ((...args: unknown[]) => {
        riderCalls.push(args);
      }) as AdminStatusRealtimeDeps['notifyRiders'],
      notifyAdminInbox: (payload: unknown) => {
        inboxCalls.push(payload);
      },
    };
  }

  it('emits exactly one customer event and nothing to HHD, rider hub, or admin inbox', () => {
    const d = deps();
    emitAdminStatusToCustomer(
      { _id: 'order-1', orderNumber: 'SO-1', userId: 'user-9' },
      'confirmed',
      d,
    );

    expect(d.customerCalls).toHaveLength(1);
    expect(d.customerCalls[0][0]).toBe('user-9');
    expect(d.customerCalls[0][1]).toBe(EVENT_TYPES.ORDER_CONFIRMED);
    expect(d.customerCalls[0][2]).toEqual({
      orderId: 'order-1',
      orderNumber: 'SO-1',
      userId: 'user-9',
      status: 'confirmed',
    });
    expect(d.hhdCalls).toHaveLength(0);
    expect(d.riderCalls).toHaveLength(0);
    expect(d.inboxCalls).toHaveLength(0);
  });

  it('skips cancelled (no customer tracking emit from this helper)', () => {
    const d = deps();
    emitAdminStatusToCustomer({ _id: 'order-1', userId: 'user-9' }, 'cancelled', d);
    expect(d.customerCalls).toHaveLength(0);
    expect(d.hhdCalls).toHaveLength(0);
    expect(d.riderCalls).toHaveLength(0);
    expect(d.inboxCalls).toHaveLength(0);
  });
});
