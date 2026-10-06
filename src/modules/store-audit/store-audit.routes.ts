import { Router } from 'express';
import { authenticateAdmin } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as ctrl from './store-audit.controller';
import {
  cancelStoreAuditSchema,
  saveStoreAuditCountsSchema,
  startStoreAuditSchema,
  storeAuditIdParamsSchema,
} from './store-audit.validation';

const router = Router();
router.use(authenticateAdmin);

const byId = validate(storeAuditIdParamsSchema, 'params');

router.get('/', ctrl.listAudits);
router.post('/', validate(startStoreAuditSchema), ctrl.startAudit);
router.get('/:id', byId, ctrl.getAudit);
router.put('/:id/counts', byId, validate(saveStoreAuditCountsSchema), ctrl.saveCounts);
router.post('/:id/submit', byId, ctrl.submitAudit);
router.post('/:id/cancel', byId, validate(cancelStoreAuditSchema), ctrl.cancelAudit);

export default router;
