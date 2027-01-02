import mongoose from 'mongoose';
import { PickerWorkLocation, PickerUser } from '../picker/picker.models';
import { Store } from '../store/store.model';
import { DarkStore } from '../store/dark-store.model';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import { getBrand } from '../../config/brand';
import { logger } from '../../utils/logger';

/** Selorg's live Adyar key. Sodakku Adyar is the dark-store code DS-01. */
export const LEGACY_ADYAR_HUB_KEY = 'DS-Adyar-01';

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

type HubCodeDoc = { _id: mongoose.Types.ObjectId; code?: string | null };

/**
 * Prefer store `code` as the canonical hub key when a dark-store ObjectId or code is known.
 * HHD/handover writes `offerHubKey` as store code (e.g. DS-09); rider `currentLocationId`
 * and `picker_work_locations.warehouseKey` often store the dark-store ObjectId — without this
 * both sides never match and assignorders stays empty after packing.
 *
 * Live Chennai hubs live in `dark_stores` (DarkStore). Admin `stores` is checked too.
 */
async function canonicalLegacyAdyarHub(value: string): Promise<string | null> {
  if (value !== LEGACY_ADYAR_HUB_KEY) return null;
  if (DEFAULT_HUB_KEY === LEGACY_ADYAR_HUB_KEY) return LEGACY_ADYAR_HUB_KEY;
  return (await canonicalDarkStoreHub(DEFAULT_HUB_KEY)) || DEFAULT_HUB_KEY;
}

async function canonicalDarkStoreHub(value: string): Promise<string | null> {
  if (mongoose.isValidObjectId(value)) {
    const darkById = (await DarkStore.findById(value)
      .select('_id code isActive')
      .lean()) as (HubCodeDoc & { isActive?: boolean }) | null;
    if (darkById && darkById.isActive !== false) {
      return darkById.code ? String(darkById.code) : String(darkById._id);
    }

    const adminById = (await Store.findOne({ _id: value, type: 'dark_store', status: 'active' })
      .select('_id code')
      .lean()) as HubCodeDoc | null;
    if (adminById) return adminById.code ? String(adminById.code) : String(adminById._id);
  }

  const code = value.toUpperCase();
  const darkByCode = (await DarkStore.findOne({ code })
    .select('_id code isActive')
    .lean()) as (HubCodeDoc & { isActive?: boolean }) | null;
  if (darkByCode && darkByCode.isActive !== false && darkByCode.code) {
    return String(darkByCode.code);
  }

  const adminByCode = (await Store.findOne({
    code,
    type: 'dark_store',
    status: 'active',
  })
    .select('code')
    .lean()) as { code?: string | null } | null;
  if (adminByCode?.code) return String(adminByCode.code);

  return null;
}

async function collectStoreAliases(value: string): Promise<string[]> {
  const keys = new Set<string>([value]);
  const push = (doc: HubCodeDoc | null | undefined) => {
    if (!doc) return;
    keys.add(String(doc._id));
    if (doc.code) keys.add(String(doc.code));
  };

  if (mongoose.isValidObjectId(value)) {
    push((await DarkStore.findById(value).select('_id code').lean()) as HubCodeDoc | null);
    push(
      (await Store.findOne({ _id: value, type: 'dark_store' })
        .select('_id code')
        .lean()) as HubCodeDoc | null,
    );
  } else {
    const code = value.toUpperCase();
    push((await DarkStore.findOne({ code }).select('_id code').lean()) as HubCodeDoc | null);
    push(
      (await Store.findOne({ code, type: 'dark_store' })
        .select('_id code')
        .lean()) as HubCodeDoc | null,
    );
  }

  return [...keys];
}

/** All string forms that may appear on CustomerOrder.offerHubKey for one physical hub. */
export async function hubKeyAliases(raw?: string | null): Promise<string[]> {
  const value = String(raw || '').trim();
  if (!value) return [DEFAULT_HUB_KEY];

  const keys = new Set<string>([value]);
  const canonical = await resolveWarehouseKey(value, { fallbackToDefault: false });
  if (canonical) keys.add(canonical);
  for (const alias of await collectStoreAliases(value)) keys.add(alias);
  if (canonical && canonical !== value) {
    for (const alias of await collectStoreAliases(canonical)) keys.add(alias);
  }
  if (canonical === DEFAULT_HUB_KEY && DEFAULT_HUB_KEY !== LEGACY_ADYAR_HUB_KEY) {
    keys.add(LEGACY_ADYAR_HUB_KEY);
  }

  return [...keys];
}

export type WorkLocationRow = {
  warehouseKey: string;
  name?: string;
  address?: string;
  type?: 'warehouse' | 'darkstore';
  isActive?: boolean;
  coordinates?: { latitude?: number; longitude?: number };
  geo?: { type?: string; coordinates?: number[] };
  dispatchBays?: number;
  geofenceRadius?: number;
};

/**
 * Find the work-location row for any hub reference the apps send: store code,
 * dark-store ObjectId, or `picker_work_locations.warehouseKey`. Admin dark stores
 * are listed and synced under the Mongo id, while `resolveWarehouseKey` returns
 * the store code — looking up only the code made a listed hub fail as "not found".
 */
export async function findWorkLocationByHubRef(
  raw?: string | null,
): Promise<WorkLocationRow | null> {
  const value = String(raw || '').trim();
  if (!value) return null;

  const direct = (await PickerWorkLocation.findOne({ warehouseKey: value }).lean()) as WorkLocationRow | null;
  if (direct) return direct;

  const aliases = (await hubKeyAliases(value)).filter((alias) => alias !== value);
  const or: Record<string, unknown>[] = [];
  if (aliases.length > 0) or.push({ warehouseKey: { $in: aliases } });
  if (mongoose.isValidObjectId(value)) or.push({ _id: value });
  if (or.length === 0) return null;

  return (await PickerWorkLocation.findOne({ $or: or }).lean()) as WorkLocationRow | null;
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

  // Canonical default hub — no Mongo round-trip (offerHubKey / currentLocationId already normalized).
  if (value === DEFAULT_HUB_KEY) return DEFAULT_HUB_KEY;

  const cached = warehouseKeyMemo.get(value);
  if (cached && cached.untilMs > Date.now()) return cached.key;

  // Sodakku still has leftover Selorg hub rows keyed DS-Adyar-01. That key is Adyar DS-01.
  const fromLegacy = await canonicalLegacyAdyarHub(value);
  if (fromLegacy) return rememberWarehouseKey(value, fromLegacy);

  // Store code / ObjectId first so HHD `DS-09` and rider ObjectId location collapse together.
  const fromStore = await canonicalDarkStoreHub(value);
  if (fromStore) return rememberWarehouseKey(value, fromStore);

  const byKey = (await PickerWorkLocation.findOne({ warehouseKey: value })
    .select('warehouseKey')
    .lean()) as { warehouseKey?: string } | null;
  if (byKey?.warehouseKey) {
    const wk = String(byKey.warehouseKey);
    const storeCanon = (await canonicalDarkStoreHub(wk)) || wk;
    return rememberWarehouseKey(value, storeCanon);
  }

  if (mongoose.isValidObjectId(value)) {
    const byId = (await PickerWorkLocation.findById(value)
      .select('warehouseKey')
      .lean()) as { warehouseKey?: string } | null;
    if (byId?.warehouseKey) {
      const wk = String(byId.warehouseKey);
      const storeCanon = (await canonicalDarkStoreHub(wk)) || wk;
      return rememberWarehouseKey(value, storeCanon);
    }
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
      if (getBrand().id === 'sodakku') {
        // Admin dark stores are the source of truth. The Selorg Adyar seed is not a Sodakku hub.
        await PickerWorkLocation.updateMany(
          { warehouseKey: LEGACY_ADYAR_HUB_KEY, isActive: { $ne: false } },
          { $set: { isActive: false } },
        );
      } else {
        await PickerWorkLocation.updateOne(
          { warehouseKey: ADYAR_HUB.warehouseKey },
          { $setOnInsert: ADYAR_HUB },
          { upsert: true },
        );
      }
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
