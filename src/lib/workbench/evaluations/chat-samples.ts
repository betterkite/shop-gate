import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { releaseLabel, type AgentScope } from '@/lib/workbench/agents/contracts';
import { budget, caseSchema, pageSize, type ChatTurnChoice, type ImportedTurn } from './contracts';

const completed = ({ workspaceId, actorId }: AgentScope) => Prisma.sql`FROM workbench_chat_turns t
  JOIN workbench_chats c ON (c.workspace_id,c.actor_id,c.id)=(t.workspace_id,t.actor_id,t.chat_id)
  WHERE t.workspace_id=${workspaceId} AND t.actor_id=${actorId} AND t.status='completed' AND length(trim(t.answer))>0
    AND NOT EXISTS (SELECT 1 FROM workbench_inbound_messages m JOIN workbench_inbound_routes r
      ON (r.channel_id,r.id)=(m.channel_id,m.route_id) WHERE m.id=t.request_id
      AND r.workspace_id=t.workspace_id AND r.actor_id=t.actor_id)`;

export async function findCompletedTurns(scope: AgentScope, query: string, offset: number) {
  const rows = await prisma.$queryRaw<
    ChatTurnChoice[]
  >`SELECT t.id,c.title,t.seq,left(t.question,140) AS question
    ${completed(scope)} AND (strpos(lower(c.title),lower(${query}))>0 OR strpos(lower(t.question),lower(${query}))>0)
    ORDER BY t.finished_at DESC,t.id DESC LIMIT ${pageSize + 1} OFFSET ${offset}`;
  return { items: rows.slice(0, pageSize), nextOffset: rows.length > pageSize ? offset + pageSize : null };
}

function excerpt(value: string, limit: number) {
  const prefix = value.slice(0, limit);
  return prefix.replace(/[\uD800-\uDBFF]$/, '');
}

// The chat snapshot stores intent alongside conversation history and attachment excerpts.
const frozenIntent = z.object({ intent: z.object({ goal: z.string().optional(), acceptance: z.string().optional() }) });

function approvedContext(raw: string, hasFiles: boolean) {
  const value = raw.trim();
  if (!value) return '';
  // Legacy plain-text snapshots have no attachment descriptors or structured envelope.
  if (!value.startsWith('{') && !value.startsWith('[')) return hasFiles ? '' : value;
  let rawSnapshot: unknown;
  try {
    rawSnapshot = JSON.parse(value);
  } catch {
    return '';
  }
  const snapshot = frozenIntent.safeParse(rawSnapshot);
  if (!snapshot.success) return '';
  const { intent } = snapshot.data;
  return [
    ['目标', intent.goal],
    ['验收条件', intent.acceptance],
  ]
    .flatMap(([label, text]) =>
      typeof text === 'string' && text.isWellFormed() && !text.includes('\0') && text.trim()
        ? [label + '：' + text.trim()]
        : [],
    )
    .join('\n');
}

export async function sampleFromTurn(
  scope: AgentScope,
  turnId: string,
  includeContext = false,
): Promise<ImportedTurn> {
  const [row] = await prisma.$queryRaw<
    {
      title: string;
      seq: number;
      question: string;
      answer: string;
      context: string;
      hasFiles: boolean;
      agentId: string;
      name: string;
      version: number;
    }[]
  >`
    SELECT c.title,t.seq,t.question,t.answer,CASE WHEN ${includeContext} THEN t.context ELSE '' END AS context,
      (t.attachments <> '[]'::jsonb) AS "hasFiles",c.agent_id AS "agentId",c.agent_name AS name,c.version
    ${completed(scope)} AND t.id=${turnId}`;
  if (!row) throw new WorkbenchProblem(404, '找不到自己的已完成对话轮次。');
  const question = row.question.trim(),
    answer = row.answer.trim();
  const context = includeContext ? approvedContext(row.context, row.hasFiles) : '';
  const clipped = answer.length > budget.expected;
  const sample = caseSchema.parse({
    title: excerpt(row.title, 60) + ' · 第 ' + row.seq + ' 轮',
    instruction: excerpt(question, budget.instruction),
    context: excerpt(context, budget.context),
    checks: [{ kind: clipped ? 'contains' : 'equals', value: excerpt(answer, budget.expected) }],
  });
  return {
    sample,
    release: {
      agentId: row.agentId,
      version: row.version,
      name: row.name,
      label: releaseLabel(row.name, row.version),
    },
    clipped: clipped || sample.instruction.length < question.length || sample.context.length < context.length,
  };
}
