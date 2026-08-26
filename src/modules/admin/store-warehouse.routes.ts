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

// Staff (WarehouseStaff)
router.get('/staff', storeWarehouseController.listStaff);
router.get('/staff/:id', storeWarehouseController.getStaff);
router.post('/staff', storeWarehouseController.createStaff);
router.put('/staff/:id', storeWarehouseController.updateStaff);
router.delete('/staff/:id', storeWarehouseController.deleteStaff);

export default router;
