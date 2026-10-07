import type { Request } from 'express';
import { recordAuditLog, type AuditLogEntry } from '../../services/audit.service';

export type FieldChanges = Record<string, { from: unknown; to: unknown }>;

/** Audit entry stamped with the signed-in admin, IP and user agent of the request. */
export function auditAdminAction(req: Request, entry: Omit<AuditLogEntry, 'userId' | 'ipAddress' | 'userAgent'>): Promise<void> {
  return recordAuditLog({
    ...entry,
    userId: req.user?.userId,
    ipAddress: req.ip,
    userAgent: req.get('user-agent'),
  });
}

/** Old → new for each key whose value actually changes. */
export function diffFields(before: Record<string, unknown>, after: Record<string, unknown>): FieldChanges {
  const changes: FieldChanges = {};
  for (const [key, to] of Object.entries(after)) {
    const from = before[key] ?? null;
    if (JSON.stringify(from) !== JSON.stringify(to ?? null)) changes[key] = { from, to: to ?? null };
  }
  return changes;
}
