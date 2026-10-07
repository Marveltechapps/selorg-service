import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { hasGrant } from '../../config/rbac';
import { DashboardLoginUser } from './admin-login.model';
import { AdminDirectoryUser } from './admin-directory.model';
import { resolvePermissionsForRole } from './rbac.service';

export type ReviewerModule = 'picker-approvals' | 'rider-approvals';

export interface DocumentReviewer {
  id: string;
  name: string;
  email: string;
  role: string;
  /** True when the reviewer is scoped to the worker's store (otherwise a global reviewer). */
  storeMatch: boolean;
}

/** Snapshot stored on the application when a reviewer is assigned. */
export interface AssignedReviewer {
  id: string;
  name: string;
  email: string;
  assignedAt: Date;
  assignedBy: string | null;
  assignedByName: string | null;
}

type LoginRow = {
  _id: mongoose.Types.ObjectId;
  name?: string;
  email: string;
  role?: string;
  customRoleId?: mongoose.Types.ObjectId | null;
  assignedStores?: string[];
  primaryStoreId?: string;
  hubKey?: string;
};

function canReview(login: LoginRow, moduleId: ReviewerModule): boolean {
  const permissions = resolvePermissionsForRole(login.role, [], login.customRoleId ? String(login.customRoleId) : null);
  return hasGrant(permissions, moduleId, 'approve') || hasGrant(permissions, moduleId, 'edit');
}

function storesOf(login: LoginRow): string[] {
  return [...(login.assignedStores ?? []), login.primaryStoreId, login.hubKey]
    .filter((s): s is string => Boolean(s))
    .map((s) => s.trim().toLowerCase());
}

/**
 * Dashboard users who may review this worker's documents: an active login
 * whose role grants approve/edit on the approvals module, and who is either
 * global (no store scope) or scoped to the worker's store.
 */
export async function listAuthorizedReviewers(moduleId: ReviewerModule, storeKey?: string | null): Promise<DocumentReviewer[]> {
  const logins = (await DashboardLoginUser.find({})
    .select('_id name email role customRoleId assignedStores primaryStoreId hubKey')
    .limit(1000)
    .lean()) as unknown as LoginRow[];
  const emails = logins.map((l) => String(l.email).toLowerCase());
  const directory = (await AdminDirectoryUser.find({ email: { $in: emails } }).select('email status').lean()) as Array<{ email: string; status?: string }>;
  const statusByEmail = new Map(directory.map((d) => [String(d.email).toLowerCase(), d.status]));
  const store = String(storeKey || '').trim().toLowerCase();

  const rows: DocumentReviewer[] = [];
  for (const login of logins) {
    const status = statusByEmail.get(String(login.email).toLowerCase());
    if (status && status !== 'active') continue;
    if (!canReview(login, moduleId)) continue;
    const stores = storesOf(login);
    const storeMatch = Boolean(store) && stores.includes(store);
    if (stores.length && store && !storeMatch) continue; // scoped to a different store
    rows.push({
      id: String(login._id),
      name: login.name || login.email,
      email: login.email,
      role: login.role || '',
      storeMatch,
    });
  }
  return rows.sort((a, b) => Number(b.storeMatch) - Number(a.storeMatch) || a.name.localeCompare(b.name));
}

/** Validates that `reviewerId` may review for this module/store and returns the snapshot to store. */
export async function resolveAssignedReviewer(
  moduleId: ReviewerModule,
  reviewerId: string,
  storeKey: string | null | undefined,
  actor: { id?: string | null; name?: string | null },
): Promise<AssignedReviewer> {
  if (!mongoose.isValidObjectId(reviewerId)) throw AppError.badRequest('Select a reviewer from the list');
  const allowed = await listAuthorizedReviewers(moduleId, storeKey);
  const match = allowed.find((r) => r.id === reviewerId);
  if (!match) throw AppError.badRequest('That user is not authorised to review these documents');
  return {
    id: match.id,
    name: match.name,
    email: match.email,
    assignedAt: new Date(),
    assignedBy: actor.id ?? null,
    assignedByName: actor.name ?? null,
  };
}
