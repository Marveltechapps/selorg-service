import { Router } from 'express';
import { authenticateAdmin, requireRole } from '../../middleware/auth.middleware';
import {
  listStagingRacks,
  getStagingRack,
  createStagingRack,
  updateStagingRack,
  markLabelPrinted,
  deleteStagingRack,
  getStagingRacksReport,
} from './staging-racks.controller';

const router = Router();
router.use(authenticateAdmin, requireRole('admin', 'super_admin'));

router.get('/report', getStagingRacksReport);
router.get('/', listStagingRacks);
router.get('/:id', getStagingRack);
router.post('/', createStagingRack);
router.put('/:id', updateStagingRack);
router.patch('/:id/print-label', markLabelPrinted);
router.delete('/:id', deleteStagingRack);

export default router;
