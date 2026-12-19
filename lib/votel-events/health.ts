// Synchronization health, pure over the counts the store reports.
import type { HealthCounts } from './store.ts';

export interface HealthThresholds { maxSilenceMinutes: number; maxUnappliedMinutes: number; maxRejected: number }
export const DEFAULT_THRESHOLDS: HealthThresholds = { maxSilenceMinutes: 60, maxUnappliedMinutes: 15, maxRejected: 0 };

export type HealthStatus = 'ok' | 'silent' | 'lagging' | 'rejecting' | 'never_received';
export interface HealthReport { status: HealthStatus; reasons: string[]; counts: HealthCounts }

export function evaluateHealth(c: HealthCounts, now: Date, t: HealthThresholds = DEFAULT_THRESHOLDS): HealthReport {
  const reasons: string[] = [];
  const mins = (d: Date) => (now.getTime() - d.getTime()) / 60000;
  if (!c.lastReceivedAt) return { status: 'never_received', reasons: ['no events received yet'], counts: c };
  let status: HealthStatus = 'ok';
  if (c.rejected > t.maxRejected) { status = 'rejecting'; reasons.push(`${c.rejected} rejected events`); }
  if (c.oldestUnappliedAt && mins(c.oldestUnappliedAt) > t.maxUnappliedMinutes) { status = 'lagging'; reasons.push('events waiting to be applied'); }
  if (mins(c.lastReceivedAt) > t.maxSilenceMinutes) { status = 'silent'; reasons.push(`no events for ${Math.floor(mins(c.lastReceivedAt))} min`); }
  return { status, reasons, counts: c };
}
