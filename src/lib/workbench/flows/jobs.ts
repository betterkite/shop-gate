import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { FlowError, triggerSchema } from './design';
import { enqueueFlow, type Actor } from './store';
import type { RunStatus } from './types';

type Tx = Prisma.TransactionClient;
export const jobRequest = triggerSchema
  .pick({ flowId: true, version: true, input: true, idempotencyKey: true })
  .strict();
const externalId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
export const canvasRegistration = z.strictObject({ externalId });
export const canvasRequest = z.strictObject({
  sessionId: z.uuid(),
  commandId: externalId,
  baseVersion: z.number().int().min(0).max(2147483646),
  imageIds: z
    .array(z.uuid())
    .max(4)
    .refine((ids) => new Set(ids).size === ids.length)
    .default([]),
});
type CanvasRequest = z.infer<typeof canvasRequest>;
type Job = { id: string; flowId: string; version: number; status: RunStatus; result: string | null };
type ImageLink = { planId: string; seriesId: string; version: number; sha256: string };
type Receipt = {
  id: string;
  jobId: string;
  sessionId: string;
  commandId: string;
  version: number;
  result: string;
  createdAt: Date;
};

const jobColumns = Prisma.sql`r.id, r.flow_id AS "flowId", r.version, r.status, r.output AS result`;
const jobRuns = Prisma.sql`workbench_flow_jobs j JOIN workbench_flow_runs r
  ON (j.workspace_id, j.actor_id, j.run_id) = (r.workspace_id, r.actor_id, r.id)`;
const owner = (scope: Actor) =>
  Prisma.sql`j.workspace_id = ${scope.workspaceId} AND j.actor_id = ${scope.actorId}`;
const receiptFields = Prisma.sql`id, run_id AS "jobId", session_id AS "sessionId", command_id AS "commandId", version, result, created_at AS "createdAt"`;

async function findJob(tx: Tx, scope: Actor, jobId: string, lock = false, serviceBinding?: string) {
  const [job] = await tx.$queryRaw<Job[]>`SELECT ${jobColumns} FROM ${jobRuns}
    WHERE ${owner(scope)} AND j.run_id = ${jobId}
    ${serviceBinding ? Prisma.sql`AND r.service_binding = ${serviceBinding}` : Prisma.empty} ${lock ? Prisma.sql`FOR UPDATE OF j` : Prisma.empty}`;
  if (!job) throw new FlowError('当前成员在此空间没有这项作业', 404);
  return job;
}

export async function submitJob(scope: Actor, request: z.infer<typeof jobRequest>, serviceBinding?: string) {
  return prisma.$transaction(async (tx) => {
    // Serialize retries before allocating the internal queue key, independently of browser/automation keys.
    const requestKey = JSON.stringify([serviceBinding?.split('.')[0] ?? null, request.idempotencyKey]);
    const lock = JSON.stringify(['external-flow-job', scope.workspaceId, scope.actorId, requestKey]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
    const [prior] = await tx.$queryRaw<
      (Job & { input: string; binding: string | null })[]
    >`SELECT ${jobColumns}, r.input,
      ${serviceBinding ? Prisma.sql`r.service_binding` : Prisma.sql`NULL::text`} AS binding FROM ${jobRuns}
      WHERE ${owner(scope)} AND j.request_key = ${requestKey}`;
    if (prior) {
      if (serviceBinding && prior.binding !== serviceBinding)
        throw new FlowError('该请求属于已变更的服务授权', 409);
      if (
        prior.flowId !== request.flowId ||
        prior.version !== request.version ||
        prior.input !== request.input
      ) {
        throw new FlowError('请求标识已用于另一项作业', 409);
      }
      return { id: prior.id, flowId: prior.flowId, version: prior.version, status: prior.status };
    }
    const run = await enqueueFlow(
      { ...request, ...scope, idempotencyKey: 'external-job:' + randomUUID() },
      tx,
      serviceBinding,
    );
    await tx.$executeRaw`INSERT INTO workbench_flow_jobs (workspace_id, actor_id, run_id, request_key)
      VALUES (${scope.workspaceId}, ${scope.actorId}, ${run.id}, ${requestKey})`;
    return { id: run.id, flowId: request.flowId, version: request.version, status: 'pending' as const };
  });
}

async function receiptFor(tx: Tx, scope: Actor, jobId: string) {
  const [receipt] = await tx.$queryRaw<Receipt[]>`SELECT ${receiptFields} FROM workbench_flow_canvas_receipts
    WHERE workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId} AND run_id = ${jobId}`;
  if (!receipt) return null;
  const images = await tx.$queryRaw<
    ImageLink[]
  >`SELECT plan_id AS "planId", series_id AS "seriesId", image_version AS version, sha256
    FROM workbench_flow_canvas_images WHERE workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId}
    AND receipt_id = ${receipt.id} ORDER BY position`;
  return { ...receipt, images };
}

export function getJob(scope: Actor, id: string, serviceBinding?: string) {
  return prisma.$transaction(
    async (tx) => {
      const job = await findJob(tx, scope, id, false, serviceBinding);
      return { ...job, receipt: await receiptFor(tx, scope, id) };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

type CanvasSession = { id: string; externalId: string };

export function registerCanvas(scope: Actor, externalId: string) {
  return prisma.$transaction(async (tx) => {
    // The external identifier is local to this owner. Only the server issues the binding ID.
    await tx.$executeRaw`INSERT INTO workbench_flow_canvas_sessions (id, workspace_id, actor_id, external_id)
      VALUES (${randomUUID()}, ${scope.workspaceId}, ${scope.actorId}, ${externalId})
      ON CONFLICT (workspace_id, actor_id, external_id) DO NOTHING`;
    const [session] = await tx.$queryRaw<
      CanvasSession[]
    >`SELECT id, external_id AS "externalId" FROM workbench_flow_canvas_sessions
      WHERE workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId} AND external_id = ${externalId}`;
    return session;
  });
}

async function ownedCanvas(tx: Tx, scope: Actor, id: string, lock = false) {
  const [session] = await tx.$queryRaw<
    CanvasSession[]
  >`SELECT id, external_id AS "externalId" FROM workbench_flow_canvas_sessions
    WHERE id = ${id} AND workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId}
    ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  if (!session) throw new FlowError('当前成员在此空间没有该画布会话', 404);
  return session;
}

export function readCanvas(scope: Actor, id: string, version?: number) {
  return prisma.$transaction(
    async (tx) => {
      const session = await ownedCanvas(tx, scope, id);
      const [entry] = await tx.$queryRaw<
        { jobId: string; version: number }[]
      >`SELECT run_id AS "jobId", version
      FROM workbench_flow_canvas_receipts WHERE session_id = ${id}
      ${version === undefined ? Prisma.empty : Prisma.sql`AND version = ${version}`} ORDER BY version DESC LIMIT 1`;
      if (!entry && version !== undefined) throw new FlowError('画布版本不存在', 404);
      const receipt = entry ? await receiptFor(tx, scope, entry.jobId) : null;
      return { ...session, version: entry?.version ?? 0, receipt };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

async function resolveImages(tx: Tx, scope: Actor, ids: string[]) {
  if (!ids.length) return [];
  const rows = await tx.$queryRaw<ImageLink[]>`SELECT id AS "planId", series_id AS "seriesId", version,
    encode(sha256(result), 'hex') AS sha256 FROM workbench_image_plans
    WHERE workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId} AND state = 'complete'
    AND id IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE`;
  if (rows.length !== ids.length) throw new FlowError('当前成员在此空间找不到全部已完成的图片版本', 404);
  return ids.map((id) => rows.find((row) => row.planId === id)!);
}

export function attachCanvasReceipt(
  scope: Actor,
  jobId: string,
  request: CanvasRequest,
  serviceBinding?: string,
) {
  return prisma.$transaction(async (tx) => {
    const job = await findJob(tx, scope, jobId, true, serviceBinding);
    if (job.status !== 'completed' || job.result === null)
      throw new FlowError('作业完成后才能登记画布回执', 409);
    const version = request.baseVersion + 1;
    const prior = await receiptFor(tx, scope, jobId);
    if (prior) {
      if (
        prior.sessionId !== request.sessionId ||
        prior.commandId !== request.commandId ||
        prior.version !== version ||
        JSON.stringify(prior.images.map((image) => image.planId)) !== JSON.stringify(request.imageIds)
      ) {
        throw new FlowError('此作业已有不同的画布回执', 409);
      }
      return prior;
    }

    // Serialize appends from distinct jobs before checking this canvas's current version.
    const session = await ownedCanvas(tx, scope, request.sessionId, true);
    const [head] = await tx.$queryRaw<
      { version: number }[]
    >`SELECT version FROM workbench_flow_canvas_receipts
      WHERE session_id = ${session.id} ORDER BY version DESC LIMIT 1`;
    if ((head?.version ?? 0) !== request.baseVersion) throw new FlowError('画布版本已变化', 409);
    const [command] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_flow_canvas_receipts
      WHERE session_id = ${session.id} AND command_id = ${request.commandId}`;
    if (command) throw new FlowError('此画布命令已用于另一项作业', 409);

    const images = await resolveImages(tx, scope, request.imageIds);
    const [receipt] = await tx.$queryRaw<Receipt[]>`INSERT INTO workbench_flow_canvas_receipts
      (id, workspace_id, actor_id, run_id, session_id, command_id, version, result, image_count)
      VALUES (${randomUUID()}, ${scope.workspaceId}, ${scope.actorId}, ${job.id}, ${session.id}, ${request.commandId},
        ${version}, ${job.result}, ${images.length}) RETURNING ${receiptFields}`;
    for (const [position, image] of images.entries()) {
      await tx.$executeRaw`INSERT INTO workbench_flow_canvas_images
        (workspace_id, actor_id, receipt_id, image_count, position, plan_id, series_id, image_version, sha256)
        VALUES (${scope.workspaceId}, ${scope.actorId}, ${receipt.id}, ${images.length}, ${position},
          ${image.planId}, ${image.seriesId}, ${image.version}, ${image.sha256})`;
    }
    return { ...receipt, images };
  });
}
