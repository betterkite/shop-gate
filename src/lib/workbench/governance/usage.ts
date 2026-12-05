import { z } from 'zod';
import { prisma } from '@/lib/db/client';

export const dateRange = z
  .strictObject({ start: z.iso.date(), end: z.iso.date() })
  .refine(
    (r) => r.start <= r.end && Date.parse(r.end) - Date.parse(r.start) <= 365 * 86400000,
    '请选择一年以内的日期范围。',
  );
export function recentRange(today = new Date()) {
  return {
    start: new Date(today.getTime() - 29 * 86400000).toISOString().slice(0, 10),
    end: today.toISOString().slice(0, 10),
  };
}
export function overallCacheUsage(rows: { cached: number; cacheInputs: number; cacheKnown: number }[]) {
  let hits = 0, knownInput = 0, knownCalls = 0;
  for (const row of rows) {
    hits += row.cached;
    knownInput += row.cacheInputs;
    knownCalls += row.cacheKnown;
  }
  return { hits, knownInput, knownCalls, percent: knownInput > 0 ? (100 * hits) / knownInput : null };
}

export async function spaceUsage(ws: string, range: z.infer<typeof dateRange>) {
  const from = new Date(range.start + 'T00:00:00Z'),
    until = new Date(Date.parse(range.end + 'T00:00:00Z') + 86400000);
  const [breakdown, [text], [image]] = await prisma.$transaction(
    [
      prisma.$queryRaw<
        {
          model: string;
          stage: string;
          calls: number;
          unknown: number;
          inputs: number;
          outputs: number;
          cacheInputs: number;
          cached: number;
          cacheKnown: number;
          estimatedYuan: number;
          priced: number;
        }[]
      >`
      WITH samples AS (
        SELECT c->>'model' model,COALESCE(c->>'stage','execution') stage,
          (c->>'usageReported')::boolean reported,(c->>'inputTokens')::bigint i,(c->>'outputTokens')::bigint o,
          (c->>'cachedInputTokens')::bigint h,op.rate_snapshot->(c->>'model') rate
        FROM workbench_agent_operations op JOIN usage_events e ON e.source_id=op.id
          AND e.source_type='workbench_agent' AND e.metric='agent.requests.daily'
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.metadata->'calls')='array'
          THEN e.metadata->'calls' ELSE '[]'::jsonb END) c
        WHERE op.workspace_id=${ws} AND op.started_at>=${from} AND op.started_at<${until}
        UNION ALL
        SELECT COALESCE(b.reported_model,'实际模型未知'), 'studio', b.usage IS NOT NULL,
          (b.usage->>'inputTokens')::bigint,(b.usage->>'outputTokens')::bigint,(b.usage->>'cachedInputTokens')::bigint,
          CASE WHEN b.meter_final AND e.metadata->>'estimatedYuan' IS NOT NULL THEN e.metadata->'rate' END
        FROM workbench_studio_builds b LEFT JOIN usage_events e ON e.source_id=b.request_id
          AND e.source_type='studio_build' AND e.metric='agent.requests.daily'
        WHERE b.workspace_id=${ws} AND b.invoked AND b.started_at>=${from} AND b.started_at<${until}
      ), priced AS (SELECT *,reported AND rate IS NOT NULL AND
        (h IS NOT NULL OR rate->'cached'=rate->'input') AS can_price FROM samples)
      SELECT model,stage,count(*)::int calls,count(*) FILTER(WHERE NOT reported)::int AS unknown,
        COALESCE(sum(i) FILTER(WHERE reported),0)::float8 inputs,COALESCE(sum(o) FILTER(WHERE reported),0)::float8 outputs,
        COALESCE(sum(i) FILTER(WHERE reported AND h IS NOT NULL),0)::float8 AS "cacheInputs",
        COALESCE(sum(h) FILTER(WHERE reported AND h IS NOT NULL),0)::float8 cached,
        count(*) FILTER(WHERE reported AND h IS NOT NULL)::int AS "cacheKnown",count(*) FILTER(WHERE can_price)::int priced,
        COALESCE(sum(((i-COALESCE(h,0))*(rate->>'input')::numeric+COALESCE(h,0)*(rate->>'cached')::numeric+o*(rate->>'output')::numeric)/1000000)
          FILTER(WHERE can_price),0)::float8 AS "estimatedYuan"
      FROM priced GROUP BY model,stage ORDER BY model,stage`,
      prisma.$queryRaw<
        { runs: number; tokens: number }[]
      >`SELECT count(*)::int runs,COALESCE(sum(tokens),0)::float8 tokens
      FROM (
        SELECT tokens FROM workbench_agent_operations WHERE workspace_id=${ws} AND started_at>=${from} AND started_at<${until}
        UNION ALL
        SELECT (usage->>'totalTokens')::bigint FROM workbench_studio_builds WHERE workspace_id=${ws}
          AND invoked AND started_at>=${from} AND started_at<${until}
      ) text_runs`,
      prisma.$queryRaw<
        { attempts: number; completed: number; unsettled: number; zero: number; cents: number }[]
      >`SELECT count(*)::int attempts,
      count(*) FILTER(WHERE state='complete')::int completed,count(*) FILTER(WHERE actual_cents IS NULL)::int unsettled,
      count(*) FILTER(WHERE actual_cents=0)::int zero, COALESCE(sum(actual_cents),0)::float8 cents FROM workbench_image_plans
      WHERE workspace_id=${ws} AND confirmed_at>=${from} AND confirmed_at<${until}`,
    ],
    { isolationLevel: 'RepeatableRead' },
  );
  return { breakdown, text, image, cache: overallCacheUsage(breakdown) };
}
