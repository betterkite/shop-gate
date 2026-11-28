import type { RetailRunPlan } from '@/lib/domains/retail/workspace';

type Window = NonNullable<RetailRunPlan['window']>;
const DAY = 86_400_000;

function day(value: string): string {
  const stamp = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(stamp.getTime()) || stamp.toISOString().slice(0, 10) !== value) {
    throw new Error('无法识别日期，请使用年-月-日格式。');
  }
  return value;
}

function checked(start: string, end: string): Window {
  if (day(start) > day(end)) throw new Error('开始日期不能晚于结束日期。');
  return { start, end };
}

function recentStart(end: string, count: number, unit: string): string {
  const after = new Date(Date.parse(end + 'T00:00:00Z') + DAY);
  if (unit === 'day' || unit === 'week') {
    after.setUTCDate(after.getUTCDate() - count * (unit === 'week' ? 7 : 1));
  } else {
    const months = count * (unit === 'quarter' ? 3 : unit === 'year' ? 12 : 1);
    const target = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth() - months, 1));
    const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0));
    target.setUTCDate(Math.min(after.getUTCDate(), last.getUTCDate()));
    return target.toISOString().slice(0, 10);
  }
  return after.toISOString().slice(0, 10);
}

export function resolveRetailAnalysisWindow(
  plan: Pick<RetailRunPlan, 'window' | 'queryRewrite' | 'timeRange'>,
  available: Window,
): Window {
  if (plan.window) return checked(plan.window.start, plan.window.end);
  checked(available.start, available.end);
  const range = plan.queryRewrite?.timeRange;
  if (range?.unit === 'data_window') return available;
  if (range?.unit === 'date_range') {
    const year = available.end.slice(0, 4);
    const parts = [...range.label.matchAll(/(?:(\d{4})[-年])?(\d{1,2})[-月](\d{1,2})日?/g)];
    const hasRangeSeparator = /至|到|[~～]/.test(range.label);
    if (parts.length === 2 || (parts.length === 1 && !hasRangeSeparator)) {
      const dates = parts.map(([, y, m, d]) => day(`${y ?? year}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`));
      return checked(dates[0], dates[dates.length - 1]);
    }
    if (/窗口(末日|最后一天)/.test(range.label)) return checked(available.end, available.end);
    throw new Error('请补充要分析的起止日期。');
  }
  const count = range?.value ?? (!range && plan.timeRange?.includes('最近 9 天') ? 9 : null);
  if (count === null && !range) return available;
  if (count === null || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('请补充要分析的起止日期。');
  }
  const first = recentStart(available.end, count, range?.unit ?? 'day');
  return checked(first < available.start ? available.start : first, available.end);
}
