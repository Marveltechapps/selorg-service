import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../utils/AppError';
import { ResponseFormatter } from '../utils/response';
import { isAllowedOrigin } from '../config/cors';
import { appConfig } from '../config/env';

interface MongoDuplicateKeyError extends Error {
  code?: number | string;
  keyValue?: Record<string, unknown>;
}

interface MongooseValidationError extends Error {
  name: 'ValidationError';
  errors?: Record<string, { message: string }>;
}

function applyCorsHeadersIfAllowed(req: Request, res: Response) {
  const origin = req.headers.origin;
  if (!origin || !isAllowedOrigin(origin)) return;
  if (res.getHeader('Access-Control-Allow-Origin')) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
}

/** Global error handler. Must be registered last, after all routes. */
export function errorHandlerMiddleware(err: Error, req: Request, res: Response, _next: NextFunction): void {
  applyCorsHeadersIfAllowed(req, res);
  const isDevelopment = !appConfig.isProduction;

  let message = err.message || 'Internal server error';
  let statusCode = err instanceof AppError ? err.statusCode : 500;
  let details: unknown = null;

  const msg = String(err.message || '');
  if (
    msg.includes('buffering timed out') ||
    msg.includes('before initial connection is complete') ||
    (err.name === 'MongooseError' && msg.includes('Cannot call'))
  ) {
    message = 'Database is not available. Please ensure MongoDB is running and MONGO_URI is correct.';
    statusCode = 503;
  }

  if (err.name === 'ValidationError') {
    const validationErrors = Object.entries((err as MongooseValidationError).errors || {}).map(([field, e]) => ({
      field,
      message: e.message,
    }));
    res.status(422).json(ResponseFormatter.validationError(validationErrors, 'Validation failed'));
    return;
  }

  if (err.name === 'CastError') {
    message = `Invalid value provided`;
    statusCode = 400;
  }

  const dupErr = err as MongoDuplicateKeyError;
  if (dupErr.code === 11000) {
    const field = Object.keys(dupErr.keyValue || {})[0] || 'field';
    message = `${field} already exists`;
    statusCode = 409;
  }

  if (err.name === 'UnauthorizedError') {
    message = 'Invalid or expired token';
    statusCode = 401;
  }
  if (err.name === 'JsonWebTokenError') {
    message = 'Invalid token';
    statusCode = 401;
  }
  if (err.name === 'TokenExpiredError') {
    message = 'Token expired';
    statusCode = 401;
  }

  console.error('[ERROR]', {
    timestamp: new Date().toISOString(),
    url: req.url,
    method: req.method,
    statusCode,
    message,
    userId: req.user?.userId,
    stack: isDevelopment ? err.stack : undefined,
  });

  if (isDevelopment) {
    details = { stack: err.stack, name: err.name, ...(err instanceof AppError && err.details ? { validationDetails: err.details } : {}) };
  }

  res.status(statusCode).json(ResponseFormatter.error(message, statusCode, details));
}

/** 404 handler. Register after all routes, before errorHandlerMiddleware. */
export function notFoundMiddleware(req: Request, res: Response): void {
  res.status(404).json(ResponseFormatter.notFound('Route', req.originalUrl));
}

function shouldSkipEnvelope(req: Request): boolean {
  if (appConfig.disableApiEnvelope) return true;
  const p = req.path || '';
  if (p === '/health' || p === '/healthz' || p.startsWith('/health/') || p === '/metrics' || p.startsWith('/api-docs')) {
    return true;
  }
  return p.includes('/webhooks/') || p.includes('/callback');
}

/**
 * Normalizes any `res.json({...})` call to the standard envelope
 * (`{ success, message, data, error, pagination, timestamp }`) when a
 * controller returns a raw object instead of using ResponseFormatter directly.
 */
export function apiEnvelopeMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (shouldSkipEnvelope(req)) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    const status = res.statusCode || 200;

    if (body === undefined || body === null) {
      return originalJson(ResponseFormatter.success(null, status >= 400 ? 'Error' : 'Success'));
    }
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      return originalJson(body);
    }
    if (typeof body === 'object') {
      const record = body as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(record, 'success')) {
        return originalJson(body);
      }
      if (status >= 400) {
        const errorField = record.error;
        const msg =
          (typeof record.message === 'string' && record.message.trim() && record.message.trim()) ||
          (typeof errorField === 'object' && errorField !== null && (errorField as Record<string, unknown>).message
            ? String((errorField as Record<string, unknown>).message)
            : null) ||
          (typeof errorField === 'string' && errorField.trim() && errorField !== 'Bad Request' && errorField.trim()) ||
          'Request failed';
        return originalJson(ResponseFormatter.error(msg, status));
      }
      return originalJson(ResponseFormatter.success(body, 'Success'));
    }
    return originalJson(body);
  }) as Response['json'];

  next();
}
