import type { Request, Response, NextFunction } from 'express';
import { ResponseFormatter } from '../../utils/response';
import * as bannersService from './banners.service';

export async function getBannerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json(ResponseFormatter.success(await bannersService.getBannerById(req.params.id)));
  } catch (err) {
    next(err);
  }
}
