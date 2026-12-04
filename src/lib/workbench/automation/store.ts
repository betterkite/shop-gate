import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { nextOccurrence, type Schedule } from './schedule';
import { AutomationProblem, type AutomationScope, type Plan, type PlanInput, type Run } from './types';

type Tx = Prisma.TransactionClient;
const active = Prisma.sql`('queued', 'tracking', 'ready', 'sending', 'interrupted')`;
const runColumns = Prisma.sql`id, workspace_id, plan_id, trigger, scheduled_at, created_at, status,
  flow_attempt, flow_run_id, flow_status, output, receipt, events`;

export function event(now: Date, message: string) {
  return JSON.stringify([{ at: now.toISOString(), message }]);
}

export async function listPlans(db: Tx, workspaceId: string) {
  return db.$queryRaw<Plan[]>`SELECT * FROM workbench_automation_plans
    WHERE workspace_id = ${workspaceId} ORDER BY created_at DESC, id DESC`;
}

export async function createPlan(db: Tx, scope: AutomationScope, input: PlanInput, now: Date, requestId?: string) {
  const [plan] = await db.$queryRaw<Plan[]>`INSERT INTO workbench_automation_plans
    (id, workspace_id, actor_id, name, flow_id, version, input, connection_id, schedule, next_at, created_at)
    SELECT ${requestId ?? randomUUID()}, ${scope.workspaceId}, ${scope.actorId}, ${input.name}, ${input.flow_id},
      ${input.version}, ${input.input}, ${input.connection_id}, ${JSON.stringify(input.schedule)}::jsonb,
      ${nextOccurrence(input.schedule, now)}, ${now}
    FROM workbench_flow_versions WHERE workspace_id = ${scope.workspaceId} AND flow_id = ${input.flow_id} AND version = ${input.version}
    ON CONFLICT (id) DO NOTHING RETURNING *`;
  if (!plan && requestId) {
    const [previous] = await db.$queryRaw<(Plan & { same_schedule: boolean })[]>`SELECT *,
      schedule = ${JSON.stringify(input.schedule)}::jsonb AS same_schedule FROM workbench_automation_plans
      WHERE id = ${requestId} AND workspace_id = ${scope.workspaceId} AND actor_id = ${scope.actorId}`;
    if (previous) {
      const { same_schedule, ...saved } = previous;
      if (same_schedule && saved.flow_id === input.flow_id && saved.version === input.version && saved.input === input.input
        && saved.connection_id === input.connection_id && saved.name === input.name) return saved;
      throw new AutomationProblem(409, '此请求编号已用于另一个计划');
    }
  }
  if (!plan) throw new AutomationProblem(422, '请选择当前工作空间的已发布流程版本');
  return plan;
}

async function lockedPlan(tx: Tx, scope: AutomationScope, planId: string, requireOwner = true) {
  const [plan] = await tx.$queryRaw<Plan[]>`SELECT * FROM workbench_automation_plans
    WHERE workspace_id = ${scope.workspaceId} AND id = ${planId} FOR UPDATE`;
  if (!plan) throw new AutomationProblem(404, '未找到计划');
  if (requireOwner && plan.actor_id !== scope.actorId) throw new AutomationProblem(403, '仅执行成员可操作此计划');
  return plan;
}

export async function changeSchedule(
  db: PrismaClient, scope: AutomationScope, planId: string,
  action: 'pause' | 'resume' | 'reschedule', now: Date, schedule?: Schedule,
) {
  return db.$transaction(async tx => {
    const plan = await lockedPlan(tx, scope, planId, action !== 'pause');
    const nextSchedule = schedule ?? plan.schedule;
    let next = plan.next_at;
    if (action === 'pause') next = null;
    if ((action === 'resume' && !next) || (action === 'reschedule' && next)) {
      next = nextOccurrence(nextSchedule, now);
    }
    const [updated] = await tx.$queryRaw<Plan[]>`UPDATE workbench_automation_plans
      SET schedule = ${JSON.stringify(nextSchedule)}::jsonb, next_at = ${next}
      WHERE workspace_id = ${scope.workspaceId} AND id = ${planId} RETURNING *`;
    return updated;
  });
}

async function hasActiveRun(tx: Tx, plan: Plan, exceptId?: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_automation_runs
    WHERE workspace_id = ${plan.workspace_id} AND plan_id = ${plan.id} AND status IN ${active}
    ${exceptId ? Prisma.sql`AND id <> ${exceptId}` : Prisma.empty} LIMIT 1`;
  return rows.length > 0;
}

async function insertRun(
  tx: Tx, plan: Plan, trigger: Run['trigger'], key: string, due: Date, now: Date, coalesced = false,
) {
  const busy = await hasActiveRun(tx, plan);
  const message = (coalesced ? '错过的多个触发已合并。' : '')
    + (busy ? '已有运行，本次触发已跳过。' : trigger === 'manual' ? '手动触发已排队。' : '定时触发已排队。');
  const [run] = await tx.$queryRaw<Run[]>`INSERT INTO workbench_automation_runs
    (id, workspace_id, plan_id, trigger, trigger_key, scheduled_at, created_at, status, events, available_at)
    VALUES (${randomUUID()}, ${plan.workspace_id}, ${plan.id}, ${trigger}, ${key}, ${due}, ${now},
      ${busy ? 'skipped' : 'queued'}, ${event(now, message)}::jsonb, ${now}) RETURNING ${runColumns}`;
  return run;
}

export async function runNow(db: PrismaClient, scope: AutomationScope, planId: string, key: string, now: Date) {
  return db.$transaction(async tx => {
    const plan = await lockedPlan(tx, scope, planId);
    const triggerKey = 'manual:' + key;
    const [previous] = await tx.$queryRaw<Run[]>`SELECT ${runColumns} FROM workbench_automation_runs
      WHERE workspace_id = ${scope.workspaceId} AND plan_id = ${planId} AND trigger_key = ${triggerKey}`;
    return previous ?? insertRun(tx, plan, 'manual', triggerKey, now, now);
  });
}

export async function collectDuePlans(db: PrismaClient, now: Date) {
  return db.$transaction(async tx => {
    const plans = await tx.$queryRaw<(Plan & { next_at: Date })[]>`SELECT * FROM workbench_automation_plans
      WHERE next_at <= ${now} ORDER BY next_at, id LIMIT 16 FOR UPDATE SKIP LOCKED`;
    for (const plan of plans) {
      const due = plan.next_at;
      const coalesced = nextOccurrence(plan.schedule, due) <= now;
      await insertRun(tx, plan, 'schedule', 'schedule:' + due.toISOString(), due, now, coalesced);
      await tx.$executeRaw`UPDATE workbench_automation_plans
        SET next_at = ${nextOccurrence(plan.schedule, now, due)} WHERE id = ${plan.id}`;
    }
    return plans.length;
  });
}

export async function history(db: Tx, workspaceId: string, planId: string, before: string | null) {
  const [plan] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_automation_plans
    WHERE workspace_id = ${workspaceId} AND id = ${planId}`;
  if (!plan) throw new AutomationProblem(404, '未找到计划');
  const cursor = before ? Prisma.sql`AND (created_at, id) < (SELECT created_at, id
    FROM workbench_automation_runs WHERE id = ${before} AND workspace_id = ${workspaceId} AND plan_id = ${planId})` : Prisma.empty;
  const rows = await db.$queryRaw<Run[]>`SELECT ${runColumns} FROM workbench_automation_runs
    WHERE workspace_id = ${workspaceId} AND plan_id = ${planId} ${cursor}
    ORDER BY created_at DESC, id DESC LIMIT 21`;
  return { runs: rows.slice(0, 20), next: rows.length > 20 ? rows[19].id : null };
}

export async function retryRun(
  db: PrismaClient, scope: AutomationScope, planId: string, runId: string, revision: number, now: Date, confirmedUndelivered = false,
) {
  return db.$transaction(async tx => {
    const plan = await lockedPlan(tx, scope, planId);
    const [run] = await tx.$queryRaw<Run[]>`SELECT ${runColumns} FROM workbench_automation_runs
      WHERE workspace_id = ${scope.workspaceId} AND plan_id = ${plan.id} AND id = ${runId} FOR UPDATE`;
    if (!run) throw new AutomationProblem(404, '未找到运行');
    if (!['failed', 'interrupted', 'cancelled', 'delivery_failed', 'delivery_unknown'].includes(run.status) || run.events.length !== revision) {
      throw new AutomationProblem(409, '运行状态已变化，请刷新记录');
    }
    if (await hasActiveRun(tx, plan, run.id)) throw new AutomationProblem(409, '请等待当前运行结束');
    if (run.status === 'delivery_unknown' && !confirmedUndelivered) throw new AutomationProblem(409, '请先核实目标渠道尚未收到结果');
    const delivery = run.status === 'delivery_failed' || run.status === 'delivery_unknown';
    const rerun = run.flow_status === 'failed' || run.flow_status === 'cancelled';
    const flowRunId = rerun ? null : run.flow_run_id;
    const status = delivery ? 'ready' : flowRunId ? 'tracking' : 'queued';
    await tx.$executeRaw`UPDATE workbench_automation_runs SET status = ${status}, flow_run_id = ${flowRunId},
      flow_status = ${rerun ? null : run.flow_status}, flow_attempt = ${run.flow_attempt + Number(rerun)},
      available_at = ${now}, events = events || ${event(now, delivery ? '成员已请求重试投递。' : '成员已请求重试执行。')}::jsonb
      WHERE id = ${runId} AND workspace_id = ${scope.workspaceId}`;
  });
}
