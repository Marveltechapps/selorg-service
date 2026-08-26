import { Request, Response, NextFunction } from 'express';

export async function getPickerConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
}

export async function updatePickerConfig(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: {}, message: 'Picker config updated' });
  } catch (error) {
    next(error);
  }
}
