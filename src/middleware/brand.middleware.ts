import type { Request, Response, NextFunction } from 'express';
import { DEFAULT_BRAND, resolveBrandForRequest, type BrandKey } from '../config/brands';
import { ResponseFormatter } from '../utils/response';
import { logger } from '../utils/logger';

/**
 * Attaches `req.brand` from the request Origin (web) or Host (native apps, which send no Origin),
 * matched exactly against each partner brand's server-side BRAND_ORIGINS / BRAND_API_HOSTS.
 * Anything else — including a client-supplied brand header or query — resolves to Selorg, so
 * existing traffic is untouched.
 *
 * A partner-brand request is refused until tenant isolation is approved and switched on (see
 * tenancy/). Origin and Host only select a tenant; the tenant claim in a verified token is what
 * binds a session to it (tenancy/tokenTenant.ts).
 */
export function brandContext(req: Request, res: Response, next: NextFunction): void {
  const brand = resolveBrandForRequest(req.headers.origin, req.headers.host);
  if (brand === DEFAULT_BRAND) {
    req.brand = brand;
    return next();
  }

  logger.warn('Partner brand request refused: brand data isolation not enabled', {
    requestId: req.id,
    brand: brand ?? 'conflicting',
    path: req.path,
  });
  res
    .status(503)
    .json(ResponseFormatter.error(`${brand ?? 'This brand'} is not enabled on this service`, 503, null, { appCode: 'BRAND_NOT_ENABLED' }));
}

/**
 * The same refusal for socket.io handshakes, which never pass through Express middleware.
 * Returns the brand to serve, or null when the handshake must be refused.
 */
export function socketBrand(origin: string | undefined, host?: string | undefined): BrandKey | null {
  const brand = resolveBrandForRequest(origin, host);
  if (brand === DEFAULT_BRAND) return brand;
  logger.warn('Partner brand socket refused: brand data isolation not enabled', { brand: brand ?? 'conflicting' });
  return null;
}
