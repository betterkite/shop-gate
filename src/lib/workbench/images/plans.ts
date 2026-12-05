import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { missing } from './assets';
import {
  historyPageSize,
  planInput,
  purposes,
  type ImageScope,
  type Plan,
  type PlanInput,
} from './contracts';
import { newImageSettings } from '../model-defaults/store';
import { defaultQuality, type ImageSettings } from './settings';

type StoredPlan = Omit<Plan, 'createdAt' | 'expiresAt'> & { createdAt: Date; expiresAt: Date };
const fields = Prisma.sql`id, series_id AS "seriesId", parent_id AS "parentId", version, purpose, reference_ids AS "referenceIds",
  instructions, prompt, size, model, provider,
  COALESCE(image_quality, CASE provider WHEN 'openai-images' THEN 'low' ELSE 'provider' END) AS quality, defaults_revision AS "defaultsRevision", upstream_request_id AS "upstreamId", estimate_cents AS "estimateCents", cap_cents AS "capCents", actual_cents AS "actualCents",
  receipt_id AS "receiptId", disputed_cents AS "disputedCents", state, message, created_at AS "createdAt", expires_at AS "expiresAt"`;
function fromRow(row: StoredPlan): Plan {
  return { ...row, createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString() };
}
export function owned(s: ImageScope) {
  return Prisma.sql`workspace_id = ${s.workspaceId} AND actor_id = ${s.actorId}`;
}
export async function getPlan(
  s: ImageScope,
  id: string,
  db: Prisma.TransactionClient = prisma,
  lock = false,
) {
  const [row] = await db.$queryRaw<StoredPlan[]>`SELECT ${fields} FROM workbench_image_plans
    WHERE ${owned(s)} AND id = ${id} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!row) throw missing();
  return fromRow(row);
}
export async function listPlans(s: ImageScope, offset = 0, seriesId?: string, pendingOnly = false) {
  const order = seriesId
    ? Prisma.sql`version DESC NULLS LAST, created_at DESC, id`
    : Prisma.sql`created_at DESC, id`;
  const rows = await prisma.$queryRaw<
    StoredPlan[]
  >`SELECT ${fields} FROM workbench_image_plans WHERE ${owned(s)}
    ${seriesId ? Prisma.sql`AND series_id = ${seriesId}` : Prisma.empty}
    ${pendingOnly ? Prisma.sql`AND confirmed_at IS NOT NULL AND actual_cents IS NULL` : Prisma.empty}
    ORDER BY ${order} LIMIT ${historyPageSize + 1} OFFSET ${offset}`;
  return { plans: rows.slice(0, historyPageSize).map(fromRow), hasMore: rows.length > historyPageSize };
}
export async function createPlan(
  s: ImageScope,
  input: PlanInput,
  suppliedSettings?: ImageSettings,
  toolKey: string | null = null,
  budgetOperationId?: string,
) {
  const spec = planInput.parse(input);
  const settings = suppliedSettings ?? await newImageSettings(s);
  const parent = spec.kind === 'revise' ? await getPlan(s, spec.parentId) : null;
  if (parent && parent.state !== 'complete') throw new WorkbenchProblem(409, '只有已生成的版本可用于修改。');
  const origin = budgetOperationId ?? (parent ? (await prisma.$queryRaw<{ origin: string | null }[]>
    `SELECT budget_operation_id AS origin FROM workbench_image_plans WHERE ${owned(s)} AND id=${parent.id}`)[0]?.origin : null);
  if (origin) {
    if (settings.provider !== 'gateway-v1') throw new WorkbenchProblem(422, '该生图服务不支持限额运行。');
    const linked = await prisma.$queryRaw`SELECT id FROM workbench_agent_operations
      WHERE id=${origin} AND ${owned(s)} AND turn_budget_id IS NOT NULL`;
    if (!Array.isArray(linked) || !linked.length) throw missing();
  }
  const refs = spec.kind === 'generate' ? spec.referenceIds : parent!.referenceIds;
  const purpose = spec.kind === 'generate' ? spec.purpose : parent!.purpose;
  if (refs.length) {
    const [matches] = await prisma.$queryRaw<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM workbench_image_references
      WHERE ${owned(s)} AND id IN (${Prisma.join(refs)})`;
    if (matches.count !== refs.length) throw missing();
  }
  const storedRefs = refs.length
    ? Prisma.sql`ARRAY[${Prisma.join(refs)}]::text[]`
    : Prisma.sql`ARRAY[]::text[]`;
  const id = randomUUID();
  const { size, direction } = purposes[purpose];
  const prompt = [
    parent
      ? '以所选成图版本为底图修改。'
      : refs.length
        ? '依据所选商品照片生成一张商品图片。'
        : '按用户的文字描述生成一张商品示意图。',
    direction,
    refs.length ? '用原始参考图核对商品的颜色、结构、数量和标识。' : '',
    spec.instructions,
  ]
    .filter(Boolean)
    .join('\n');
  const [row] = await prisma.$queryRaw<StoredPlan[]>`INSERT INTO workbench_image_plans
    (id, workspace_id, actor_id, series_id, parent_id, purpose, instructions, prompt, size, reference_ids, model, image_quality, defaults_revision, estimate_cents, cap_cents, tool_key, provider, provider_binding, budget_operation_id)
    VALUES (${id}, ${s.workspaceId}, ${s.actorId}, ${parent?.seriesId ?? id}, ${parent?.id ?? null}, ${purpose},
      ${spec.instructions}, ${prompt}, ${size}, ${storedRefs}, ${settings.model}, ${defaultQuality(settings)}, ${settings.defaultsRevision ?? null},
      ${settings.estimateCents}, ${settings.capCents}, ${toolKey}, ${settings.provider}, ${settings.binding}, ${origin ?? null})
    ON CONFLICT (workspace_id, actor_id, tool_key) DO NOTHING RETURNING ${fields}`;
  if (row) return fromRow(row);
  const [prior] = await prisma.$queryRaw<
    StoredPlan[]
  >`SELECT ${fields} FROM workbench_image_plans WHERE ${owned(s)} AND tool_key = ${toolKey}
    AND budget_operation_id IS NOT DISTINCT FROM ${origin ?? null}::text`;
  if (
    !prior ||
    prior.parentId !== (parent?.id ?? null) ||
    prior.purpose !== purpose ||
    prior.instructions !== spec.instructions ||
    JSON.stringify(prior.referenceIds) !== JSON.stringify(refs)
  )
    throw new WorkbenchProblem(409, '同一工具操作已用于其他方案。');
  return fromRow(prior);
}
