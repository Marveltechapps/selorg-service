import { Router } from 'express';
import { authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
  listStagingRacks,
  getStagingRack,
  createStagingRack,
  updateStagingRack,
  markLabelPrinted,
  deleteStagingRack,
  getStagingRacksReport,
} from './staging-racks.controller';
import { createStagingRackSchema, stagingRackIdParamsSchema, updateStagingRackSchema } from './staging-racks.validation';

const router = Router();
router.use(authenticateAdmin, requireRole('admin', 'super_admin'));

router.get('/report', getStagingRacksReport);
router.get('/', listStagingRacks);
router.get('/:id', validate(stagingRackIdParamsSchema, 'params'), getStagingRack);
router.post('/', validate(createStagingRackSchema), createStagingRack);
router.put('/:id', validate(stagingRackIdParamsSchema, 'params'), validate(updateStagingRackSchema), updateStagingRack);
router.patch('/:id/print-label', validate(stagingRackIdParamsSchema, 'params'), markLabelPrinted);
router.delete('/:id', validate(stagingRackIdParamsSchema, 'params'), deleteStagingRack);

export default router;
