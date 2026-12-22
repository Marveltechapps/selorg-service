/**
 * Sodakku profit share routes. Mounted by app.ts only when the deployed brand has
 * `features.profitShare` (Sodakku). On Selorg these paths do not exist (404).
 *
 *   Customer: /api/v1/customer/profit-share/...
 *   Admin:    /api/v1/admin/finance/profit-share/...  (RBAC: existing /admin/finance policy)
 */
import { Router, type Express } from 'express';
import { getBrand } from '../../config/brand';
import { authenticateAdmin, authenticateCustomer } from '../../middleware/auth.middleware';
import * as ctrl from './profit-share.controller';

export const profitShareCustomerRoutes = Router();
profitShareCustomerRoutes.use(authenticateCustomer);
profitShareCustomerRoutes.get('/summary', ctrl.getSummary);
profitShareCustomerRoutes.get('/shares', ctrl.listMyShares);
profitShareCustomerRoutes.get('/orders/:orderId', ctrl.getOrderShare);
profitShareCustomerRoutes.post('/estimate', ctrl.estimate);
profitShareCustomerRoutes.get('/payout-account', ctrl.getPayoutAccount);
profitShareCustomerRoutes.put('/payout-account', ctrl.savePayoutAccount);

export const profitShareAdminRoutes = Router();
profitShareAdminRoutes.use(authenticateAdmin);
profitShareAdminRoutes.get('/settings', ctrl.adminGetSettings);
profitShareAdminRoutes.put('/settings', ctrl.adminUpdateSettings);
profitShareAdminRoutes.get('/summary', ctrl.adminSummary);
profitShareAdminRoutes.get('/shares', ctrl.adminListShares);
profitShareAdminRoutes.post('/shares/mark-paid', ctrl.adminMarkPaid);
profitShareAdminRoutes.post('/shares/:id/mark-paid', ctrl.adminMarkPaid);
profitShareAdminRoutes.post('/sync', ctrl.adminSyncNow);

/** Mounts the routes only for a brand with `features.profitShare`. Returns whether it did. */
export function mountProfitShareRoutes(app: Express): boolean {
  if (!getBrand().features.profitShare) return false;
  app.use('/api/v1/customer/profit-share', profitShareCustomerRoutes);
  app.use('/api/v1/admin/finance/profit-share', profitShareAdminRoutes);
  return true;
}
