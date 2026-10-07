const mockRoleDocs: Array<{
  _id?: string;
  name?: string;
  systemKey?: string;
  roleType?: string;
  metadata?: Record<string, unknown>;
  permissions: string[];
}> = [];

jest.mock('./role.model', () => ({
  Role: { find: () => ({ select: () => ({ lean: async () => mockRoleDocs }) }) },
}));
jest.mock('./admin-login.model', () => ({ DashboardLoginUser: {} }));
jest.mock('./admin-directory.model', () => ({ AdminDirectoryUser: {} }));
jest.mock('../../services/audit.service', () => ({ recordAuditLog: async () => undefined }));

// eslint-disable-next-line import/first
import {
  createCustomRoleSchema,
  customRoleBase,
  getRolePermissions,
  refreshRolePermissions,
  resolvePermissionsForRole,
} from './rbac.service';
// eslint-disable-next-line import/first
import { defaultPermissionsFor } from '../../config/rbac';

describe('rbac.service grant resolution', () => {
  afterEach(() => {
    mockRoleDocs.length = 0;
  });

  it('never lets a stored full-access grant reach a non-Super-Admin role', async () => {
    mockRoleDocs.push({ systemKey: 'operations_admin', permissions: ['*', 'orders.view'] });
    await refreshRolePermissions();
    expect(getRolePermissions('operations_admin')).toEqual(['orders.view']);
  });

  it('keeps edited grants for other roles and Super Admin unrestricted', async () => {
    mockRoleDocs.push({ systemKey: 'finance_admin', permissions: ['payments.view', 'not-a-module.view'] });
    await refreshRolePermissions();
    expect(getRolePermissions('finance_admin')).toEqual(['payments.view']);
    expect(getRolePermissions('super_admin')).toEqual(['*']);
    expect(getRolePermissions('catalog_manager')).toEqual(defaultPermissionsFor('catalog_manager'));
  });

  it('drops full access and unknown grants from tokens of unrecognised roles', () => {
    expect(resolvePermissionsForRole('legacy_custom', ['*', 'orders.view', 'bogus'])).toEqual(['orders.view']);
  });

  it('resolves a custom role from its own live grants, never from the token or its base role', async () => {
    const id = '64b000000000000000000001';
    mockRoleDocs.push({
      _id: id,
      name: 'Night Supervisor',
      roleType: 'custom',
      metadata: { baseRole: 'dark_store_manager' },
      permissions: ['picking.view', 'bags.view', '*', 'bogus.view'],
    });
    await refreshRolePermissions();
    expect(customRoleBase(id)).toBe('dark_store_manager');
    expect(resolvePermissionsForRole('darkstore', ['orders.view'], id)).toEqual(['picking.view', 'bags.view']);
    expect(resolvePermissionsForRole('darkstore', ['orders.view'], '64b0000000000000000000ff')).toEqual([]);
  });

  it('ignores custom roles based on Super Admin or with no base', async () => {
    mockRoleDocs.push(
      { _id: '64b000000000000000000002', name: 'Sneaky', roleType: 'custom', metadata: { baseRole: 'super_admin' }, permissions: ['orders.view'] },
      { _id: '64b000000000000000000003', name: 'Legacy', roleType: 'custom', permissions: ['orders.view'] },
    );
    await refreshRolePermissions();
    expect(customRoleBase('64b000000000000000000002')).toBeNull();
    expect(customRoleBase('64b000000000000000000003')).toBeNull();
  });

  it('validates new custom roles', () => {
    expect(createCustomRoleSchema.safeParse({ name: 'Night Supervisor', baseRole: 'dark_store_manager' }).success).toBe(true);
    expect(createCustomRoleSchema.safeParse({ name: 'Ab', baseRole: 'dark_store_manager' }).success).toBe(false);
    expect(createCustomRoleSchema.safeParse({ name: '<script>', baseRole: 'dark_store_manager' }).success).toBe(false);
    expect(createCustomRoleSchema.safeParse({ name: 'Root Copy', baseRole: 'super_admin' }).success).toBe(false);
    expect(createCustomRoleSchema.safeParse({ name: 'Extra', baseRole: 'finance_admin', isAdmin: true }).success).toBe(false);
  });
});
