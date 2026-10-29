import { PickerUser } from '../modules/picker/picker.models';
import { logger } from '../utils/logger';
import { refreshHhdHub } from './orderRealtime';

/** Coalesce concurrent refreshes for the same picker / HSD operator. */
const inflightByPicker = new Map<string, Promise<void>>();
const inflightByHhd = new Map<string, Promise<void>>();

const REFRESH_ATTEMPTS = 2;

/**
 * After a picker shift STARTED/COMPLETED write, refresh the linked HSD operator's
 * hub rooms. Concurrent calls for the same picker or operator share one in-flight
 * refresh. Retries once on failure so a transient error does not leave a stale hub.
 * No-op when the picker is unlinked.
 */
export async function afterPickerShiftChange(pickerId: string): Promise<void> {
  if (!pickerId) return;

  const existing = inflightByPicker.get(pickerId);
  if (existing) {
    await existing;
    return;
  }

  const work = runForPicker(pickerId).finally(() => {
    inflightByPicker.delete(pickerId);
  });
  inflightByPicker.set(pickerId, work);
  await work;
}

/**
 * Fire-and-forget wrapper for HTTP paths that must not block on socket I/O.
 * Failures are logged inside `afterPickerShiftChange` (with retry).
 */
export function scheduleAfterPickerShiftChange(pickerId: string): void {
  if (!pickerId) return;
  void afterPickerShiftChange(pickerId);
}

async function runForPicker(pickerId: string): Promise<void> {
  try {
    const picker = (await PickerUser.findById(pickerId).select('hhdUserId').lean()) as {
      hhdUserId?: unknown;
    } | null;
    const hhdUserId = picker?.hhdUserId ? String(picker.hhdUserId) : '';
    if (!hhdUserId) return;

    const existingHub = inflightByHhd.get(hhdUserId);
    if (existingHub) {
      await existingHub;
      return;
    }

    const hubWork = refreshWithRetry(hhdUserId).finally(() => {
      inflightByHhd.delete(hhdUserId);
    });
    inflightByHhd.set(hhdUserId, hubWork);
    await hubWork;
  } catch (err) {
    logger.warn('[realtime] afterPickerShiftChange failed', {
      pickerId,
      error: (err as Error).message,
    });
  }
}

async function refreshWithRetry(hhdUserId: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= REFRESH_ATTEMPTS; attempt += 1) {
    try {
      await refreshHhdHub(hhdUserId);
      return;
    } catch (err) {
      lastError = err;
      logger.warn('[realtime] hhd hub refresh attempt failed', {
        hhdUserId,
        attempt,
        error: (err as Error).message,
      });
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || 'hub refresh failed'));
}

/** Test-only: clear coalesce state between cases. */
export function __resetAfterPickerShiftChangeForTests(): void {
  inflightByPicker.clear();
  inflightByHhd.clear();
}
