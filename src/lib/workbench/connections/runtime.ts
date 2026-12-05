import { createHash, randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db/client';
import { createTransactionalQuotaService, QuotaError } from '@/lib/quota/service';
import { recheckWorkbenchActor } from '@/lib/workbench/access';
import { createInstance, finishInstance, monitorInstance } from '../environments/instances';
import { prepareRemoteRead, sendRemote } from './adapters';
import { catalogFor, ConnectionError, deliveryUnknown } from './catalog';
import { boundTarget, lockedBinding, type Tx } from './store';
import type { Action, Health } from './types';

export { listConnectionChoices } from './store';

interface Scope {
  checkReadGrant?: (tx:Tx)=>Promise<void>;
  workspaceId: string; actorId: string; connectionId: string; signal: AbortSignal; operationId: string;
}
interface Operation {
  id: string; connection_id: string; actor_id: string; kind: Action; input_hash: string;
  status: string; result_text: string | null; stale: boolean;
}

async function finish(tx: Tx, scope: Scope, id: string, status: string, health: Health, result: string | null, inbox: string | null = null) {
  const changed = await tx.$executeRaw`UPDATE workbench_connection_operations
    SET status = ${status}, result_text = ${result}, inbox_text = ${inbox}, finished_at = now()
    WHERE workspace_id = ${scope.workspaceId} AND id = ${id} AND status = 'pending'`;
  if (changed !== 1) throw new Error('连接操作记录未能更新。');
  await tx.$executeRaw`UPDATE workbench_connections SET health = ${health}, checked_at = clock_timestamp()
    WHERE workspace_id = ${scope.workspaceId} AND id = ${scope.connectionId}`;
}

async function claim(scope: Scope, kind: Action, input: string) {
  const hash = createHash('sha256').update(input).digest('hex');
  const targets = catalogFor(scope.workspaceId);
  return prisma.$transaction(async tx => {
    const binding = await lockedBinding(tx, scope.workspaceId, scope.connectionId);
    if (!binding.enabled) throw new ConnectionError(409, 'BINDING_DISABLED', '连接已停用。');
    const target = boundTarget(binding, targets);
    if (kind==='read' && scope.checkReadGrant) await scope.checkReadGrant(tx);
    if (kind !== 'discover' && target.item.capability !== kind)
      throw new ConnectionError(422, 'CAPABILITY_MISMATCH', '此绑定未授权所需能力。');
    if (kind === 'deliver' && target.item.adapter === 'wxwork' && Buffer.byteLength(input) > 2048)
      throw new ConnectionError(422, 'TEXT_TOO_LONG', '企业微信文本消息最多支持 2048 字节。');
    // Reject invalid OpenAPI parameters before claiming the operation or charging quota.
    const read = kind === 'deliver' ? undefined : prepareRemoteRead(target, kind === 'read' ? input : undefined);
    const id = randomUUID();
    const inserted = await tx.$executeRaw`INSERT INTO workbench_connection_operations
      (id, workspace_id, connection_id, actor_id, operation_id, input_hash, kind, status)
      VALUES (${id}, ${scope.workspaceId}, ${scope.connectionId}, ${scope.actorId}, ${scope.operationId}, ${hash}, ${kind}, 'pending')
      ON CONFLICT (workspace_id, operation_id) DO NOTHING`;
    if (!inserted) {
      const [old] = await tx.$queryRaw<Operation[]>`SELECT id, connection_id, actor_id, kind, input_hash, status, result_text,
        created_at < now() - interval '1 minute' AS stale FROM workbench_connection_operations WHERE workspace_id = ${scope.workspaceId} AND operation_id = ${scope.operationId}`;
      if (old.connection_id !== scope.connectionId || old.actor_id !== scope.actorId || old.kind !== kind || old.input_hash !== hash)
        throw new ConnectionError(409, 'OPERATION_CONFLICT', '操作编号已用于另一项请求。');
      if (old.status === 'succeeded') return { done: true as const, result: old.result_text! };
      if (kind === 'deliver' && old.status === 'pending' && !old.stale)
        throw new ConnectionError(409, 'DELIVERY_PENDING', '投递仍在处理中，请稍后用相同操作编号查询。');
      if (kind === 'deliver' && ['pending', 'unknown'].includes(old.status)) throw deliveryUnknown();
      if (kind === 'deliver' && old.status === 'failed') throw new ConnectionError(422, 'DELIVERY_REJECTED', '此前投递未送达，可使用新操作编号重试。');
      throw new ConnectionError(409, 'OPERATION_UNAVAILABLE', '此前操作尚未完成或已经失败，请查看操作记录。');
    }

    try {
      await createTransactionalQuotaService(tx).consume({
        actorUserId: scope.actorId, projectId: scope.workspaceId.startsWith('account:') ? null : scope.workspaceId,
        metric: kind === 'deliver' ? 'operations.brief_sends.daily' : 'commerce.data_units.daily', quantity: 1,
        idempotencyKey: 'workbench-connection:' + id, sourceId: id, sourceType: 'workbench_connection_' + kind,
        metadata: { workspaceId: scope.workspaceId, connectionId: scope.connectionId },
      });
    } catch (error) {
      if (error instanceof QuotaError) throw new ConnectionError(error.status, error.code, '当前用量策略未允许此操作。');
      throw error;
    }
    scope.signal.throwIfAborted();

    if (kind === 'discover' && !['mcp', 'data'].includes(target.item.adapter)) {
      await finish(tx, scope, id, 'succeeded', 'configured', target.item.method);
      return { done: true as const, result: target.item.method };
    }
    if (target.item.adapter === 'inbox') {
      await finish(tx, scope, id, 'succeeded', 'healthy', id, input);
      return { done: true as const, result: id };
    }
    if (target.item.adapter === 'inbox-search') {
      const rows = await tx.$queryRaw<{ text: string }[]>`SELECT left(inbox_text, 600) AS text FROM workbench_connection_operations
        WHERE workspace_id = ${scope.workspaceId} AND inbox_text IS NOT NULL AND strpos(lower(inbox_text), lower(${input})) > 0
        ORDER BY created_at DESC, id DESC LIMIT 10`;
      const result = rows.map(row => row.text).join('\n\n') || '没有匹配的收件箱消息。';
      await finish(tx, scope, id, 'succeeded', 'healthy', result);
      return { done: true as const, result };
    }
    if (kind === 'read' && target.runner) await createInstance(tx,scope,id,target);
    return { done: false as const, id, target, read };
  });
}

async function execute(scope: Scope, kind: Action, input: string) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, kind === 'deliver' ? 'deliver' : 'run');
  if (typeof scope.operationId !== 'string' || !scope.operationId.trim() || scope.operationId.length > 256
      || !scope.operationId.isWellFormed() || /[\u0000-\u001f]/.test(scope.operationId)) throw new ConnectionError(422, 'INVALID_OPERATION', '请提供有效的操作编号。');
  if (typeof input !== 'string' || !input.isWellFormed() || input.includes('\0') || (kind !== 'discover' && !input.trim())
      || Buffer.byteLength(input) > (kind === 'deliver' ? 8192 : 4096))
    throw new ConnectionError(422, 'INVALID_INPUT', '请核对输入内容与文本长度。');
  scope.signal.throwIfAborted();
  const claimed = await claim(scope, kind, input);
  if (claimed.done) return claimed.result;

  const { id, target } = claimed;
  const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(10000)]);
  if (kind === 'read' && target.runner && claimed.read) {
    const reader=claimed.read;
    let value:string|null=null;
    let failure:unknown;
    try {
      value=await monitorInstance(id,signal,watched=>reader(watched,fetch));
      await recheckWorkbenchActor(scope.workspaceId,scope.actorId,'run');
    } catch(error) { failure=error; }
    const state=await prisma.$transaction(async tx=>{
      const current=await lockedBinding(tx,scope.workspaceId,scope.connectionId);
      const authorized=current.enabled && catalogFor(scope.workspaceId).some(t=>t.item.ready &&
        t.item.id===current.catalog_id && t.revision===current.revision);
      const status=await finishInstance(tx,id,!failure && authorized && value!==null && !signal.aborted);
      if (status) await finish(tx,scope,id,status==='succeeded'?'succeeded':'failed',
        status==='succeeded'?'healthy':'failed',status==='succeeded'?value:null);
      return status;
    });
    if (state==='succeeded' && value!==null) return value;
    if (failure instanceof ConnectionError && state==='failed') throw failure;
    throw new ConnectionError(409,'ENVIRONMENT_INTERRUPTED','运行实例已中止、到期或失去授权，请查看实例记录。');
  }
  let result: string;
  try {
    signal.throwIfAborted();
    if (claimed.read) {
      result = await claimed.read(signal, fetch);
    } else {
      await sendRemote(target, input, signal, fetch, id);
      result = id;
    }
  } catch (error) {
    const unknown = error instanceof ConnectionError && error.code === 'DELIVERY_UNKNOWN';
    try {
      await prisma.$transaction(tx => finish(tx, scope, id, unknown ? 'unknown' : 'failed', unknown ? 'unknown' : 'failed', null));
    } catch {
      if (kind === 'deliver') throw deliveryUnknown();
      throw new ConnectionError(503, 'RESULT_UNAVAILABLE', '读取状态暂时无法保存。');
    }
    if (error instanceof ConnectionError) throw error;
    throw new ConnectionError(409, 'OPERATION_INTERRUPTED', '操作已中断。');
  }
  try {
    await prisma.$transaction(tx => finish(tx, scope, id, 'succeeded', 'healthy', result));
  } catch {
    // Never issue another send when the side effect may already have committed.
    if (kind === 'deliver') throw deliveryUnknown();
    throw new ConnectionError(503, 'RESULT_UNAVAILABLE', '读取结果暂时无法保存。');
  }
  return result;
}

export async function readConnection(params: Scope & { input: string }): Promise<{ text: string }> {
  return { text: await execute(params, 'read', params.input) };
}

export async function deliverConnection(params: Scope & { text: string }): Promise<{ receipt: string }> {
  return { receipt: await execute(params, 'deliver', params.text) };
}

export async function discoverConnection(params: Scope) {
  return { method: await execute(params, 'discover', '') };
}
