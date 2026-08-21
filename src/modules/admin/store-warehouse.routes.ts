import { Router } from 'express';
import * as storeWarehouseController from './store-warehouse.controller';

const router = Router();

// Stores (specific paths before :id)
router.get('/stores/performance', storeWarehouseController.getStorePerformance);
router.get('/stores/stats', storeWarehouseController.getStoreStats);
router.get('/stores', storeWarehouseController.listStores);
router.get('/stores/:id', storeWarehouseController.getStore);
router.post('/stores', storeWarehouseController.createStore);
router.put('/stores/:id', storeWarehouseController.updateStore);
router.delete('/stores/:id', storeWarehouseController.deleteStore);

// Warehouses
router.get('/warehouses', storeWarehouseController.listWarehouses);
router.get('/warehouses/:id', storeWarehouseController.getWarehouse);
router.post('/warehouses', storeWarehouseController.createWarehouse);
router.put('/warehouses/:id', storeWarehouseController.updateWarehouse);
router.delete('/warehouses/:id', storeWarehouseController.deleteWarehouse);

// Staff CRUD is deliberately NOT ported here — it belongs to the warehouse sub-app
// (legacy `warehouse/models/Staff` + `warehouse/constants/warehouseScope`), which doesn't
// exist in selorg-service yet. See project_selorg_service_migration memory.

export default router;
