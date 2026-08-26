import 'express';

export interface AdminAuthUser {
  userId: string;
  email?: string;
  roleId?: string;
  role?: string;
  name?: string;
  permissions: string[];
  assignedStores: string[];
  primaryStoreId?: string;
  warehouseKey?: string;
  hubKey?: string;
}

export interface CustomerAuthUser {
  _id: string;
  profile?: Record<string, unknown>;
}

export interface HHDAuthUser {
  id: string;
  mobile: string;
  role: string;
}

declare global {
  namespace Express {
    interface Request {
      id: string;
      /** Set by middleware/auth.middleware.ts `authenticateAdmin` (dashboard JWT). */
      user?: AdminAuthUser;
      /** Set by middleware/auth.middleware.ts `authenticateCustomer` / `optionalCustomerAuth`. */
      customer?: CustomerAuthUser;
      /** Set by hhd.auth.middleware.ts `protect` (HHD device JWT). */
      hhdUser?: HHDAuthUser;
      rawBody?: Buffer;
    }
  }
}
