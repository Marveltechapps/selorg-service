import { getBrandId } from './brand';

/**
 * Whether uploads should go to S3.
 * Selorg keeps the historical rule: both access key and secret must be set.
 * Sodakku may omit both keys and use the AWS default chain (IAM role).
 */
export function hasS3Credentials(): boolean {
  const id = String(process.env.AWS_ACCESS_KEY_ID || '').trim();
  const secret = String(process.env.AWS_SECRET_ACCESS_KEY || '').trim();
  if (id && secret) return true;
  if (id || secret) return false;
  return getBrandId() === 'sodakku';
}

/** Local disk fallback is allowed for Selorg always, and for Sodakku outside production. */
export function allowLocalUploadFallback(): boolean {
  if (getBrandId() !== 'sodakku') return true;
  return String(process.env.NODE_ENV || '').trim().toLowerCase() !== 'production';
}
