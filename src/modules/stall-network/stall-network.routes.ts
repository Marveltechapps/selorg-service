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

router.get('/employees', c.listEmployees);
router.post('/employees', c.createEmployee);
router.patch('/employees/:id', c.updateEmployee);
router.post('/employees/:id/assign', c.assignEmployee);
router.post('/employees/:id/unassign', c.unassignEmployee);

export default router;
