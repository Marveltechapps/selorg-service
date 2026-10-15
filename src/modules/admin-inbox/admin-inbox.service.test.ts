import { publishOpsNotification, getInboxItem, archiveInboxItem } from './admin-inbox.service';
import { loadRecipientCandidates } from './admin-inbox.recipients';
import { AdminNotificationPreference, AdminOpsNotification } from './admin-inbox.model';
import type { RecipientCandidate } from './admin-inbox.policy';
import { defaultPermissionsFor } from '../../config/rbac';

jest.mock('./admin-inbox.recipients', () => ({
  loadRecipientCandidates: jest.fn(),
}));

jest.mock('./admin-inbox.model', () => ({
  AdminOpsNotification: {
    create: jest.fn(),
    updateOne: jest.fn(async () => ({ matchedCount: 1 })),
    countDocuments: jest.fn(async () => 1),
    deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    findOne: jest.fn(),
  },
  AdminNotificationPreference: {
    find: jest.fn(() => ({ lean: async () => [] })),
  },
}));

jest.mock('../../services/realtime.service', () => ({
  getIO: () => null,
}));

jest.mock('../../services/email.service', () => ({
  isEmailConfigured: () => false,
  sendTransactionalEmail: jest.fn(),
}));

const load = loadRecipientCandidates as jest.Mock;
const create = AdminOpsNotification.create as jest.Mock;
const findOne = AdminOpsNotification.findOne as jest.Mock;

const finance: RecipientCandidate = {
  userId: '507f1f77bcf86cd799439011',
  email: 'finance@selorg.test',
  name: 'Finance',
  role: 'finance',
  roleKey: 'finance_admin',
  permissions: defaultPermissionsFor('finance_admin'),
  scope: { mode: 'global', types: [], warehouseKeys: [], storeIds: [], primary: null },
  stallIds: [],
  zoneIds: [],
};

const otherStore: RecipientCandidate = {
  userId: '507f1f77bcf86cd799439012',
  email: 'dsb@selorg.test',
  name: 'Store B',
  role: 'darkstore',
  roleKey: 'dark_store_manager',
  permissions: defaultPermissionsFor('dark_store_manager'),
  scope: { mode: 'location', types: ['darkstore'], warehouseKeys: [], storeIds: ['store-b'], primary: { type: 'darkstore', key: 'store-b' } },
  stallIds: [],
  zoneIds: [],
};

describe('admin inbox publish', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    load.mockResolvedValue([finance, otherStore]);
    (AdminNotificationPreference.find as jest.Mock).mockReturnValue({ lean: async () => [] });
    create.mockImplementation(async (doc: Record<string, unknown>) => ({
      ...doc,
      _id: '507f1f77bcf86cd799439099',
      createdAt: new Date('2026-10-08T10:00:00.000Z'),
      expiresAt: doc.expiresAt,
    }));
  });

  it('persists a payment notification for finance when realtime is down', async () => {
    const result = await publishOpsNotification({
      eventType: 'PAYMENT_SUCCESS',
      sourceService: 'payments',
      entityId: 'order-1',
      orderId: 'order-1',
      orderNumber: 'SEL100',
      storeId: 'store-a',
      amount: 240,
    });
    expect(result.created).toBe(1);
    expect(result.ids).toEqual(['507f1f77bcf86cd799439099']);
    const saved = create.mock.calls[0][0] as { recipientUserId: string; deliveryStatus: string; orderId: string };
    expect(saved.recipientUserId).toBe(finance.userId);
    expect(saved.orderId).toBe('order-1');
    expect(saved.deliveryStatus).toBe('stored');
    expect(create.mock.calls.map((call) => call[0].recipientUserId)).not.toContain(otherStore.userId);
  });

  it('does not create a second row when the event is retried', async () => {
    create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 11000 }));
    const result = await publishOpsNotification({
      eventType: 'PAYMENT_SUCCESS',
      sourceService: 'payments',
      entityId: 'order-1',
      orderId: 'order-1',
      storeId: 'store-a',
    });
    expect(result.created).toBe(0);
    expect(result.duplicates).toBe(1);
  });

  it('refuses another user id and a missing entity', async () => {
    findOne.mockReturnValue({ lean: async () => null });
    await expect(getInboxItem(otherStore.userId, '507f1f77bcf86cd799439099')).resolves.toBeNull();
    expect(findOne).toHaveBeenCalledWith(expect.objectContaining({ recipientUserId: otherStore.userId }));
    await expect(archiveInboxItem('not-an-id', '507f1f77bcf86cd799439099')).resolves.toBe(false);
    const skipped = await publishOpsNotification({ eventType: 'ORDER_CREATED', sourceService: 'test' });
    expect(skipped.skipped).toBe('missing_entity');
    expect(create).not.toHaveBeenCalled();
  });
});
