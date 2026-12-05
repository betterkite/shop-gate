import { compareTraffic } from './compare';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../scripts/checks/isolated-postgres.mjs';
import { marketplaceReport, storeDaily } from './store';
import { dailyFile } from './contracts';
vi.mock('@/lib/auth/access', () => ({ getAuthSession: async () => null }));
let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const v = Reflect.get(db, key);
        return typeof v === 'function' ? v.bind(db) : v;
      },
    },
  ),
}));
describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'marketplace daily source and ranking',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      fixture = await openWorkbenchDatabase(['20261205131007_marketplace_daily']);
      db = new PrismaClient({ datasourceUrl: fixture.url });
    }, 60000);
    afterAll(async () => {
      await db?.$disconnect();
      await fixture?.close();
    });
    it('compares all products across adjacent complete periods and withholds conclusions when missing reports', async () => {
      const ws = randomUUID();
      const scope = { store: '示例店', site: '美国' };
      for (let day = 1; day <= 14; day++) {
        const products = Array.from({ length: 24 }, (_, i) => ({
          spu: 's' + String(i).padStart(2, '0'),
          name: '商品' + i,
          impressions: day <= 7 ? 100 : 120 + i,
          clicks: day <= 7 || i === 0 ? 20 : 10,
          orders: 0,
          units: 0,
        }));
        products[0].impressions = 100;
        await storeDaily(
          ws,
          'owner',
          { ...scope, day: '2026-11-' + String(day).padStart(2, '0'), source: '完整日报', products },
          0,
        );
      }
      await storeDaily(ws, 'owner', { ...scope, day: '2026-11-16', source: '完整日报', products: [] }, 0);
      const q = { ...scope, days: 7 as const, page: 1 };
      const result = await compareTraffic(ws, q);
      expect(result.periods).toEqual({
        priorStart: '2026-11-01',
        priorEnd: '2026-11-07',
        currentStart: '2026-11-08',
        currentEnd: '2026-11-14',
      });
      expect(result.sources).toHaveLength(14);
      expect(result.missing).toEqual([]);
      expect(result.products).toHaveLength(20);
      expect(result.products[0]).toMatchObject({
        spu: 's23',
        priorImpressions: 700,
        currentImpressions: 1001,
        priorRate: 0.2,
      });
      expect(result.more).toBe(true);
      const second = await compareTraffic(ws, { ...q, end: '2026-11-14', page: 2 });
      expect(second.products.map((x) => x.spu)).toEqual(['s03', 's02', 's01']);
      const gap = await compareTraffic(ws, { ...q, end: '2026-11-16' });
      expect(gap.missing).toEqual(['2026-11-15']);
      expect(gap.products).toEqual([]);
      await expect(compareTraffic('other', q)).rejects.toThrow('没有');
      await expect(compareTraffic('other', { ...q, end: '2026-11-14' })).rejects.toThrow('没有');
    });
    it('keeps missing dates, zero days, weighted rates and every product across pages', async () => {
      const store = '示例店',
        site = '美国',
        ws = randomUUID();
      const file = dailyFile.parse({
        store,
        site,
        day: '2026-11-24',
        source: '完整日报',
        products: Array.from({ length: 21 }, (_, i) => ({
          spu: 'spu-' + i,
          name: '商品 ' + i,
          impressions: 100,
          clicks: 50,
          orders: i,
          units: i,
        })),
      });
      const latest = { ...file, day: '2026-11-29', products: [] };
      expect((await storeDaily(ws, 'owner', file, 0)).revision).toBe(1);
      expect((await storeDaily(ws, 'owner', file, 0)).revision).toBe(1);
      await storeDaily(ws, 'owner', latest, 0);
      const q = { store, site, days: 7 as const, page: 1 };
      const result = await marketplaceReport(ws, q);
      expect(result.end).toBe('2026-11-29');
      expect(result.reported).toBe(2);
      expect(result.series[0].report).toBeNull();
      expect(result.series.at(-1)?.report?.orders).toBe(0);
      expect(result.totals.clickRate).toBe(0.5);
      expect(result.ranking[0].spu).toBe('spu-20');
      expect(result.more).toBe(true);
      expect((await marketplaceReport(ws, { ...q, page: 2 })).ranking).toHaveLength(1);
      await expect(marketplaceReport('other', q)).rejects.toThrow('没有');
      await expect(storeDaily(ws, 'owner', { ...file, source: '修订日报' }, 0)).rejects.toThrow('版本');
      expect((await storeDaily(ws, 'owner', { ...file, source: '修订日报' }, 1)).revision).toBe(2);
    });
  },
);
