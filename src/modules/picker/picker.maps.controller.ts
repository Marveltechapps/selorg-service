import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { fetchDrivingRoute, geocodeAddress, reverseGeocode } from '../../services/geocoding.service';

export async function drivingDirections(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { origin, destination } = req.body as {
      origin: { latitude: number; longitude: number };
      destination: { latitude: number; longitude: number };
    };
    const route = await fetchDrivingRoute(origin, destination);
    if (!route) {
      res.status(503).json(ResponseFormatter.error('Driving directions are unavailable.', 503, null, { appCode: 'DIRECTIONS_UNAVAILABLE' }));
      return;
    }
    res.json(ResponseFormatter.success(route));
  } catch (err) {
    next(err);
  }
}

/** Address for the picker's real GPS fix. Never invents a place when Google has no result. */
export async function reversePlace(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const place = await reverseGeocode(lat, lng);
    if (!place || !place.formattedAddress) {
      res.status(503).json(ResponseFormatter.error(
        'Could not look up this place. Try again.',
        503,
        null,
        { appCode: 'GEOCODE_UNAVAILABLE' },
      ));
      return;
    }
    res.json(ResponseFormatter.success({
      latitude: lat,
      longitude: lng,
      street: place.line1 || '',
      area: place.line2 || '',
      city: place.city || '',
      state: place.state || '',
      pincode: place.pincode || '',
      formattedAddress: place.formattedAddress,
    }));
  } catch (err) {
    next(err);
  }
}

export async function geocodePlace(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const address = String(req.query.address || '');
    const place = await geocodeAddress(address);
    if (!place) {
      res.status(404).json(ResponseFormatter.error('That address could not be located.', 404, null, { appCode: 'GEOCODE_FAILED' }));
      return;
    }
    res.json(ResponseFormatter.success({
      latitude: place.latitude,
      longitude: place.longitude,
    }));
  } catch (err) {
    next(err);
  }
}
