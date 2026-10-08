import { canonicalRoleKey, type RoleKey } from '../../config/rbac';
import { buildScopeForUser } from '../admin/admin-scope.service';
import { AdminDirectoryUser } from '../admin/admin-directory.model';
import { DashboardLoginUser } from '../admin/admin-login.model';
import { resolvePermissionsForRole } from '../admin/rbac.service';
import type { RecipientCandidate } from './admin-inbox.policy';

const CACHE_MS = 20_000;
let cached: { at: number; rows: RecipientCandidate[] } | null = null;

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function metaIds(meta: Record<string, unknown> | undefined, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) out.push(...stringList(meta?.[key]));
  return [...new Set(out)];
}

export function clearRecipientCache(): void {
  cached = null;
}

/** Active dashboard logins, with the same permission and location scope used at sign-in. */
export async function loadRecipientCandidates(): Promise<RecipientCandidate[]> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rows;

  const [logins, directories] = await Promise.all([
    DashboardLoginUser.find({})
      .select('email name role assignedStores primaryStoreId hubKey restrictToAssignment customRoleId metadata')
      .lean(),
    AdminDirectoryUser.find({}).select('email status metadata').lean(),
  ]);

  const directoryByEmail = new Map(directories.map((row) => [String(row.email || '').toLowerCase(), row]));
  const rows: RecipientCandidate[] = [];

  for (const login of logins) {
    const email = String(login.email || '').toLowerCase();
    if (!email) continue;
    const directory = directoryByEmail.get(email);
    if (directory && directory.status !== 'active') continue;
    const role = String(login.role || '');
    const customRoleId = login.customRoleId ? String(login.customRoleId) : null;
    const permissions = resolvePermissionsForRole(role, [], customRoleId);
    const scope = await buildScopeForUser({
      role,
      assignedStores: login.assignedStores || [],
      primaryStoreId: login.primaryStoreId || '',
      hubKey: login.hubKey || '',
      restrictToAssignment: Boolean(login.restrictToAssignment),
    });
    const meta = {
      ...(directory?.metadata as Record<string, unknown> | undefined),
      ...(login.metadata as Record<string, unknown> | undefined),
    };
    rows.push({
      userId: String(login._id),
      email,
      name: String(login.name || ''),
      role,
      roleKey: canonicalRoleKey(role) as RoleKey | null,
      permissions,
      scope,
      stallIds: metaIds(meta, 'stallId', 'stallIds'),
      zoneIds: metaIds(meta, 'zoneId', 'zoneIds'),
    });
  }

  cached = { at: Date.now(), rows };
  return rows;
}
