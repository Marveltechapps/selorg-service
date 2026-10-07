import { Router } from 'express';
import { requireRole } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as ctrl from './stall-manager.controller';
import {
  assignStallsSchema,
  createManagerSchema,
  createStallSchema,
  recordSchema,
  updateManagerSchema,
  updateStallSchema,
} from './stall-manager.validation';

/** Super Admin / Operations Admin — mounted behind the admin role gate. */
export const containerStallAdminRouter = Router();
containerStallAdminRouter.get('/dark-stores', ctrl.listDarkStores);
containerStallAdminRouter.get('/managers', ctrl.listManagers);
containerStallAdminRouter.post('/managers', validate(createManagerSchema), ctrl.createManager);
containerStallAdminRouter.patch('/managers/:managerId', validate(updateManagerSchema), ctrl.updateManager);
containerStallAdminRouter.put('/managers/:managerId/stalls', validate(assignStallsSchema), ctrl.assignStalls);
containerStallAdminRouter.delete('/managers/:managerId', ctrl.deleteManager);
containerStallAdminRouter.get('/records', ctrl.listRecords);
containerStallAdminRouter.delete('/records/:recordId', ctrl.deleteRecord);
containerStallAdminRouter.get('/', ctrl.listStalls);
containerStallAdminRouter.post('/', validate(createStallSchema), ctrl.createStall);
containerStallAdminRouter.patch('/:stallId', validate(updateStallSchema), ctrl.updateStall);
containerStallAdminRouter.delete('/:stallId', ctrl.deleteStall);

/** Signed-in stall manager — own stall and own customer records only. */
export const stallManagerSelfRouter = Router();
stallManagerSelfRouter.use(requireRole('stall_manager'));
stallManagerSelfRouter.get('/me', ctrl.myDashboard);
stallManagerSelfRouter.get('/records', ctrl.myRecords);
stallManagerSelfRouter.post('/records', validate(recordSchema), ctrl.createMyRecord);
stallManagerSelfRouter.patch('/records/:recordId', validate(recordSchema), ctrl.updateMyRecord);
stallManagerSelfRouter.delete('/records/:recordId', ctrl.deleteMyRecord);
