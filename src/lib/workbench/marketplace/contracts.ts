import { z } from 'zod';

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => s.isWellFormed() && !/[\x00-\x1f]/.test(s));
const count = z.number().int().nonnegative().max(2_147_483_647);
export const businessDay = z.iso.date().refine((d) => d >= '2000-01-01' && d <= '2199-12-31');
export const dimensions = z.object({ store: text(80), site: text(40) });
export const product = z.strictObject({
  spu: text(100),
  name: text(160),
  impressions: count,
  clicks: count,
  orders: count,
  units: count,
});
export const maxDailyProducts = 10000;
export const dailyFile = dimensions
  .extend({ day: businessDay, source: text(200), products: z.array(product).max(maxDailyProducts) })
  .strict()
  .refine(
    (r) => new Set(r.products.map((p) => p.spu)).size === r.products.length,
    '同一日报的商品编号必须唯一。',
  );
export const windowInput = dimensions
  .extend({
    days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
    end: businessDay.optional(),
    page: z.number().int().min(1).max(100000).default(1),
  })
  .strict();
export type DailyFile = z.infer<typeof dailyFile>;
export type ReportQuery = z.output<typeof windowInput>;
export interface Counts {
  impressions: number;
  clicks: number;
  orders: number;
  units: number;
}
export const zero = (): Counts => ({ impressions: 0, clicks: 0, orders: 0, units: 0 });
export const measures = ['impressions', 'clicks', 'orders', 'units'] as const;
export function rates(c: Counts) {
  return {
    clickRate: c.impressions ? c.clicks / c.impressions : null,
    orderRate: c.clicks ? c.orders / c.clicks : null,
  };
}
export function datesThrough(last: string, count: number) {
  const end = Date.parse(last + 'T00:00:00Z');
  return Array.from({ length: count }, (_, i) =>
    new Date(end - (count - 1 - i) * 86_400_000).toISOString().slice(0, 10),
  );
}
