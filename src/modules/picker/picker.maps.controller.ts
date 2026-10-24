import type { NextFunction, Request, Response } from 'express';
import { ResponseFormatter } from '../../utils/response';
import { fetchDrivingRoute, geocodeAddress } from '../../services/geocoding.service';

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
