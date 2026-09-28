import { Router } from 'express';
import { optionalCustomerAuth, authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import { requireScope } from '../../middleware/scope.middleware';
import {
  assignStore,
  getStoreInventory,
  listStoresAdmin,
  createStoreAdmin,
  updateStoreAdmin,
  deleteStoreAdmin,
  updateStoreInventoryAdmin,
  syncStoreInventoryAdmin,
  getStoreInventoryHistoryAdmin,
  triggerStoreReplenishmentAdmin,
} from './store.controller';
import {
  listDarkstoreOrders,
  getDarkstoreOrderKpis,
  getDarkstoreOrderDetail,
  listDarkstorePickersForStore,
  assignPickerToOrder,
  autoAssignPickerToOrder,
  getDarkstoreOrderAssignmentLogs,
} from '../admin/admin-orders.controller';

const router = Router();

router.post('/assign', optionalCustomerAuth, assignStore);
router.get('/:storeId/inventory', optionalCustomerAuth, getStoreInventory);

export const merchAdminRouter = Router();
merchAdminRouter.use(authenticateAdmin, requireRole('admin', 'super_admin'));
merchAdminRouter.get('/stores', listStoresAdmin);
merchAdminRouter.post('/stores', createStoreAdmin);
merchAdminRouter.put('/stores/:id', updateStoreAdmin);
merchAdminRouter.delete('/stores/:id', deleteStoreAdmin);
merchAdminRouter.put('/inventory/:storeId', updateStoreInventoryAdmin);
merchAdminRouter.post('/inventory/:storeId/sync', syncStoreInventoryAdmin);
merchAdminRouter.get('/inventory/:storeId/history', getStoreInventoryHistoryAdmin);
merchAdminRouter.post('/inventory/:storeId/replenish', triggerStoreReplenishmentAdmin);

// Cleaner top-level admin router mounted at /api/v1/admin/darkstores (see app.ts).
export const adminDarkstoreRouter = Router();
// Admin-only today, so the `:storeId` path param is not reachable by a location-scoped role.
// `requireScope` is mounted anyway so the param is validated against the caller's scope the
// moment a dark-store role is added to the list above.
adminDarkstoreRouter.use(authenticateAdmin, requireRole('admin', 'super_admin'), requireScope('darkstore'));
adminDarkstoreRouter.get('/', listStoresAdmin);
adminDarkstoreRouter.post('/', createStoreAdmin);
adminDarkstoreRouter.put('/:id', updateStoreAdmin);
adminDarkstoreRouter.delete('/:id', deleteStoreAdmin);
adminDarkstoreRouter.put('/:storeId/inventory', updateStoreInventoryAdmin);
adminDarkstoreRouter.get('/:storeId/inventory', getStoreInventoryHistoryAdmin);
adminDarkstoreRouter.post('/:storeId/inventory/sync', syncStoreInventoryAdmin);
adminDarkstoreRouter.post('/:storeId/replenish', triggerStoreReplenishmentAdmin);
adminDarkstoreRouter.get('/:storeId/orders', listDarkstoreOrders);
adminDarkstoreRouter.get('/:storeId/orders/kpis', getDarkstoreOrderKpis);
adminDarkstoreRouter.get('/:storeId/pickers', listDarkstorePickersForStore);
adminDarkstoreRouter.get('/:storeId/orders/:orderId', getDarkstoreOrderDetail);
adminDarkstoreRouter.post('/:storeId/orders/:orderId/assign', assignPickerToOrder);
adminDarkstoreRouter.post('/:storeId/orders/:orderId/auto-assign', autoAssignPickerToOrder);
adminDarkstoreRouter.get('/:storeId/orders/:orderId/assignment-logs', getDarkstoreOrderAssignmentLogs);

export default router;
