/** How long a confirmed hub move stays marked on the dashboard. */
export const HUB_CHANGE_DENOTE_MS = 7 * 24 * 60 * 60 * 1000;

export interface HubChangeRequestDoc {
  status?: 'pending' | 'approved' | 'rejected' | null;
  fromHubKey?: string | null;
  toHubKey?: string | null;
  reason?: string | null;
  requestedAt?: Date | string | null;
  decisionNote?: string | null;
}

export interface HubChangeNoticeDoc {
  fromHubKey?: string | null;
  toHubKey?: string | null;
  changedAt?: Date | string | null;
  source?: 'request' | 'admin' | null;
  acknowledgedAt?: Date | string | null;
}

export interface HubChangeCarrier {
  hubChangeRequest?: HubChangeRequestDoc | null;
  hubChangeNotice?: HubChangeNoticeDoc | null;
}

export interface HubChangeRequestView {
  toHubKey: string;
  toHubName: string;
  fromHubName: string | null;
  reason: string;
  requestedAt: string;
}

export interface HubChangeNoticeView {
  fromHubName: string | null;
  toHubName: string;
  changedAt: string;
  source: 'request' | 'admin';
  acknowledged: boolean;
  /** Shown on the dashboard until the worker confirms it, and for 7 days after. */
  denoted: boolean;
}

export interface HubChangeView {
  pending: boolean;
  request: HubChangeRequestView | null;
  notice: HubChangeNoticeView | null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function label(names: Map<string, string>, key?: string | null): string | null {
  const raw = String(key || '').trim();
  if (!raw) return null;
  return names.get(raw) || raw;
}

export function noticeIsDenoted(notice: HubChangeNoticeDoc | null | undefined, now = Date.now()): boolean {
  if (!notice?.toHubKey || !notice.changedAt) return false;
  const changedAt = new Date(notice.changedAt).getTime();
  if (Number.isNaN(changedAt)) return false;
  if (!notice.acknowledgedAt) return true;
  const age = now - changedAt;
  return age >= 0 && age < HUB_CHANGE_DENOTE_MS;
}

export function collectHubKeys(user: HubChangeCarrier | null | undefined): string[] {
  const keys = [
    user?.hubChangeRequest?.fromHubKey,
    user?.hubChangeRequest?.toHubKey,
    user?.hubChangeNotice?.fromHubKey,
    user?.hubChangeNotice?.toHubKey,
  ];
  return [...new Set(keys.map((key) => String(key || '').trim()).filter(Boolean))];
}

export function summarizeHubChange(
  user: HubChangeCarrier | null | undefined,
  names: Map<string, string> = new Map(),
  now = Date.now(),
): HubChangeView {
  const request = user?.hubChangeRequest;
  const pending = request?.status === 'pending' && Boolean(request.toHubKey);
  const requestedAt = pending ? iso(request?.requestedAt) : null;
  const notice = user?.hubChangeNotice;
  const denoted = noticeIsDenoted(notice, now);
  const changedAt = denoted ? iso(notice?.changedAt) : null;
  return {
    pending: Boolean(pending && requestedAt),
    request: pending && requestedAt && request?.toHubKey
      ? {
          toHubKey: request.toHubKey,
          toHubName: label(names, request.toHubKey) || request.toHubKey,
          fromHubName: label(names, request.fromHubKey),
          reason: String(request.reason || '').trim(),
          requestedAt,
        }
      : null,
    notice: denoted && changedAt && notice?.toHubKey
      ? {
          fromHubName: label(names, notice.fromHubKey),
          toHubName: label(names, notice.toHubKey) || notice.toHubKey,
          changedAt,
          source: notice.source === 'request' ? 'request' : 'admin',
          acknowledged: Boolean(notice.acknowledgedAt),
          denoted: true,
        }
      : null,
  };
}
