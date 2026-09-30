/**
 * Picking performance rules shared by the HSD dashboard and the Picker app, so
 * both read the same numbers off `hhd_completed_orders` and `accuracyStats`.
 */

export interface PickTimeSource {
  pickTimeSeconds?: number | null;
  pickTime?: number | null;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
}

export interface TimedPickSource extends PickTimeSource {
  targetTime?: number | null;
}

export interface AccuracyStatsSource {
  successfulUnits?: number | null;
  misScans?: number | null;
  shortPicks?: number | null;
}

export function resolvePickTimeSeconds(order: PickTimeSource): number | null {
  if (order.pickTimeSeconds != null && Number(order.pickTimeSeconds) > 0) {
    return Math.round(Number(order.pickTimeSeconds));
  }
  if (order.startedAt && order.completedAt) {
    const secs = Math.round(
      (new Date(order.completedAt).getTime() - new Date(order.startedAt).getTime()) / 1000,
    );
    if (secs > 0) return secs;
  }
  if (order.pickTime != null && Number(order.pickTime) > 0) {
    // Legacy rows store pickTime in minutes.
    return Math.round(Number(order.pickTime) * 60);
  }
  return null;
}

/** Correct units over every scan outcome that counts against the picker. */
export function accuracyRatio(stats?: AccuracyStatsSource | null): number | null {
  const successful = Number(stats?.successfulUnits || 0);
  const denom = successful + Number(stats?.misScans || 0) + Number(stats?.shortPicks || 0);
  return denom === 0 ? null : successful / denom;
}

export function accuracyPercent(stats?: AccuracyStatsSource | null): number | null {
  const ratio = accuracyRatio(stats);
  return ratio == null ? null : Math.round(ratio * 100);
}

export interface PickTimingSummary {
  /** Orders with a measurable pick time. */
  timed: number;
  averagePickTimeSeconds: number | null;
  /** Timed orders that also carry a target time. */
  slaEligible: number;
  slaMet: number;
  /** Share of eligible orders picked within `targetTime` minutes. */
  slaCompliance: number | null;
}

export function summarizePickTiming(orders: TimedPickSource[]): PickTimingSummary {
  let totalSeconds = 0;
  let timed = 0;
  let slaEligible = 0;
  let slaMet = 0;
  for (const order of orders) {
    const secs = resolvePickTimeSeconds(order);
    if (secs == null || secs <= 0) continue;
    totalSeconds += secs;
    timed += 1;
    if (order.targetTime == null || Number(order.targetTime) <= 0) continue;
    slaEligible += 1;
    if (secs <= Number(order.targetTime) * 60) slaMet += 1;
  }
  return {
    timed,
    averagePickTimeSeconds: timed > 0 ? Math.round(totalSeconds / timed) : null,
    slaEligible,
    slaMet,
    slaCompliance: slaEligible > 0 ? Math.round((slaMet / slaEligible) * 100) : null,
  };
}
