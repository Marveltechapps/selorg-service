import { Request, Response, NextFunction } from 'express';

export async function listTrainingVideos(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getPickerProgress(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getTrainingVideoById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id } });
  } catch (error) {
    next(error);
  }
}

export async function createTrainingVideo(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: {}, message: 'Training video created' });
  } catch (error) {
    next(error);
  }
}

export async function updateTrainingVideo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id }, message: 'Training video updated' });
  } catch (error) {
    next(error);
  }
}

export async function deleteTrainingVideo(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, message: 'Training video deleted' });
  } catch (error) {
    next(error);
  }
}
