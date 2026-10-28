/**
 * PHI-06: document overlapping HHD admin route auth policies.
 * Both mounts share bag/rack controllers; dashboard mount also exposes link/assign.
 */
import fs from 'fs';
import path from 'path';

describe('PHI-06 HHD admin route policy', () => {
  const adminRoutes = fs.readFileSync(
    path.join(__dirname, 'hhd.admin.routes.ts'),
    'utf8',
  );
  const hhdRoutes = fs.readFileSync(
    path.join(__dirname, 'hhd.routes.ts'),
    'utf8',
  );

  it('dashboard /admin/hhd requires authenticateAdmin + admin/super_admin', () => {
    expect(adminRoutes).toContain("authenticateAdmin");
    expect(adminRoutes).toContain("requireRole('admin', 'super_admin')");
  });

  it('dashboard /admin/hhd exposes link and manual assign', () => {
    expect(adminRoutes).toContain("/picker-users/:pickerUserId/link");
    expect(adminRoutes).toContain("/orders/:orderId/assign");
    expect(adminRoutes).toContain('linkPickerUserToHhd');
    expect(adminRoutes).toContain('assignOrder');
  });

  it('HHD-token /hhd/admin still uses protect + ADMIN/SUPERVISOR (backward compatible)', () => {
    expect(hhdRoutes).toContain('adminRouter.use(protect)');
    expect(hhdRoutes).toContain('authorize(USER_ROLE.ADMIN, USER_ROLE.SUPERVISOR)');
    expect(hhdRoutes).toContain("/picker-users/:pickerUserId/link");
    expect(hhdRoutes).toContain("/orders/:orderId/assign");
  });

  it('both mounts share bag/rack controllers', () => {
    expect(adminRoutes).toContain('adminListBags');
    expect(adminRoutes).toContain('adminAssignRack');
    expect(hhdRoutes).toContain('adminListBags');
    expect(hhdRoutes).toContain('adminAssignRack');
  });
});
