/** Process-local ids so Socket.IO can reach the review apps without a hub broadcast. */
const actors: { riderId: string | null; hhdUserId: string | null; pickerId: string | null } = {
  riderId: null,
  hhdUserId: null,
  pickerId: null,
};

export function rememberAppReviewActors(next: {
  riderId?: string | null;
  hhdUserId?: string | null;
  pickerId?: string | null;
}): void {
  if (next.riderId) actors.riderId = next.riderId;
  if (next.hhdUserId) actors.hhdUserId = next.hhdUserId;
  if (next.pickerId) actors.pickerId = next.pickerId;
}

export function appReviewActors(): { riderId: string | null; hhdUserId: string | null; pickerId: string | null } {
  return { ...actors };
}
