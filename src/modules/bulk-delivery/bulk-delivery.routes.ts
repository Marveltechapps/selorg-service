import { Router } from 'express';
import * as c from './bulk-delivery.controller';

const router = Router();

router.get('/vehicles', c.listVehicles);
router.get('/vehicles/store-options', c.vehicleStoreOptions);
router.get('/vehicles/assignable', c.assignableVehicles);
router.post('/vehicles', c.createVehicle);
router.patch('/vehicles/:id', c.updateVehicle);
router.post('/vehicles/:id/retire', c.retireVehicle);

router.get('/overview', c.listBoard);
router.get('/queue', c.listQueue);
router.post('/queue/:orderNumber/hold', c.holdOrder);
router.post('/queue/:orderNumber/release', c.releaseHold);

router.get('/batches', c.listBatches);
router.get('/batches/options', c.batchOptions);
router.post('/batches', c.createBatch);
router.patch('/batches/:batchId', c.updateBatch);
router.delete('/batches/:batchId', c.deleteBatch);

router.get('/load-plans', c.listLoadPlans);
router.post('/load-plans/:batchId/confirm', c.confirmLoad);
router.post('/load-plans/:batchId/dispatch', c.dispatchBatch);

router.get('/routes', c.listRoutes);
router.post('/routes', c.createRoute);
router.patch('/routes/:routeId', c.updateRoute);
router.post('/routes/:routeId/publish', c.publishRoute);

router.get('/stops', c.listStops);
router.post('/stops/:batchId/:stopId/deliver', c.deliverStop);
router.post('/stops/:batchId/:stopId/fail', c.failStop);

router.get('/exceptions', c.listExceptions);
router.post('/exceptions/:exceptionId/resolve', c.resolveException);
router.post('/exceptions/:exceptionId/reschedule', c.rescheduleException);

router.get('/operators', c.listOperators);
router.get('/tracking', c.listTracking);
router.post('/operators', c.createOperator);
router.patch('/operators/:id', c.updateOperator);

export default router;
