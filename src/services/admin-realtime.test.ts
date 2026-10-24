import { dashboardMayFollowOrder, roomsFor, type RealtimeIdentity } from './admin-realtime';
import type { AdminScope } from '../types/express';

function scope(partial: Partial<AdminScope> & Pick<AdminScope, 'mode'>): AdminScope {
  return {
    types: [],
    warehouseKeys: [],
    storeIds: [],
    primary: null,
    ...partial,
  };
}

function identity(partial: Partial<RealtimeIdentity> & Pick<RealtimeIdentity, 'permissions' | 'scope'>): RealtimeIdentity {
  return {
    userId: 'user-1',
    role: 'admin',
    locationKeys: [],
    ...partial,
  };
}

describe('dashboard socket rooms', () => {
  it('keeps a store manager on their own store and off support and rider GPS', () => {
    const rooms = roomsFor(
      identity({
        permissions: ['dashboard.view', 'orders.view', 'ds-orders.view'],
        scope: scope({ mode: 'location', types: ['darkstore'], storeIds: ['DS-Adyar-01'] }),
        locationKeys: ['ds-adyar-01'],
      }),
    );
    expect(rooms).toContain('admin-user:user-1');
    expect(rooms).toContain('admin:orders:store:ds-adyar-01');
    expect(rooms).toContain('admin:ops:refresh');
    expect(rooms).not.toContain('admin:support');
    expect(rooms).not.toContain('admin:riders');
    expect(rooms).not.toContain('admin:orders');
  });

  it('gives a network finance user orders and finance, not chats or rider GPS', () => {
    const rooms = roomsFor(
      identity({
        permissions: ['dashboard.view', 'orders.view', 'payments.view', 'returns.view'],
        scope: scope({ mode: 'global' }),
      }),
    );
    expect(rooms).toEqual(expect.arrayContaining(['admin:orders', 'admin:ops', 'admin:finance']));
    expect(rooms).not.toContain('admin:support');
    expect(rooms).not.toContain('admin:riders');
    expect(rooms).not.toContain('admin:ops:refresh');
  });

  it('keeps a warehouse user off customer chat and other stores', () => {
    const rooms = roomsFor(
      identity({
        permissions: ['wh.view', 'wh-inv.view'],
        scope: scope({ mode: 'location', types: ['warehouse'], warehouseKeys: ['WH-Central'] }),
        locationKeys: ['wh-central'],
      }),
    );
    expect(rooms).toContain('admin:warehouse:warehouse:wh-central');
    expect(rooms).not.toContain('admin:support');
    expect(rooms).not.toContain('admin:riders');
    expect(rooms).not.toContain('admin:orders');
  });

  it('lets a dashboard user follow an order only inside their scope', () => {
    const manager = identity({
      permissions: ['orders.view'],
      scope: scope({ mode: 'location', types: ['darkstore'], storeIds: ['DS-Adyar-01'] }),
      locationKeys: ['ds-adyar-01', '507f1f77bcf86cd799439011'],
    });
    expect(dashboardMayFollowOrder(manager, { offerHubKey: 'DS-Adyar-01' })).toBe(true);
    expect(dashboardMayFollowOrder(manager, { offerHubKey: 'DS-Other' })).toBe(false);
    const finance = identity({
      permissions: ['orders.view'],
      scope: scope({ mode: 'global' }),
    });
    expect(dashboardMayFollowOrder(finance, { offerHubKey: 'DS-Other' })).toBe(true);
    const warehouse = identity({
      permissions: ['wh.view'],
      scope: scope({ mode: 'location', types: ['warehouse'], warehouseKeys: ['WH-Central'] }),
      locationKeys: ['wh-central'],
    });
    expect(dashboardMayFollowOrder(warehouse, { offerHubKey: 'DS-Adyar-01' })).toBe(false);
  });
});
