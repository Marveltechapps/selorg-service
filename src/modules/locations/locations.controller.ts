import { Request, Response, NextFunction } from 'express';
import { searchAddressSuggestions, getApproximateLocation } from './locations.service';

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
