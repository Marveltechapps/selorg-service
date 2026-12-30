import type { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { DarkStore } from '../modules/store/dark-store.model';

/**
 * Catalog requests send the dark store chosen for the customer's location.
 * A store id left over from an earlier database no longer matches any store,
 * and filtering by it hides every product. Drop that id so the catalog still loads.
 * Checkout still matches the delivery address to a real store.
 */
export async function ignoreUnknownServingStore(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const raw = typeof req.query.storeId === 'string' ? req.query.storeId.trim() : '';
    if (!raw) return next();
    if (!mongoose.isValidObjectId(raw)) {
      delete req.query.storeId;
      return next();
    }
    const exists = await DarkStore.exists({ _id: raw, isActive: { $ne: false } });
    if (!exists) delete req.query.storeId;
    next();
  } catch (err) {
    next(err);
  }
}
