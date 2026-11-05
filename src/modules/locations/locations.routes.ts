import { Router } from 'express';
import { optionalCustomerAuth } from '../../middleware/auth.middleware';
import { suggestions, approximate, reverse, placeDetails, pincode, drivingRoute } from './locations.controller';

const router = Router();

router.get('/suggestions', optionalCustomerAuth, suggestions);
router.get('/approximate', optionalCustomerAuth, approximate);
router.get('/reverse', optionalCustomerAuth, reverse);
router.get('/place-details', optionalCustomerAuth, placeDetails);
router.get('/pincode/:pin', optionalCustomerAuth, pincode);
router.get('/driving-route', optionalCustomerAuth, drivingRoute);

export default router;
