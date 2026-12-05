import { describe, expect, it } from 'vitest';
import { nextOccurrence, scheduleSchema, type Schedule } from './schedule';

const sunday = (time: string): Schedule => ({ kind: 'weekly', time, days: [0], timezone: 'America/New_York' });
describe('automation calendar', () => {
  it('keeps an interval aligned after a late tick', () => {
    const schedule: Schedule = { kind: 'interval', minutes: 15, timezone: 'Asia/Shanghai' };
    expect(nextOccurrence(schedule, new Date('2026-12-04T09:59Z'), new Date('2026-12-04T09:00Z')).toISOString())
      .toBe('2026-12-04T10:00:00.000Z');
  });
  it('skips a nonexistent spring time, including when only Sunday is enabled', () => {
    expect(nextOccurrence(sunday('02:30'), new Date('2026-03-07T12:00Z')).toISOString()).toBe('2026-03-15T06:30:00.000Z');
  });
  it('uses only the first occurrence in a fall fold', () => {
    const first = nextOccurrence(sunday('01:30'), new Date('2026-10-31T23:00Z'));
    expect(first.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(nextOccurrence(sunday('01:30'), first).toISOString()).toBe('2026-11-08T06:30:00.000Z');
  });
  it('schedules by local day and handles fractional time zone offsets', () => {
    const schedule: Schedule = { kind: 'weekly', days: [1], timezone: 'Asia/Kathmandu', time: '00:05' };
    expect(nextOccurrence(schedule, new Date('2026-12-06T12:00Z')).toISOString()).toBe('2026-12-06T18:20:00.000Z');
  });
  it('rejects unresolvable zones, out-of-range intervals and empty weekdays', () => {
    expect(scheduleSchema.safeParse({ kind: 'interval', timezone: 'Shanghai/Bad', minutes: 10 }).success).toBe(false);
    expect(scheduleSchema.safeParse({ kind: 'interval', timezone: 'UTC', minutes: 0 }).success).toBe(false);
    expect(scheduleSchema.safeParse({ ...sunday('03:00'), days: [] }).success).toBe(false);
  });
});
