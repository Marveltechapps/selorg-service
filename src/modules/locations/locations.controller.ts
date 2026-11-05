import { Request, Response, NextFunction } from 'express';
import { fetchDrivingRoute, decodeGooglePolyline } from '../../services/geocoding.service';
import {
  searchAddressSuggestions,
  getApproximateLocation,
  reverseGeocodeLocation,
  getPlaceDetails,
  lookupIndianPincode,
} from './locations.service';

export async function suggestions(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const q = String(req.query.q || req.query.query || '').trim();
    if (q.length < 2) {
      res.status(200).json({ success: true, data: [] });
      return;
    }

    const latitude = req.query.latitude != null ? Number(req.query.latitude) : undefined;
    const longitude = req.query.longitude != null ? Number(req.query.longitude) : undefined;

    const data = await searchAddressSuggestions(q, { latitude, longitude });
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function approximate(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const location = await getApproximateLocation();
    if (!location) {
      res.status(503).json({ success: false, message: 'Could not determine approximate location' });
      return;
    }
    res.status(200).json({ success: true, data: location });
  } catch (error) {
    next(error);
  }
}

export async function reverse(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const latitude = Number(req.query.latitude ?? req.query.lat);
    const longitude = Number(req.query.longitude ?? req.query.lng);
    if (Number.isNaN(latitude) || Number.isNaN(longitude)) {
      res.status(400).json({ success: false, message: 'latitude and longitude are required' });
      return;
    }

    const data = await reverseGeocodeLocation(latitude, longitude);
    if (!data) {
      res.status(503).json({
        success: false,
        message: 'Could not reverse-geocode this location. Check GOOGLE_MAPS_API_KEY.',
      });
      return;
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function placeDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const placeId = String(req.query.placeId || req.query.place_id || '').trim();
    if (!placeId) {
      res.status(400).json({ success: false, message: 'placeId is required' });
      return;
    }

    const data = await getPlaceDetails(placeId);
    if (!data) {
      res.status(503).json({
        success: false,
        message: 'Could not resolve this place. Check GOOGLE_MAPS_API_KEY.',
      });
      return;
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function pincode(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const pin = String(req.params.pin || '').replace(/\D/g, '');
    if (!/^\d{6}$/.test(pin)) {
      res.status(400).json({ success: false, message: 'A 6-digit PIN code is required' });
      return;
    }
    const data = await lookupIndianPincode(pin);
    if (!data) {
      res.status(404).json({ success: false, message: 'PIN code not found' });
      return;
    }
    res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

function finiteCoord(value: unknown, min: number, max: number): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export async function drivingRoute(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const originLat = finiteCoord(req.query.originLat, -90, 90);
    const originLng = finiteCoord(req.query.originLng, -180, 180);
    const destLat = finiteCoord(req.query.destLat, -90, 90);
    const destLng = finiteCoord(req.query.destLng, -180, 180);
    if (originLat == null || originLng == null || destLat == null || destLng == null) {
      res.status(400).json({ success: false, message: 'Valid origin and destination coordinates are required' });
      return;
    }
    const route = await fetchDrivingRoute(
      { latitude: originLat, longitude: originLng },
      { latitude: destLat, longitude: destLng },
    );
    const coordinates = route ? decodeGooglePolyline(route.encodedPolyline) : [];
    if (!route || coordinates.length < 2) {
      res.status(503).json({ success: false, message: 'Driving directions are unavailable' });
      return;
    }
    res.status(200).json({
      success: true,
      data: {
        coordinates,
        distanceMeters: route.distanceMeters,
        durationSeconds: route.durationSeconds,
      },
    });
  } catch (error) {
    next(error);
  }
}
