import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { HHDUser } from './hhd.models';

export type HhdSocketClaims = {
  id: string;
  sid: string;
  typ: string;
};

/**
 * Shared HSD access-token checks for Socket.IO handshake (mirrors REST `protect`).
 * Throws Error with message AUTH_REQUIRED on any rejection.
 */
export async function verifyHhdAccessToken(
  token: string,
  secret: string,
): Promise<HhdSocketClaims> {
  if (!token) throw new Error('AUTH_REQUIRED');

  let decoded: { id?: string; sid?: string; typ?: string };
  try {
    decoded = jwt.verify(token, secret) as { id?: string; sid?: string; typ?: string };
  } catch {
    throw new Error('AUTH_REQUIRED');
  }

  if (!decoded?.id) throw new Error('AUTH_REQUIRED');

  const typ = String(decoded.typ || '').toLowerCase();
  if (typ === 'hhd_refresh') throw new Error('AUTH_REQUIRED');
  if (typ && typ !== 'hhd') throw new Error('AUTH_REQUIRED');

  if (mongoose.connection.readyState !== 1) throw new Error('AUTH_REQUIRED');

  const user = await HHDUser.findById(decoded.id).select('isActive sessionToken').lean() as {
    isActive?: boolean;
    sessionToken?: string | null;
  } | null;

  if (!user) throw new Error('AUTH_REQUIRED');
  if (user.isActive === false) throw new Error('AUTH_REQUIRED');
  if (!user.sessionToken || !decoded.sid || decoded.sid !== user.sessionToken) {
    throw new Error('AUTH_REQUIRED');
  }

  return { id: String(decoded.id), sid: String(decoded.sid), typ: typ || 'hhd' };
}
