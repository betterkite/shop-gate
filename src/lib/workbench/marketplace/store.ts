import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '../access';
import {
  datesThrough,
  measures,
  rates,
  zero,
  type Counts,
  type DailyFile,
  type ReportQuery,
} from './contracts';

export async function storeDaily(workspaceId: string, actorId: string, file: DailyFile, revision: number) {
  const { store, site, day, source } = file;
  const products = [...file.products].sort((a, b) => (a.spu < b.spu ? -1 : a.spu > b.spu ? 1 : 0));
  const digest = createHash('sha256')
    .update(JSON.stringify([source, products]))
    .digest('hex');
  return prisma.$transaction(async (tx) => {
    const scope = Prisma.sql`workspace_id=${workspaceId} AND store=${store} AND site=${site} AND day=${day}::date`;
    // INSERT first so two first-time uploads also serialize on the composite key.
    const inserted =
      await tx.$executeRaw`INSERT INTO workbench_marketplace_days(workspace_id,store,site,day,source,digest,updated_by)
      VALUES(${workspaceId},${store},${site},${day}::date,${source},${digest},${actorId}) ON CONFLICT DO NOTHING`;
    const [current] = await tx.$queryRaw<
      { revision: number; digest: string }[]
    >`SELECT revision,digest FROM workbench_marketplace_days WHERE ${scope} FOR UPDATE`;
    if (!inserted && current.digest === digest)
      return { revision: current.revision, products: products.length };
    if ((inserted ? 0 : current.revision) !== revision)
      throw new WorkbenchProblem(409, '这天的日报已有更新。请先核对来源和版本，再提交修订。');
    if (!inserted) {
      await tx.$executeRaw`UPDATE workbench_marketplace_days SET revision=revision+1,source=${source},digest=${digest},updated_by=${actorId},updated_at=now() WHERE ${scope}`;
      await tx.$executeRaw`DELETE FROM workbench_marketplace_products WHERE ${scope}`;
    }
    await tx.$executeRaw`INSERT INTO workbench_marketplace_products(workspace_id,store,site,day,spu,name,impressions,clicks,orders,units)
      SELECT ${workspaceId},${store},${site},${day}::date,p.* FROM jsonb_to_recordset(${JSON.stringify(products)}::jsonb)
      AS p(spu text,name text,impressions bigint,clicks bigint,orders bigint,units bigint)`;
    return { revision: inserted ? 1 : current.revision + 1, products: products.length };
  });
}

type Day = Counts & { day: string; source: string; revision: number };
export async function availableStores(ws: string) {
  return prisma.$queryRaw<
    { store: string; site: string }[]
  >`SELECT DISTINCT store,site FROM workbench_marketplace_days WHERE workspace_id=${ws} ORDER BY store,site`;
}

export async function marketplaceReport(ws: string, q: ReportQuery) {
  return prisma.$transaction(
    async (tx) => {
      const scope = Prisma.sql`workspace_id=${ws} AND store=${q.store} AND site=${q.site}`;
      const [latest] = await tx.$queryRaw<
        { day: string | null }[]
      >`SELECT to_char(max(day),'YYYY-MM-DD') AS day FROM workbench_marketplace_days WHERE ${scope}`;
      if (!latest.day) throw new WorkbenchProblem(404, '当前空间没有这家店铺和站点的日报。');
      const end = q.end ?? latest.day,
        days = datesThrough(end, q.days);
      const within = Prisma.sql`day BETWEEN ${days[0]}::date AND ${end}::date`;
      const series = await tx.$queryRaw<Day[]>`WITH sums AS (
      SELECT day, SUM(impressions)::float8 impressions,SUM(clicks)::float8 clicks,SUM(orders)::float8 orders,SUM(units)::float8 units
      FROM workbench_marketplace_products WHERE ${scope} AND ${within} GROUP BY day)
      SELECT to_char(d.day,'YYYY-MM-DD') AS day,d.source,d.revision,COALESCE(s.impressions,0)::float8 impressions,
        COALESCE(s.clicks,0)::float8 clicks,COALESCE(s.orders,0)::float8 orders,COALESCE(s.units,0)::float8 units
      FROM (SELECT * FROM workbench_marketplace_days WHERE ${scope} AND ${within}) d LEFT JOIN sums s USING(day) ORDER BY d.day`;
      const ranked = await tx.$queryRaw<
        (Counts & { spu: string; name: string })[]
      >`SELECT spu,(array_agg(name ORDER BY day DESC))[1] AS name,
      SUM(impressions)::float8 impressions,SUM(clicks)::float8 clicks,SUM(orders)::float8 orders,SUM(units)::float8 units
      FROM workbench_marketplace_products WHERE ${scope} AND ${within} GROUP BY spu ORDER BY orders DESC,units DESC,spu
      LIMIT 21 OFFSET ${(q.page - 1) * 20}`;
      const byDay = new Map(series.map((r) => [r.day, r]));
      const totals = zero();
      for (const row of series) for (const k of measures) totals[k] += row[k];
      return {
        store: q.store,
        site: q.site,
        start: days[0],
        end,
        days: q.days,
        reported: series.length,
        totals: { ...totals, ...rates(totals) },
        series: days.map((day) => ({ day, report: byDay.get(day) ?? null })),
        ranking: ranked.slice(0, 20).map((row) => ({ ...row, ...rates(row) })),
        more: ranked.length > 20,
        page: q.page,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
