import { Router } from 'express';
import * as ctrl from './rider-earnings.admin.controller';

const router = Router();

router.get('/overview', ctrl.overview);
router.get('/tips', ctrl.tips);
router.get('/failed', ctrl.failed);
router.get('/riders/:riderId/ledger', ctrl.ledger);
router.get('/payouts/export', ctrl.exportCsv);
router.post('/payouts/generate', ctrl.generate);
router.get('/payouts', ctrl.payouts);
router.post('/payouts/:id/process', ctrl.processOne);
router.post('/payouts/:id/confirm', ctrl.confirm);
router.post('/payouts/:id/reject', ctrl.reject);
router.post('/payouts/:id/fail', ctrl.fail);

export default router;
