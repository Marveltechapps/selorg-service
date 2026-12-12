import { HHDUser } from './hhd.models';

const cache = new Map<string, { at: number; demo: boolean }>();
const TTL_MS = 30_000;

export async function isAppReviewHhdUser(userId: string): Promise<boolean> {
  const key = String(userId || '');
  if (!key) return false;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.demo;
  const user = await HHDUser.findById(key).select('isAppReviewDemo').lean();
  const demo = user?.isAppReviewDemo === true;
  cache.set(key, { at: Date.now(), demo });
  return demo;
}

export function clearAppReviewHhdCache(): void {
  cache.clear();
}
