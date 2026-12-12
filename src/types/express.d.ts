import 'express';

export type LocationType = 'warehouse' | 'darkstore';

/**
 * The location boundary an admin identity is confined to, resolved server-side at login from
 * the user's assigned locations and carried in the JWT. `mode: 'global'` bypasses location
 * filtering entirely; `mode: 'location'` is constrained to the listed keys, and an empty key
 * list means *no access* — never a default location.
 */
export interface AdminScope {
  mode: 'global' | 'location';
  /** Which location classes this role may touch at all. */
  types: LocationType[];
  /** Canonical warehouse keys this user may read/write. */
  warehouseKeys: string[];
  /** Canonical dark-store keys this user may read/write. */
  storeIds: string[];
  /** Default landing location for the UI. */
  primary: { type: LocationType; key: string } | null;
}

export interface AdminAuthUser {
  userId: string;
  email?: string;
  roleId?: string;
  role?: string;
  /** Custom role the grants come from (`role` is then its base system role). */
  customRoleId?: string;
  name?: string;
  permissions: string[];
  assignedStores: string[];
  primaryStoreId?: string;
  /** Derived from `scope.primary` for convenience; `scope` is the authority. */
  warehouseKey?: string;
  hubKey?: string;
  scope: AdminScope;
}

export interface CustomerAuthUser {
  _id: string;
  profile?: Record<string, unknown>;
}

export interface HHDAuthUser {
  id: string;
  mobile: string;
  role: string;
  isAppReviewDemo?: boolean;
}

/**
 * Rider (picker) identity resolved by picker.auth.middleware.ts. The fields are the
 * ones every rider handler needs for authorization and hub scoping, so they are
 * loaded once instead of re-queried per service call.
 */
export interface PickerAuthUser {
  id: string;
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE' | 'REJECTED' | 'SUSPENDED' | 'BLOCKED' | 'DELETION_PENDING';
  deliveryMode: 'standard' | 'bulk';
  /** Present when auth loaded vehicleType — used to reuse offer-list mode without a second findById. */
  vehicleType?: string | null;
  currentLocationId?: string | null;
  activeShiftId?: string | null;
  isOnline: boolean;
  /** ISO onlineSince from auth read — goOnline idempotent path reuses without a second findById. */
  onlineSince?: string | null;
  workforceRole?: 'picker' | 'rider' | null;
  isAppReviewDemo?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      id: string;
      /** Set by middleware/auth.middleware.ts `authenticateAdmin` (dashboard JWT). */
      user?: AdminAuthUser;
      /** Set by middleware/rbac.middleware.ts `rbacGuard` once the central policy has authorized the request. */
      rbac?: { authorized: boolean; modules: string[]; action: string };
      /** Set by middleware/auth.middleware.ts `authenticateCustomer` / `optionalCustomerAuth`. */
      customer?: CustomerAuthUser;
      /** Set by hhd.auth.middleware.ts `protect` (HHD device JWT). */
      hhdUser?: HHDAuthUser;
      /** Set by picker/picker.auth.middleware.ts `authenticatePicker` (rider JWT). */
      pickerId?: string;
      /** Set alongside `pickerId`; the rider's authorization-relevant state. */
      picker?: PickerAuthUser;
      /**
       * Lean PickerUser from auth (Phase 28). Profile/go-online handlers reuse this to avoid
       * a second primary findById. Do not mutate across requests; treat as request-scoped.
       */
      pickerDoc?: Record<string, unknown>;
      /**
       * Effective location key for this request, set by scope.middleware.ts `requireScope`.
       * `null` means an unfiltered (global-scope) read. Handlers must use this instead of any
       * caller-supplied storeId/warehouseKey.
       */
      locationKey?: string | null;
      /** Which location class `locationKey` belongs to. */
      locationType?: LocationType;
      rawBody?: Buffer;
    }
  }
}
