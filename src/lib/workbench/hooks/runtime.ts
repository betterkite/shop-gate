import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { ConnectionError } from '@/lib/workbench/connections/catalog';
import { deliverConnection } from '@/lib/workbench/connections/runtime';
import { eventLabels, type Hook } from './contracts';
import { checkDestination, checkMember } from './store';

type Job = Hook & { delivery: string; run_id: string; node_id: string };

async function prepare(job: Job) {
  const workspaceId = job.workspace_id;
  const scope = { workspaceId, actorId: job.actor_id };
  let denied: string | null = null;
  try {
    await checkMember(scope, 'run');
    if (job.assignee_id) await checkMember({ workspaceId, actorId: job.assignee_id }, 'read');
    else await checkMember(scope, 'deliver');
  } catch (error) {
    if (!(error instanceof WorkbenchProblem) || ![403, 404].includes(error.status)) throw error;
    denied = '执行成员或接收成员的空间权限已变更';
  }

  return prisma.$transaction(async (tx) => {
    const [live] = await tx.$queryRaw<{ enabled: boolean }[]>`SELECT enabled FROM workbench_flow_hooks
      WHERE id=${job.id} FOR SHARE`;
    const [delivery] = await tx.$queryRaw<{ state: string }[]>`SELECT state FROM workbench_hook_deliveries
      WHERE id=${job.delivery}::bigint FOR UPDATE`;
    if (!live.enabled || delivery.state !== 'queued') return 'lost';
    if (!denied && job.event_kind === 'waiting') {
      const [run] = await tx.$queryRaw<{ waiting: boolean }[]>`SELECT status IN ('waiting','running')
        AND progress @> ${JSON.stringify([{ id: job.node_id, status: 'waiting' }])}::jsonb AS waiting
        FROM workbench_flow_runs WHERE workspace_id=${workspaceId} AND id=${job.run_id}`;
      if (!run?.waiting) denied = '原审核步骤已经结束';
    }
    if (!denied && job.connection_id) {
      try {
        const binding = await checkDestination(tx, workspaceId, job.connection_id);
        if (binding.catalog_id !== job.catalog_id || binding.revision !== job.connection_revision)
          denied = '连接版本已变更';
      } catch (error) {
        if (!(error instanceof WorkbenchProblem)) throw error;
        if (error.status >= 500 && !(error instanceof ConnectionError && error.code === 'CATALOG_INVALID'))
          throw error;
        denied = '绑定连接已停用、变更或失去投递能力';
      }
    }
    const state = denied ? 'skipped' : job.assignee_id ? 'todo' : 'sending';
    await tx.$executeRaw`UPDATE workbench_hook_deliveries SET state=${state},reason=${denied ?? ''},updated_at=clock_timestamp()
      WHERE id=${job.delivery}::bigint`;
    return state;
  });
}

async function send(job: Job) {
  const operationId = 'flow-hook:' + job.delivery;
  let receipt: string | null = null;
  let state = 'sent';
  let reason = '';
  try {
    const text =
      eventLabels[job.event_kind] +
      ' · ' +
      job.flow_id +
      ' v' +
      job.version +
      ' · 运行 ' +
      job.run_id +
      (job.node_id ? ' · 步骤 ' + job.node_id : '');
    ({ receipt } = await deliverConnection({
      workspaceId: job.workspace_id,
      actorId: job.actor_id,
      connectionId: job.connection_id!,
      operationId,
      text,
      signal: AbortSignal.timeout(20000),
    }));
  } catch (error) {
    const rejected =
      error instanceof WorkbenchProblem &&
      !(
        error instanceof ConnectionError &&
        ['DELIVERY_UNKNOWN', 'DELIVERY_PENDING', 'OPERATION_CONFLICT'].includes(error.code)
      ) &&
      error.status < 500;
    state = rejected ? 'failed' : 'unknown';
    reason = rejected ? '投递权限、用量或连接拒绝此次通知' : '送达待核实，请查看连接操作记录';
  }
  await prisma.$executeRaw`UPDATE workbench_hook_deliveries SET state=${state},reason=${reason},receipt=${receipt},
    updated_at=clock_timestamp() WHERE id=${job.delivery}::bigint AND state IN ('sending','unknown')`;
}

// A dispatcher can die after the connector commits. Reconcile only local operation
// evidence. Calling the connector a second time could repeat an external effect.
async function reconcile() {
  return prisma.$executeRaw`WITH stale AS (
    SELECT d.id,o.status,o.id AS receipt FROM workbench_hook_deliveries d JOIN workbench_flow_hooks h ON h.id=d.hook_id
    LEFT JOIN workbench_connection_operations o ON o.workspace_id=h.workspace_id AND o.actor_id=h.actor_id
      AND o.connection_id=h.connection_id AND o.kind='deliver' AND o.operation_id='flow-hook:' || d.id::text
    WHERE (d.state='sending' AND d.updated_at<clock_timestamp()-interval '2 minutes')
       OR (d.state='unknown' AND o.status IN ('succeeded','failed'))
    ORDER BY d.updated_at LIMIT 4 FOR UPDATE OF d SKIP LOCKED
  ) UPDATE workbench_hook_deliveries d SET state=CASE stale.status WHEN 'succeeded' THEN 'sent' WHEN 'failed' THEN 'failed' ELSE 'unknown' END,
    receipt=CASE WHEN stale.status='succeeded' THEN stale.receipt END,
    reason=CASE WHEN stale.status='succeeded' THEN '已核对连接回执' WHEN stale.status='failed' THEN '连接已记录投递失败' ELSE '执行中断，送达待核实' END,
    updated_at=clock_timestamp() FROM stale WHERE d.id=stale.id`;
}

export async function tickHooks(): Promise<number> {
  let processed = await reconcile();
  const jobs = await prisma.$queryRaw<
    Job[]
  >`SELECT h.*,d.id::text AS delivery,d.run_id,d.node_id FROM workbench_hook_deliveries d
    JOIN workbench_flow_hooks h ON h.id=d.hook_id WHERE d.state='queued' AND h.enabled ORDER BY d.id LIMIT 4`;
  for (const job of jobs) {
    const state = await prepare(job);
    if (state === 'sending') await send(job);
    if (state !== 'lost') processed++;
  }
  return processed;
}
