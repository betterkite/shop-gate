import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '../access';
import { datesThrough, type ReportQuery } from './contracts';

type Ranked = {
  spu: string;
  name: string;
  priorImpressions: number;
  currentImpressions: number;
  priorClicks: number;
  currentClicks: number;
};

// Compute on all reported SPUs before paging so a product can qualify even if it was
// absent from both top-selling lists. Both periods and their revisions share one snapshot.
export function compareTraffic(workspaceId: string, query: ReportQuery) {
  return prisma.$transaction(
    async (tx) => {
      const { store, site, days, page } = query;
      const scope = Prisma.sql`workspace_id=${workspaceId} AND store=${store} AND site=${site}`;
      let end = query.end;
      if (!end) {
        const [latest] = await tx.$queryRaw<{ day: string | null }[]>`
        WITH reported AS (SELECT day, day-(row_number() OVER (ORDER BY day))::integer AS island
          FROM workbench_marketplace_days WHERE ${scope}),
        spans AS (SELECT max(day) AS last_day, count(*) AS length FROM reported GROUP BY island)
        SELECT to_char(COALESCE(max(last_day) FILTER (WHERE length>=${2 * days}),max(last_day)),'YYYY-MM-DD') AS day FROM spans`;
        if (!latest.day) throw new WorkbenchProblem(404, '当前空间没有这家店铺和站点的日报。');
        end = latest.day;
      }
      const dates = datesThrough(end, 2 * days);
      const start = dates[0],
        division = dates[days];
      const within = Prisma.sql`day BETWEEN ${start}::date AND ${end}::date`;
      const sources = await tx.$queryRaw<{ day: string; source: string; revision: number }[]>`
      SELECT to_char(day,'YYYY-MM-DD') AS day,source,revision FROM workbench_marketplace_days
      WHERE ${scope} AND ${within} ORDER BY day`;
      if (query.end && !sources.length) {
        const [known] = await tx.$queryRaw<{ exists: boolean }[]>`SELECT EXISTS(
          SELECT 1 FROM workbench_marketplace_days WHERE ${scope}) AS exists`;
        if (!known.exists) throw new WorkbenchProblem(404, '当前空间没有这家店铺和站点的日报。');
      }
      const available = new Set(sources.map((row) => row.day));
      const missing = dates.filter((day) => !available.has(day));
      const periods = {
        priorStart: start,
        priorEnd: dates[days - 1],
        currentStart: division,
        currentEnd: end,
      };
      const rows = missing.length
        ? []
        : await tx.$queryRaw<Ranked[]>`
      WITH periods AS (
        SELECT spu,(array_agg(name ORDER BY day DESC))[1] AS name,
          sum(impressions) FILTER (WHERE day<${division}::date) AS prev_pv,
          sum(impressions) FILTER (WHERE day>=${division}::date) AS curr_pv,
          sum(clicks) FILTER (WHERE day<${division}::date) AS prev_clicks,
          sum(clicks) FILTER (WHERE day>=${division}::date) AS curr_clicks
        FROM workbench_marketplace_products WHERE ${scope} AND ${within} GROUP BY spu)
      SELECT spu,name,prev_pv::float8 AS "priorImpressions",curr_pv::float8 AS "currentImpressions",
        prev_clicks::float8 AS "priorClicks",curr_clicks::float8 AS "currentClicks" FROM periods
      WHERE prev_pv>0 AND curr_pv>prev_pv AND curr_clicks*prev_pv<prev_clicks*curr_pv
      ORDER BY (curr_pv-prev_pv) DESC,spu LIMIT 21 OFFSET ${(page - 1) * 20}`;
      return {
        store,
        site,
        days,
        page,
        periods,
        sources,
        missing,
        more: rows.length > 20,
        products: rows
          .slice(0, 20)
          .map((row) => ({
            ...row,
            priorRate: row.priorClicks / row.priorImpressions,
            currentRate: row.currentClicks / row.currentImpressions,
          })),
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
