/**
 * One process today does HTTP and background jobs. More than one copy would
 * double-charge reconciliations and shift jobs. Split them with INSTANCE_ROLE:
 *   all    — current single-process behavior (default)
 *   api    — HTTP and sockets only
 *   worker — Mongo plus background jobs, no public port
 */
export type InstanceRole = 'all' | 'api' | 'worker';

export function resolveInstanceRole(raw: string | undefined = process.env.INSTANCE_ROLE): InstanceRole {
  const value = String(raw || 'all').trim().toLowerCase();
  if (value === 'api' || value === 'worker' || value === 'all') return value;
  return 'all';
}

export function runsHttp(role: InstanceRole = resolveInstanceRole()): boolean {
  return role !== 'worker';
}

export function runsBackgroundJobs(role: InstanceRole = resolveInstanceRole()): boolean {
  return role !== 'api';
}
