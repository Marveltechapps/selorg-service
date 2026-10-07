import mongoose, { Schema, Document } from 'mongoose';

/**
 * Shared dashboard login credential store — ported from legacy `vendor/models/User.js`.
 * Despite the path, this is NOT vendor-specific: admin/darkstore/warehouse/rider/finance/
 * merch/production/vendor dashboards all authenticate against this same `users` collection
 * (see legacy `admin/services/authService.js`). Kept faithful to the legacy collection name
 * so a future dashboard login port (vendor, darkstore, etc.) reads/writes the same rows.
 *
 * Registered as mongoose model `'User'` (not `'AdminUser'`) to match legacy — the separate
 * `AdminUser` model (see `admin-directory.model.ts`) is the HR/employee-directory record,
 * a different collection kept in sync via `admin-users.service.ts`.
 */
export interface IDashboardLoginUser extends Document {
  email: string;
  password: string;
  name?: string;
  role: string;
  assignedStores: string[];
  primaryStoreId?: string;
  hubKey?: string;
  /** Custom `Role` this login's grants come from; `role` then holds the base role's login role. */
  customRoleId?: mongoose.Types.ObjectId | null;
  metadata?: Record<string, unknown>;
  /**
   * Operations Admin / Rider Manager only: when true the user is confined to the assigned
   * stores / warehouses instead of seeing every location. Ignored for other roles.
   */
  restrictToAssignment?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DashboardLoginUserSchema = new Schema<IDashboardLoginUser>(
  {
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    name: { type: String },
    role: { type: String, default: 'admin' },
    assignedStores: [{ type: String }],
    primaryStoreId: { type: String },
    hubKey: { type: String, trim: true },
    customRoleId: { type: Schema.Types.ObjectId, ref: 'Role', default: null, index: true },
    metadata: Schema.Types.Mixed,
    restrictToAssignment: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export const DashboardLoginUser =
  (mongoose.models.User as mongoose.Model<IDashboardLoginUser>) ||
  mongoose.model<IDashboardLoginUser>('User', DashboardLoginUserSchema);
