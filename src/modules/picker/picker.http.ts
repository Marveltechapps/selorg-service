import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';

/** Prefer AppError so global middleware returns the right HTTP status (not 500). */
export function throwHttp(message: string, statusCode: number, code?: string): never {
  throw new AppError(message, statusCode, code);
}

export function assertObjectId(id: unknown, label = 'id'): string {
  const value = String(id ?? '').trim();
  if (!value) throw AppError.validation(`${label} is required`);
  if (!mongoose.Types.ObjectId.isValid(value) || String(new mongoose.Types.ObjectId(value)) !== value) {
    throw AppError.validation(`Invalid ${label}`);
  }
  return value;
}

export function toObjectId(id: string): mongoose.Types.ObjectId {
  return new mongoose.Types.ObjectId(assertObjectId(id));
}
