import { prisma } from '@/lib/db/client';
import { z } from 'zod';
import type { Cell, EvaluationCall } from './contracts';

const model = z.string().regex(/^[A-Za-z0-9_.:/-]{1,191}$/);
const tokens = z.number().int().nonnegative();
const callRecord = z.object({
  model,
  reportedModel: model.optional(),
  stage: z.enum(['planning', 'execution', 'acceptance']),
  attempt: z.number().int().positive(),
  turn: z.number().int().positive(),
  usageReported: z.boolean(),
  usageSource: z.enum(['estimated', 'cache_estimated', 'mixed']).optional(),
  inputTokens: tokens,
  outputTokens: tokens,
  cachedInputTokens: tokens.optional(),
});

export function callReceipts(raw: unknown): EvaluationCall[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const result = callRecord.safeParse(item);
    if (!result.success) return [];
    const {
      model,
      reportedModel,
      stage,
      turn,
      attempt,
      usageReported,
      usageSource,
      inputTokens,
      outputTokens,
      cachedInputTokens,
    } = result.data;
    return [
      {
        model,
        reportedModel,
        stage,
        turn,
        attempt,
        ...(usageReported && {
          usageSource: usageSource ?? ('provider' as const),
          inputTokens,
          outputTokens,
          cachedInputTokens,
        }),
      },
    ];
  });
}

export async function reportCells(workspaceId: string, runId: string, actorId?: string): Promise<Cell[]> {
  const rows = await prisma.$queryRaw<
    (Omit<Cell, 'calls' | 'recordedTokens'> & { rawCalls: unknown; recordedTokens: number | null })[]
  >`
    SELECT c.ordinal,c.state,c.output,c.checks,c.score,c.failure,e.metadata->'calls' AS "rawCalls",op.tokens::float8 AS "recordedTokens"
    FROM workbench_evaluation_cells c JOIN workbench_evaluation_runs r ON r.id=c.run_id
    LEFT JOIN workbench_agent_operations op ON op.workspace_id=r.workspace_id AND op.actor_id=r.actor_id AND op.actor_id=${actorId ?? null}
      AND op.operation_id=('evaluation:' || r.id || ':' || c.ordinal::text)
      AND op.agent_id=(r.snapshot->'releases'->(c.ordinal % jsonb_array_length(r.snapshot->'releases'))->>'agentId')
      AND op.version::text=(r.snapshot->'releases'->(c.ordinal % jsonb_array_length(r.snapshot->'releases'))->>'version')
    LEFT JOIN usage_events e ON e.source_id=op.id AND e.source_type='workbench_agent' AND e.metric='agent.requests.daily'
    WHERE r.workspace_id=${workspaceId} AND c.run_id=${runId} ORDER BY c.ordinal`;
  return rows.map(({ rawCalls, recordedTokens, ...cell }) => {
    const calls = callReceipts(rawCalls);
    return {
      ...cell,
      calls,
      recordedTokens: recordedTokens || (calls.some((c) => c.inputTokens !== undefined) ? 0 : null),
    };
  });
}
