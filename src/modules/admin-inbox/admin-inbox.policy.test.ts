import { defaultPermissionsFor, hasAnyGrant, type RoleKey } from '../../config/rbac';
import { eventDef, eventTypeList } from './admin-inbox.catalog';
import {
  actionUrlFor,
  buildIdempotencyKey,
  categoryMuted,
  listFilter,
  selectRecipients,
  type RecipientCandidate,
} from './admin-inbox.policy';
import type { AdminScope } from '../../types/express';
import type { OpsEventInput } from './admin-inbox.types';

const globalScope: AdminScope = { mode: 'global', types: [], warehouseKeys: [], storeIds: [], primary: null };

function person(partial: Partial<RecipientCandidate> & Pick<RecipientCandidate, 'userId' | 'roleKey'>): RecipientCandidate {
  const key = partial.roleKey!;
  return {
    email: `${partial.userId}@selorg.test`,
    name: partial.userId,
    role: key,
    permissions: defaultPermissionsFor(key as RoleKey),
    scope: globalScope,
    stallIds: [],
    zoneIds: [],
    ...partial,
  };
}

const store = (id: string): AdminScope => ({
  mode: 'location',
  types: ['darkstore'],
  warehouseKeys: [],
  storeIds: [id],
  primary: { type: 'darkstore', key: id },
});

const warehouse = (id: string): AdminScope => ({
  mode: 'location',
  types: ['warehouse'],
  warehouseKeys: [id],
  storeIds: [],
  primary: { type: 'warehouse', key: id },
});

const team = [
  person({ userId: 'super', roleKey: 'super_admin' }),
  person({ userId: 'ops', roleKey: 'operations_admin' }),
  person({ userId: 'finance', roleKey: 'finance_admin' }),
  person({ userId: 'support', roleKey: 'customer_support' }),
  person({ userId: 'catalog', roleKey: 'catalog_manager' }),
  person({ userId: 'rider', roleKey: 'rider_manager' }),
  person({ userId: 'ds-a', roleKey: 'dark_store_manager', scope: store('store-a') }),
  person({ userId: 'ds-b', roleKey: 'dark_store_manager', scope: store('store-b') }),
  person({ userId: 'wh-a', roleKey: 'warehouse_manager', scope: warehouse('wh-a') }),
  person({ userId: 'stall-1', roleKey: 'stall_manager', scope: store('store-a'), stallIds: ['stall-1'] }),
  person({ userId: 'zone-a', roleKey: 'rider_manager', zoneIds: ['zone-a'] }),
];

function ids(event: OpsEventInput): string[] {
  const def = eventDef(event.eventType);
  if (!def) throw new Error(`missing ${event.eventType}`);
  return selectRecipients(team, event, def).map((row) => row.userId).sort();
}

describe('admin inbox recipient policy', () => {
  it('covers the operational event catalog', () => {
    expect(eventTypeList().length).toBeGreaterThan(150);
    expect(eventDef('ORDER_CREATED')?.modules).toEqual(expect.arrayContaining(['orders']));
  });

  it('routes a new order to order roles in that store only', () => {
    const got = ids({ eventType: 'ORDER_CREATED', sourceService: 'test', entityId: 'o1', orderId: 'o1', storeId: 'store-a', orderNumber: 'SEL1' });
    expect(got).toEqual(expect.arrayContaining(['super', 'ops', 'ds-a', 'finance', 'support', 'rider']));
    expect(got).not.toContain('ds-b');
    expect(got).not.toContain('catalog');
    expect(got).not.toContain('wh-a');
    expect(got).not.toContain('stall-1');
  });

  it('matches the store manager when the order id differs from the assigned store code', () => {
    const got = ids({
      eventType: 'ORDER_CREATED',
      sourceService: 'test',
      entityId: 'o3',
      orderId: 'o3',
      storeId: '6ab6a2ea31195c4fb2c6c940',
      metadata: { hubKey: 'store-a' },
    });
    expect(got).toContain('ds-a');
    expect(got).not.toContain('ds-b');
    expect(got).not.toContain('wh-a');
  });

  it('does not give store B a store A order', () => {
    const got = ids({ eventType: 'ORDER_CREATED', sourceService: 'test', entityId: 'o2', storeId: 'store-b' });
    expect(got).toContain('ds-b');
    expect(got).not.toContain('ds-a');
  });

  it('sends payment events to finance and not to pickers or another store', () => {
    const got = ids({ eventType: 'PAYMENT_FAILED', sourceService: 'test', entityId: 'pay-1', orderId: 'o1', storeId: 'store-a' });
    expect(got).toEqual(expect.arrayContaining(['super', 'finance', 'ops']));
    expect(got).not.toContain('ds-a');
    expect(got).not.toContain('catalog');
    expect(got).not.toContain('stall-1');
    expect(hasAnyGrant(defaultPermissionsFor('finance_admin'), eventDef('PRODUCT_SCAN_SUCCESS')!.modules, 'view')).toBe(false);
  });

  it('sends picker scans to the dark store and not to finance', () => {
    const got = ids({ eventType: 'PRODUCT_SCAN_SUCCESS', sourceService: 'test', entityId: 'item-1', orderId: 'o1', storeId: 'store-a' });
    expect(got).toEqual(expect.arrayContaining(['super', 'ops', 'ds-a']));
    expect(got).not.toContain('finance');
    expect(got).not.toContain('ds-b');
    expect(got).not.toContain('support');
  });

  it('sends rider acceptance to the rider manager and the store', () => {
    const got = ids({ eventType: 'RIDER_ACCEPTED_ORDER', sourceService: 'test', entityId: 'o1', orderId: 'o1', storeId: 'store-a' });
    expect(got).toEqual(expect.arrayContaining(['super', 'ops', 'rider', 'ds-a']));
    expect(got).not.toContain('finance');
    expect(got).not.toContain('ds-b');
  });

  it('sends complaints to support and catalog events to catalog', () => {
    expect(ids({ eventType: 'TICKET_CREATED', sourceService: 'test', entityId: 't1' })).toEqual(expect.arrayContaining(['super', 'ops', 'support']));
    expect(ids({ eventType: 'TICKET_CREATED', sourceService: 'test', entityId: 't1' })).not.toContain('finance');
    expect(ids({ eventType: 'PRODUCT_CREATED', sourceService: 'test', entityId: 'p1' })).toEqual(expect.arrayContaining(['super', 'catalog']));
    expect(ids({ eventType: 'PRODUCT_CREATED', sourceService: 'test', entityId: 'p1' })).not.toContain('ops');
  });

  it('sends warehouse stock only to that warehouse', () => {
    const got = ids({ eventType: 'LOW_STOCK', sourceService: 'test', entityId: 'sku-1', warehouseId: 'wh-a' });
    expect(got).toEqual(expect.arrayContaining(['super', 'ops', 'wh-a']));
    expect(got).not.toContain('ds-a');
    expect(got).not.toContain('finance');
  });

  it('sends stall orders to that stall manager and not another stall', () => {
    const own = ids({ eventType: 'STALL_ORDER_CREATED', sourceService: 'test', entityId: 'so-1', stallId: 'stall-1' });
    expect(own).toEqual(expect.arrayContaining(['super', 'ops', 'stall-1']));
    expect(own).not.toContain('finance');
    const other = ids({ eventType: 'STALL_ORDER_CREATED', sourceService: 'test', entityId: 'so-2', stallId: 'stall-2' });
    expect(other).not.toContain('stall-1');
  });

  it('sends stall earnings to finance and the stall', () => {
    const got = ids({ eventType: 'STALL_EARNINGS', sourceService: 'test', entityId: 'earn-1', stallId: 'stall-1' });
    expect(got).toEqual(expect.arrayContaining(['super', 'finance', 'stall-1']));
  });

  it('keeps zone B out of a zone A manager inbox', () => {
    const got = ids({ eventType: 'RIDER_DELAYED', sourceService: 'test', entityId: 'o9', zoneId: 'zone-b', storeId: 'store-a' });
    expect(got).not.toContain('zone-a');
    const own = ids({ eventType: 'RIDER_DELAYED', sourceService: 'test', entityId: 'o9', zoneId: 'zone-a', storeId: 'store-a' });
    expect(own).toContain('zone-a');
  });

  it('gives super admin every permitted event and keeps security off other roles', () => {
    const login = ids({ eventType: 'LOGIN_FAILED_MULTIPLE', sourceService: 'test', entityId: 'finance', subjectUserId: 'finance', subjectEmail: 'finance@selorg.test' });
    expect(login).toEqual(expect.arrayContaining(['super', 'finance', 'ops']));
    expect(login).not.toContain('ds-a');
    expect(login).not.toContain('catalog');
  });

  it('collapses duplicate and flapping events', () => {
    const first = buildIdempotencyKey({ eventType: 'ORDER_CREATED', entityId: 'o1', recipientUserId: 'super' });
    const second = buildIdempotencyKey({ eventType: 'ORDER_CREATED', entityId: 'o1', recipientUserId: 'super' });
    expect(first).toBe(second);
    const other = buildIdempotencyKey({ eventType: 'ORDER_CREATED', entityId: 'o1', recipientUserId: 'ops' });
    expect(other).not.toBe(first);
    const flapA = buildIdempotencyKey({ eventType: 'RIDER_OFFLINE', entityId: 'r1', recipientUserId: 'rider', debounceMs: 600000, now: 1_000_000 });
    const flapB = buildIdempotencyKey({ eventType: 'RIDER_OFFLINE', entityId: 'r1', recipientUserId: 'rider', debounceMs: 600000, now: 1_100_000 });
    const flapC = buildIdempotencyKey({ eventType: 'RIDER_OFFLINE', entityId: 'r1', recipientUserId: 'rider', debounceMs: 600000, now: 1_700_000 });
    expect(flapA).toBe(flapB);
    expect(flapC).not.toBe(flapA);
  });

  it('cannot mute critical or security, and can mute a normal category', () => {
    const payment = eventDef('PAYMENT_FAILED')!;
    const stuck = eventDef('ORDER_STUCK_SLA')!;
    const login = eventDef('LOGIN_SUCCESS')!;
    const prefs = { toast: true, sound: false, email: false, sms: false, push: false, whatsapp: false, categories: { payments: false, security: false } };
    expect(categoryMuted(prefs, payment)).toBe(true);
    expect(categoryMuted(prefs, stuck)).toBe(false);
    expect(categoryMuted(prefs, login)).toBe(false);
  });

  it('builds a user-scoped filter and an action link the role can open', () => {
    const filter = listFilter('super', { status: 'unread', q: 'SEL1', category: 'orders' });
    expect(filter.recipientUserId).toBe('super');
    expect(filter.isRead).toBe(false);
    expect(filter.searchText).toEqual({ $regex: 'SEL1', $options: 'i' });
    const stall = team.find((row) => row.userId === 'stall-1')!;
    const def = eventDef('STALL_ORDER_CREATED')!;
    expect(actionUrlFor(stall, def, { eventType: def.eventType, sourceService: 'test', entityId: 'so-1' })).toBe('/stall-home');
    const finance = team.find((row) => row.userId === 'finance')!;
    expect(actionUrlFor(finance, eventDef('PAYMENT_FAILED')!, { eventType: 'PAYMENT_FAILED', sourceService: 'test', entityId: 'o1', orderId: 'o1' })).toBe('/orders/o1');
  });
});
