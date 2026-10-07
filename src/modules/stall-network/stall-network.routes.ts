import { Router } from 'express';
import * as c from './stall-network.controller';

const router = Router();

router.get('/areas', c.listAreas);
router.get('/areas/dark-store-options', c.listDarkStoreOptions);
router.post('/areas', c.createArea);
router.patch('/areas/:id', c.updateArea);
router.delete('/areas/:id', c.deleteArea);

router.get('/stalls', c.listStalls);
router.get('/stalls/options', c.stallOptions);
router.post('/stalls', c.createStall);
router.patch('/stalls/:id', c.updateStall);
router.post('/stalls/:id/status', c.setStallStatus);
router.post('/stalls/:id/deactivate', c.deactivateStall);

router.get('/conversions', c.listConversions);
router.post('/conversions', c.createConversion);

router.get('/ads', c.listAds);
router.post('/ads', c.createAd);
router.patch('/ads/:id', c.updateAd);
router.post('/ads/:id/publish', c.publishAd);
router.post('/ads/:id/end', c.endAd);
router.delete('/ads/:id', c.deleteAd);

router.get('/samples', c.listSamples);
router.get('/samples/product-options', c.productOptions);
router.post('/samples', c.issueSamples);
router.post('/samples/:id/distributions', c.recordDistribution);
router.post('/samples/:id/reconcile', c.reconcileSamples);

router.get('/incentive-rules', c.listRules);
router.post('/incentive-rules', c.createRule);
router.patch('/incentive-rules/:id', c.updateRule);
router.post('/incentive-rules/:id/activate', c.activateRule);
router.post('/incentive-rules/:id/expire', c.expireRule);
router.delete('/incentive-rules/:id', c.deleteRule);

router.get('/earnings', c.listEarnings);
router.get('/earnings/export', c.exportEarnings);
router.post('/earnings/calculate', c.calculateEarnings);
router.patch('/earnings/:id', c.adjustEarning);
router.post('/earnings/:id/approve', c.approveEarning);
router.post('/earnings/:id/hold', c.holdEarning);
router.post('/earnings/:id/release', c.releaseEarning);
router.post('/earnings/:id/pay', c.payEarning);

router.get('/employees', c.listEmployees);
router.post('/employees', c.createEmployee);
router.patch('/employees/:id', c.updateEmployee);
router.post('/employees/:id/assign', c.assignEmployee);
router.post('/employees/:id/unassign', c.unassignEmployee);

export default router;
