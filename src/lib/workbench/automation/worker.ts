import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { collectDuePlans, event } from './store';
import type { FlowStatus, Plan, Run, RunStatus } from './types';

export type AutomationServices = {
  now(): Date;
  recheck(workspaceId: string, actorId: string, mode: 'run' | 'deliver'): Promise<unknown>;
  enqueue(input: {
    workspaceId: string; actorId: string; flowId: string; version: number; input: string; idempotencyKey: string;
  }): Promise<{ id: string }>;
  outcome(workspaceId: string, runId: string): Promise<{ status: FlowStatus; output?: string }>;
  deliver(input: {
    workspaceId: string; actorId: string; connectionId: string; text: string; operationId: string; signal: AbortSignal;
  }): Promise<{ receipt: string }>;
};
type Job = Run & Pick<Plan, 'actor_id' | 'flow_id' | 'version' | 'input' | 'connection_id'>;
const flowLabels: Record<FlowStatus, string> = {
  pending: '工作流已排队', running: '工作流执行中', waiting: '工作流等待审核',
  completed: '工作流已完成', cancelled: '工作流已取消', failed: '工作流执行失败',
};

async function claimBatch(db: PrismaClient, now: Date, lease: string) {
  return db.$transaction(async tx => {
    const jobs = await tx.$queryRaw<Job[]>`SELECT r.*, p.actor_id, p.flow_id, p.version, p.input, p.connection_id
      FROM workbench_automation_runs r JOIN workbench_automation_plans p
      ON (r.workspace_id, r.plan_id) = (p.workspace_id, p.id)
      WHERE r.status IN ('queued','tracking','ready','sending') AND r.available_at <= ${now}
        AND (r.lease_until IS NULL OR r.lease_until <= ${now})
      ORDER BY r.available_at, r.created_at, r.id LIMIT 4 FOR UPDATE OF r SKIP LOCKED`;
    if (jobs.length) {
      await tx.$executeRaw`UPDATE workbench_automation_runs SET lease_id = ${lease},
        lease_until = ${new Date(now.getTime() + 90_000)}
        WHERE id IN (${Prisma.join(jobs.map(job => job.id))})`;
    }
    return jobs;
  });
}

async function processJob(db: PrismaClient, services: AutomationServices, job: Job, lease: string) {
  const { workspace_id: workspaceId, actor_id: actorId } = job;
  const scope = Prisma.sql`workspace_id = ${workspaceId} AND id = ${job.id} AND lease_id = ${lease}`;
  async function finish(status: RunStatus, message: string, patch = Prisma.empty, delay = 0) {
    const now = services.now();
    await db.$executeRaw`UPDATE workbench_automation_runs SET status = ${status}, lease_id = NULL,
      lease_until = NULL, available_at = ${new Date(now.getTime() + delay)},
      events = events || ${message ? event(now, message) : '[]'}::jsonb ${patch} WHERE ${scope}`;
  }
  if (job.status === 'sending') {
    // The previous worker may have sent the message before losing its lease.
    await finish('delivery_unknown', '投递中断，回执待核实。请在目标渠道检查是否送达。');
    return;
  }
  const delivering = job.status === 'ready';
  try {
    await services.recheck(workspaceId, actorId, 'run');
    if (delivering) await services.recheck(workspaceId, actorId, 'deliver');
  } catch {
    const status = delivering ? 'delivery_failed' : job.flow_status ? 'interrupted' : 'failed';
    await finish(status, '无法确认执行成员当前的权限，已停止本次操作。');
    return;
  }
  if (delivering) {
    if (!job.connection_id || !job.output?.trim()) {
      await finish('delivery_failed', '缺少投递连接或可发送的工作流输出。');
      return;
    }
    const operationId = 'automation:' + job.id + ':delivery:' + job.events.length;
    const marked = await db.$executeRaw`UPDATE workbench_automation_runs SET status = 'sending',
      events = events || ${event(services.now(), '开始投递结果。')}::jsonb
      WHERE ${scope} AND lease_until > ${services.now()}`;
    if (!marked) return;
    let receipt: string;
    try {
      ({ receipt } = await services.deliver({ workspaceId, actorId, connectionId: job.connection_id,
        text: job.output, operationId, signal: AbortSignal.timeout(20_000) }));
    } catch (error) {
      // Only the connection service can distinguish a definite rejection from an uncertain external effect.
      const known = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        && ['DELIVERY_REJECTED', 'BINDING_NOT_FOUND', 'BINDING_DISABLED', 'TARGET_UNAVAILABLE',
          'CAPABILITY_MISMATCH', 'TEXT_TOO_LONG', 'INVALID_INPUT'].includes(error.code);
      await finish(known ? 'delivery_failed' : 'delivery_unknown',
        known ? '连接拒绝投递，请检查连接后重试。' : '尚未取得投递回执，请先在目标渠道核实。');
      return;
    }
    // Return only an opaque local operation reference. Never serialize transport response bodies.
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(receipt)) {
      await finish('delivery_unknown', '回执格式异常，请在目标渠道核实。');
      return;
    }
    await finish('completed', '投递完成，已记录回执。',
      Prisma.sql`, receipt = ${JSON.stringify({ id: receipt })}::jsonb`);
    return;
  }

  if (!job.flow_run_id) {
    // A crash after dispatch may leave a live flow with no local run ID. Its
    // idempotency key and plan slot are retained until reconciliation.
    const marked = await db.$executeRaw`UPDATE workbench_automation_runs SET flow_status = 'pending'
      WHERE ${scope} AND lease_until > ${services.now()}`;
    if (!marked) return;
    let flowRunId: string;
    try {
      ({ id: flowRunId } = await services.enqueue({ workspaceId, actorId, flowId: job.flow_id,
        version: job.version, input: job.input, idempotencyKey: 'automation:' + job.id + ':flow:' + job.flow_attempt }));
    } catch {
      await finish('interrupted', '未确认工作流入队结果，重试将沿用本次请求。');
      return;
    }
    await finish('tracking', '已提交固定版本的工作流。', Prisma.sql`, flow_run_id = ${flowRunId}, flow_status = 'pending'`);
    return;
  }
  let outcome: Awaited<ReturnType<AutomationServices['outcome']>>;
  try {
    outcome = await services.outcome(workspaceId, job.flow_run_id);
  } catch {
    await finish('interrupted', '无法读取工作流状态，重试将继续查看同一次运行。');
    return;
  }
  const patch = Prisma.sql`, flow_status = ${outcome.status}`;
  if (outcome.status === 'completed') {
    await finish(job.connection_id ? 'ready' : 'completed', flowLabels.completed,
      Prisma.sql`${patch}, output = ${outcome.output ?? ''}`);
  } else if (outcome.status === 'cancelled' || outcome.status === 'failed') {
    await finish(outcome.status, flowLabels[outcome.status], patch);
  } else {
    await finish('tracking', outcome.status === job.flow_status ? '' : flowLabels[outcome.status], patch, 5_000);
  }
}

export async function tickWithServices(db: PrismaClient, services: AutomationServices) {
  const scheduled = await collectDuePlans(db, services.now());
  const lease = randomUUID();
  const jobs = await claimBatch(db, services.now(), lease);
  await Promise.all(jobs.map(job => processJob(db, services, job, lease)));
  return scheduled + jobs.length;
}
