import { CronExpressionParser } from 'cron-parser';
import type { z } from 'zod';
import type { scheduleTriggerConfig } from '@studio/node-registry';

export type ScheduleConfig = z.infer<typeof scheduleTriggerConfig>;

export interface RepeatSpec {
  /** Cron pattern (preferred: timezone-aware and aligned to wall-clock boundaries). */
  pattern?: string;
  /** Fixed interval in ms when the interval cannot be expressed as cron. */
  every?: number;
  tz: string;
  startDate?: Date;
  /** Human readable description, e.g. "Every 6 hours". */
  description: string;
}

const UNIT_MS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000, weeks: 7 * 86_400_000 } as const;

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isValidCron(expr: string, tz = 'UTC'): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  try {
    CronExpressionParser.parse(expr, { tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Convert schedule node config into a repeat specification. Intervals that
 * divide evenly into the next larger unit become cron patterns so that runs
 * happen at predictable times (e.g. every 6 hours => 00:00, 06:00, 12:00, 18:00).
 */
export function toRepeatSpec(cfg: ScheduleConfig): RepeatSpec {
  const tz = cfg.timezone || 'UTC';
  if (!isValidTimezone(tz)) throw new Error(`Invalid IANA timezone "${tz}"`);
  const startDate = cfg.startDate ? new Date(cfg.startDate) : undefined;
  if (startDate && Number.isNaN(startDate.getTime())) throw new Error('Invalid start date');
  const base = { tz, ...(startDate ? { startDate } : {}) };

  if (cfg.mode === 'cron') {
    if (!isValidCron(cfg.cronExpression, tz)) throw new Error(`Invalid cron expression "${cfg.cronExpression}"`);
    return { ...base, pattern: cfg.cronExpression.trim(), description: `Cron "${cfg.cronExpression.trim()}" (${tz})` };
  }

  const n = cfg.interval;
  const plural = (u: string) => (n === 1 ? u : `${n} ${u}s`);
  switch (cfg.intervalUnit) {
    case 'minutes':
      if (60 % n === 0) return { ...base, pattern: n === 1 ? '* * * * *' : `*/${n} * * * *`, description: `Every ${plural('minute')}` };
      break;
    case 'hours':
      if (24 % n === 0) return { ...base, pattern: n === 1 ? '0 * * * *' : `0 */${n} * * *`, description: `Every ${plural('hour')}` };
      break;
    case 'days':
      if (n === 1) return { ...base, pattern: '0 0 * * *', description: 'Every day at 00:00' };
      break;
    case 'weeks':
      if (n === 1) return { ...base, pattern: '0 0 * * 1', description: 'Every Monday at 00:00' };
      break;
  }
  return { ...base, every: n * UNIT_MS[cfg.intervalUnit], description: `Every ${plural(cfg.intervalUnit.replace(/s$/, ''))}` };
}

/** Compute the next `count` run times after `from`. */
export function nextRunTimes(spec: RepeatSpec, from: Date = new Date(), count = 1): Date[] {
  const after = spec.startDate && spec.startDate > from ? new Date(spec.startDate.getTime() - 1) : from;
  const out: Date[] = [];
  if (spec.pattern) {
    const it = CronExpressionParser.parse(spec.pattern, { currentDate: after, tz: spec.tz });
    for (let i = 0; i < count; i++) out.push(it.next().toDate());
    return out;
  }
  const every = spec.every!;
  const anchor = spec.startDate?.getTime() ?? 0;
  let next = anchor + Math.floor((after.getTime() - anchor) / every + 1) * every;
  for (let i = 0; i < count; i++) {
    out.push(new Date(next));
    next += every;
  }
  return out;
}

/**
 * Idempotency key for a scheduled run. Two scheduler instances that fire for
 * the same slot produce the same key, so the unique DB constraint lets only
 * one execution through.
 */
export function scheduledIdempotencyKey(workflowId: string, slot: Date): string {
  return `schedule:${workflowId}:${slot.toISOString()}`;
}
