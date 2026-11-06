import mongoose from 'mongoose';
import { PickerWorkLocation, PickerUser } from '../picker/picker.models';
import { Store } from '../store/store.model';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { logger } from '../../utils/logger';

/** Chennai Adyar — the live order spine hub key used by customer/HHD fulfillment. */
export const ADYAR_HUB = {
  warehouseKey: DEFAULT_HUB_KEY,
  name: 'Adyar Darkstore',
  address: 'Lattice Bridge Road, Adyar, Chennai',
  type: 'darkstore' as const,
  isActive: true,
  // Google geocode of this address. 13.0067, 80.2206 is Guindy, about 3.9 km west.
  coordinates: { latitude: 12.9985223, longitude: 80.2560061 },
  geo: { type: 'Point' as const, coordinates: [80.2560061, 12.9985223] as [number, number] },
  geofenceRadius: 250,
  dispatchBays: 8,
};

/** Short-lived successful resolveWarehouseKey memo (canonical hub keys are stable). */
const WAREHOUSE_KEY_MEMO_TTL_MS = Math.min(
  5 * 60 * 1000,
  Math.max(5_000, Number(process.env.WAREHOUSE_KEY_RESOLVE_TTL_MS) || 60_000),
);
const WAREHOUSE_KEY_MEMO_MAX = 2_000;
const warehouseKeyMemo = new Map<string, { key: string; untilMs: number }>();

/** Test-only: clear resolveWarehouseKey memo. */
export function __resetWarehouseKeyMemoForTests(): void {
  warehouseKeyMemo.clear();
}

function rememberWarehouseKey(raw: string, key: string): string {
  if (warehouseKeyMemo.size >= WAREHOUSE_KEY_MEMO_MAX) {
    const first = warehouseKeyMemo.keys().next().value;
    if (first !== undefined) warehouseKeyMemo.delete(first);
  }
  warehouseKeyMemo.set(raw, { key, untilMs: Date.now() + WAREHOUSE_KEY_MEMO_TTL_MS });
  return key;
}

/**
 * Resolve any stored hub reference (warehouseKey OR PickerWorkLocation ObjectId)
 * to the canonical warehouseKey used on CustomerOrder.offerHubKey.
 */
export async function resolveWarehouseKey(
  raw?: string | null,
  opts: { fallbackToDefault?: boolean } = {},
): Promise<string | null> {
  const value = String(raw || '').trim();
  if (!value) {
    return opts.fallbackToDefault === false ? null : DEFAULT_HUB_KEY;
  }

  // Canonical Adyar hub — no Mongo round-trip (offerHubKey / currentLocationId already normalized).
  if (value === DEFAULT_HUB_KEY) return DEFAULT_HUB_KEY;

  const cached = warehouseKeyMemo.get(value);
  if (cached && cached.untilMs > Date.now()) return cached.key;

  const byKey = (await PickerWorkLocation.findOne({ warehouseKey: value })
    .select('warehouseKey')
    .lean()) as { warehouseKey?: string } | null;
  if (byKey?.warehouseKey) return rememberWarehouseKey(value, String(byKey.warehouseKey));

  if (mongoose.isValidObjectId(value)) {
    const byId = (await PickerWorkLocation.findById(value)
      .select('warehouseKey')
      .lean()) as { warehouseKey?: string } | null;
    if (byId?.warehouseKey) return rememberWarehouseKey(value, String(byId.warehouseKey));

    // Also check admin-managed Store darkstores — their ObjectId is used as warehouseKey.
    const adminStore = (await Store.findOne({ _id: value, type: 'dark_store', status: 'active' })
      .select('_id')
      .lean()) as { _id: mongoose.Types.ObjectId } | null;
    if (adminStore) return rememberWarehouseKey(value, String(adminStore._id));
  }

  if (opts.fallbackToDefault === false) return null;
  logger.info('[hub] unresolved rider/order hub — falling back to default', {
    raw: value,
    fallback: DEFAULT_HUB_KEY,
  });
  return rememberWarehouseKey(value, DEFAULT_HUB_KEY);
}

/**
 * Ensure the Adyar operational hub exists even when Bangalore demo hubs were seeded first.
 * Once-per-process with TTL: concurrent callers share one in-flight upsert; successes are
 * memoized so rider assignorders does not write on every poll. Failures clear the memo so
 * the next call retries.
 */
const OPERATIONAL_HUBS_ENSURE_TTL_MS = Math.min(
  30 * 60 * 1000,
  Math.max(5_000, Number(process.env.OPERATIONAL_HUBS_ENSURE_TTL_MS) || 5 * 60 * 1000),
);

let operationalHubsOkUntilMs = 0;
let operationalHubsInFlight: Promise<void> | null = null;

/** Test-only: reset memo so concurrent/failure cases can be asserted in isolation. */
export function __resetOperationalHubsEnsureForTests(): void {
  operationalHubsOkUntilMs = 0;
  operationalHubsInFlight = null;
}

export async function ensureOperationalHubs(): Promise<void> {
  const now = Date.now();
  if (now < operationalHubsOkUntilMs) return;
  if (operationalHubsInFlight) return operationalHubsInFlight;

  operationalHubsInFlight = (async () => {
    try {
      await PickerWorkLocation.updateOne(
        { warehouseKey: ADYAR_HUB.warehouseKey },
        { $setOnInsert: ADYAR_HUB },
        { upsert: true },
      );
      operationalHubsOkUntilMs = Date.now() + OPERATIONAL_HUBS_ENSURE_TTL_MS;
    } catch (err) {
      operationalHubsOkUntilMs = 0;
      logger.warn('[hub] ensureOperationalHubs failed — will retry on next call', {
        error: (err as Error).message,
      });
      throw err;
    } finally {
      operationalHubsInFlight = null;
    }
  })();

  return operationalHubsInFlight;
}

/**
 * Normalize a rider's currentLocationId to warehouseKey and persist when it was an ObjectId/orphan.
 * Returns the warehouseKey used for available-order filtering.
 */
export async function normalizeRiderHubKey(pickerId: string, currentLocationId?: string | null): Promise<string> {
  await ensureOperationalHubs();
  const resolved = (await resolveWarehouseKey(currentLocationId, { fallbackToDefault: true })) || DEFAULT_HUB_KEY;
  const raw = String(currentLocationId || '').trim();
  if (raw !== resolved) {
    await PickerUser.updateOne(
      { _id: new mongoose.Types.ObjectId(pickerId) },
      { $set: { currentLocationId: resolved } },
    );
    logger.info('[hub] normalized rider currentLocationId', {
      pickerId,
      previous: raw || null,
      next: resolved,
    });
  }
  return resolved;
}
