import { Request, Response, NextFunction } from 'express';

export async function listPickerActionLogs(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}
