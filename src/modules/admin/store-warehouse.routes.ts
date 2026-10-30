import { Router } from 'express';
import * as storeWarehouseController from './store-warehouse.controller';
import { validate } from '../../middleware/validate.middleware';
import {
  createDarkStoreUserSchema,
  darkStoreUserIdParamsSchema,
  updateDarkStoreUserSchema,
} from './darkstore-users.validation';
import {
  createWarehouseLocationSchema,
  createWarehouseUserSchema,
  idParamsSchema,
  updateWarehouseLocationSchema,
  updateWarehouseUserSchema,
} from './warehouse-admin.validation';
import { createStaffSchema } from './store-warehouse.validation';

const router = Router();

// Stores (specific paths before :id)
router.get('/stores/performance', storeWarehouseController.getStorePerformance);
router.get('/stores/stats', storeWarehouseController.getStoreStats);
router.get('/stores', storeWarehouseController.listStores);
router.get('/stores/:id', storeWarehouseController.getStore);
router.post('/stores', storeWarehouseController.createStore);
router.put('/stores/:id', storeWarehouseController.updateStore);
router.delete('/stores/:id', storeWarehouseController.deleteStore);

// Warehouses (legacy Store-model read/update)
router.get('/warehouses-legacy', storeWarehouseController.listWarehouses);
router.get('/warehouses-legacy/:id', storeWarehouseController.getWarehouse);

// Warehouses (schema-driven — warehouse_locations collection)
router.get('/warehouses', storeWarehouseController.listWarehouseLocations);
router.get('/warehouses/:id', validate(idParamsSchema, 'params'), storeWarehouseController.getWarehouseLocation);
router.post('/warehouses', validate(createWarehouseLocationSchema), storeWarehouseController.createWarehouseLocation);
router.put('/warehouses/:id', validate(idParamsSchema, 'params'), validate(updateWarehouseLocationSchema), storeWarehouseController.updateWarehouseLocation);
router.delete('/warehouses/:id', validate(idParamsSchema, 'params'), storeWarehouseController.deleteWarehouseLocation);

// Staff (WarehouseStaff — operational staff list)
router.get('/staff', storeWarehouseController.listStaff);
router.get('/staff/:id', storeWarehouseController.getStaff);
router.post('/staff', validate(createStaffSchema), storeWarehouseController.createStaff);
router.put('/staff/:id', storeWarehouseController.updateStaff);
router.delete('/staff/:id', storeWarehouseController.deleteStaff);

// Warehouse User Mappings (warehouse_id → user_id with role)
router.get('/warehouse-users', storeWarehouseController.listWarehouseUsers);
router.get('/warehouse-users/:id', validate(idParamsSchema, 'params'), storeWarehouseController.getWarehouseUser);
router.post('/warehouse-users', validate(createWarehouseUserSchema), storeWarehouseController.createWarehouseUser);
router.put('/warehouse-users/:id', validate(idParamsSchema, 'params'), validate(updateWarehouseUserSchema), storeWarehouseController.updateWarehouseUser);
router.delete('/warehouse-users/:id', validate(idParamsSchema, 'params'), storeWarehouseController.deleteWarehouseUser);

// Dark Store User Mappings (darkStoreId → userId with role)
router.get('/darkstore-users', storeWarehouseController.listDarkStoreUsers);
router.post('/darkstore-users', validate(createDarkStoreUserSchema), storeWarehouseController.createDarkStoreUser);
router.put(
  '/darkstore-users/:id',
  validate(darkStoreUserIdParamsSchema, 'params'),
  validate(updateDarkStoreUserSchema),
  storeWarehouseController.updateDarkStoreUser,
);
router.delete('/darkstore-users/:id', validate(darkStoreUserIdParamsSchema, 'params'), storeWarehouseController.deleteDarkStoreUser);

export default router;
