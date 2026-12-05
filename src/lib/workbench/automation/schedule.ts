import { z } from 'zod';

const timezone = z.string().trim().min(1).max(80).refine(value => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, '时区无效');

export const scheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('interval'), timezone,
    minutes: z.number().int().min(1).max(525600),
  }).strict(),
  z.object({
    kind: z.literal('weekly'), timezone,
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    days: z.array(z.number().int().min(0).max(6)).min(1).max(7)
      .refine(days => new Set(days).size === days.length),
  }).strict(),
]);

export type Schedule = z.infer<typeof scheduleSchema>;

const DAY = 86_400_000;
const HOUR = 3_600_000;

function wallClock(format: Intl.DateTimeFormat, instant: number) {
  const parts: Record<string, number> = {};
  for (const part of format.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

// Treat local calendar fields as UTC to do calendar arithmetic. Resolve the
// resulting wall time against offsets on both sides of a timezone transition.
export function nextOccurrence(schedule: Schedule, after: Date, anchor = after): Date {
  if (schedule.kind === 'interval') {
    const period = schedule.minutes * 60_000;
    const periods = Math.floor((after.getTime() - anchor.getTime()) / period) + 1;
    return new Date(anchor.getTime() + periods * period);
  }
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const midnight = Math.floor(wallClock(format, after.getTime()) / DAY) * DAY;
  const [hour, minute] = schedule.time.split(':').map(Number);
  // Include the following week if this week's only local time falls in a DST gap.
  for (let day = midnight; day <= midnight + 15 * DAY; day += DAY) {
    if (!schedule.days.includes(new Date(day).getUTCDay())) continue;
    const local = day + hour * HOUR + minute * 60_000;
    const candidates = [-DAY, 0, DAY].map(delta => {
      const sample = local + delta;
      return local - (wallClock(format, sample) - sample);
    }).filter(candidate => wallClock(format, candidate) === local);
    // The first instant owns an ambiguous wall time. A missing wall time is skipped.
    if (!candidates.length) continue;
    const first = Math.min(...candidates);
    if (first > after.getTime()) return new Date(first);
  }
  throw new Error('无法计算下一次触发时间');
}
