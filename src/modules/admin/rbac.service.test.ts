const mockRoleDocs: Array<{ systemKey: string; permissions: string[] }> = [];

jest.mock('./role.model', () => ({
  Role: { find: () => ({ select: () => ({ lean: async () => mockRoleDocs }) }) },
}));
jest.mock('./admin-login.model', () => ({ DashboardLoginUser: {} }));
jest.mock('./admin-directory.model', () => ({ AdminDirectoryUser: {} }));
jest.mock('../../services/audit.service', () => ({ recordAuditLog: async () => undefined }));

// eslint-disable-next-line import/first
import { getRolePermissions, refreshRolePermissions, resolvePermissionsForRole } from './rbac.service';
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
});
