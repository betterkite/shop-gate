import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db/client';
import { projectRoleForUser } from '@/lib/auth/authorization';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { limitedBody } from '@/lib/workbench/connections/bounded-text';
import { allowedModel, type ModelConnectionView, type ModelPin } from './contracts';
import { modelProfile, modelServiceOptions } from './profile';

type Scope = { workspaceId: string; actorId: string };
const publicFields = Prisma.sql`id,model_id AS model,revision,state,protocol,wire_model AS "wireModel",checked_at AS "checkedAt"`;
type Row = Omit<ModelConnectionView, 'checkedAt'> & { checkedAt: Date | null };
const stale = () => new WorkbenchProblem(409, '模型连接已变化或未经验证，请刷新后重新选择。');
const secretValue = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);
const revision = z.number().int().min(0).max(2147483646);
export const setting = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('save'),
    model: allowedModel,
    revision,
    key: secretValue,
    confirmed: z.literal(true),
  }),
  z.strictObject({ action: z.literal('verify'), id: z.uuid(), revision: revision.positive() }),
  z.strictObject({
    action: z.literal('test'),
    id: z.uuid(),
    revision: revision.positive(),
    agentId: z.uuid(),
    version: revision.positive(),
    requestId: z.uuid(),
  }),
  z.strictObject({ action: z.literal('disable'), id: z.uuid(), revision: revision.positive() }),
]);
export async function requireConnectionActor(scope: Scope, mode: 'read' | 'run') {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, mode);
  if (
    scope.workspaceId === 'account:' + scope.actorId ||
    (await projectRoleForUser(scope.actorId, scope.workspaceId))
  )
    return;
  throw new WorkbenchProblem(404, '找不到这个工作区的模型连接。');
}
export async function requireManager(scope: Scope) {
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'edit');
  if (
    scope.workspaceId === 'account:' + scope.actorId ||
    (await projectRoleForUser(scope.actorId, scope.workspaceId)) === 'owner'
  )
    return;
  throw new WorkbenchProblem(403, '请由当前工作区负责人管理模型连接。');
}
export async function modelConnections(workspaceId: string, verifiedOnly: boolean) {
  const rows = await prisma.$queryRaw<Row[]>`SELECT ${publicFields}
    ${
      verifiedOnly
        ? Prisma.empty
        : Prisma.sql`, (SELECT jsonb_build_object('agentId',r.agent_id,'version',r.version,'name',r.definition->>'name')
      FROM workbench_agent_releases r
      WHERE r.workspace_id=c.workspace_id AND c.state='verified' AND r.definition->'modelConnections' @>
        jsonb_build_array(jsonb_build_object('id',c.id,'revision',c.revision,'model',c.model_id))
      ORDER BY r.published_at DESC,r.agent_id,r.version DESC LIMIT 1) AS "testRelease",
      (SELECT jsonb_build_object('protocol',t.protocol,'wireModel',t.wire_model,'reportedModel',t.reported_model,'tokens',t.tokens,'checkedAt',t.checked_at)
       FROM workbench_model_connection_tests t WHERE t.workspace_id=c.workspace_id AND t.connection_id=c.id AND t.revision=c.revision
       ORDER BY t.checked_at DESC,t.operation_id LIMIT 1) AS "lastTest"`
    }
    FROM workbench_model_connections c WHERE workspace_id=${workspaceId}
    ${verifiedOnly ? Prisma.sql`AND state='verified'` : Prisma.empty} ORDER BY model_id`;
  const services = new Map(modelServiceOptions().map((option) => [option.id, option.service]));
  return rows.flatMap((row) => {
    const service = services.get(row.model);
    return verifiedOnly && !service
      ? []
      : [{ ...row, service, checkedAt: row.checkedAt?.toISOString() ?? null }];
  });
}

type SecretRow = Row & { sealed: string };
export async function connectionSecret(workspaceId: string, pin: ModelPin, verified: boolean) {
  const [row] = await prisma.$queryRaw<
    SecretRow[]
  >`SELECT ${publicFields},sealed_key AS sealed FROM workbench_model_connections
    WHERE workspace_id=${workspaceId} AND id=${pin.id} AND revision=${pin.revision} AND model_id=${pin.model}
      AND state<>'disabled' ${verified ? Prisma.sql`AND state='verified'` : Prisma.empty}`;
  if (!row) throw stale();
  const profile = modelProfile(pin.model);
  if (profile.protocol !== row.protocol || profile.wireModel !== row.wireModel) throw stale();
  try {
    const { decrypt, isCurrentEncryptionFormat } = await import('@/lib/crypto');
    if (!isCurrentEncryptionFormat(row.sealed)) throw stale();
    const envelope = JSON.parse(decrypt(row.sealed));
    if (
      envelope.workspaceId !== workspaceId ||
      envelope.id !== row.id ||
      envelope.revision !== row.revision ||
      envelope.model !== row.model ||
      (envelope.service !== undefined && envelope.service !== profile.service) ||
      envelope.baseUrl !== profile.baseUrl ||
      envelope.protocol !== profile.protocol ||
      envelope.wireModel !== profile.wireModel
    )
      throw stale();
    return { profile, key: secretValue.parse(envelope.key) };
  } catch {
    throw new WorkbenchProblem(503, '模型连接密钥不可用，请由负责人重新保存。');
  }
}

export async function changeConnection(
  scope: Scope,
  input: z.infer<typeof setting>,
  request: typeof fetch = fetch,
) {
  await requireManager(scope);
  input = setting.parse(input);
  if (input.action === 'save') {
    if (!/^[a-f\d]{64}$/i.test(process.env.ENCRYPTION_KEY ?? ''))
      throw new WorkbenchProblem(503, '请先配置服务端 ENCRYPTION_KEY。');
    const profile = modelProfile(input.model);
    const [prior] = await prisma.$queryRaw<
      { id: string; revision: number }[]
    >`SELECT id,revision FROM workbench_model_connections
      WHERE workspace_id=${scope.workspaceId} AND model_id=${input.model}`;
    if ((prior?.revision ?? 0) !== input.revision) throw stale();
    const id = prior?.id ?? randomUUID();
    const next = input.revision + 1;
    const { encrypt } = await import('@/lib/crypto');
    const sealed = encrypt(
      JSON.stringify({
        workspaceId: scope.workspaceId,
        id,
        revision: next,
        model: input.model,
        service: profile.service,
        protocol: profile.protocol,
        wireModel: profile.wireModel,
        baseUrl: profile.baseUrl,
        key: input.key,
      }),
    );
    const changed = prior
      ? await prisma.$executeRaw`UPDATE workbench_model_connections SET sealed_key=${sealed}, revision=${next},
      protocol=${profile.protocol},wire_model=${profile.wireModel},state='untested',checked_at=NULL,verification_id=NULL,updated_by=${scope.actorId},updated_at=now()
      WHERE workspace_id=${scope.workspaceId} AND id=${id} AND revision=${input.revision}`
      : await prisma.$executeRaw`INSERT INTO workbench_model_connections(workspace_id,id,model_id,protocol,wire_model,sealed_key,updated_by)
        VALUES (${scope.workspaceId},${id},${input.model},${profile.protocol},${profile.wireModel},${sealed},${scope.actorId}) ON CONFLICT DO NOTHING`;
    if (!changed) throw stale();
    return { id, revision: next, state: 'untested' };
  }
  if (input.action === 'disable') {
    const changed =
      await prisma.$executeRaw`UPDATE workbench_model_connections SET state='disabled',revision=revision+1,sealed_key=NULL,verification_id=NULL,
      updated_by=${scope.actorId},updated_at=now() WHERE workspace_id=${scope.workspaceId} AND id=${input.id} AND revision=${input.revision}`;
    if (!changed) throw stale();
    return { state: 'disabled' };
  }
  await recheckWorkbenchActor(scope.workspaceId, scope.actorId, 'run');
  const [pin] = await prisma.$queryRaw<
    ModelPin[]
  >`SELECT id,revision,model_id AS model FROM workbench_model_connections
    WHERE workspace_id=${scope.workspaceId} AND id=${input.id} AND revision=${input.revision} AND state<>'disabled' ${input.action === 'test' ? Prisma.sql`AND state='verified'` : Prisma.empty}`;
  if (!pin) throw stale();
  if (input.action === 'test') {
    const { testBoundModel } = await import('./test-connection');
    return testBoundModel(scope, pin, input, request);
  }
  const { profile, key } = await connectionSecret(scope.workspaceId, pin, false);
  const verificationId = randomUUID();
  const claimed =
    await prisma.$executeRaw`UPDATE workbench_model_connections SET state='untested',verification_id=${verificationId},checked_at=NULL
    WHERE workspace_id=${scope.workspaceId} AND id=${pin.id} AND revision=${pin.revision} AND state<>'disabled'`;
  if (!claimed) throw stale();
  const headers = new Headers({ accept: 'application/json' });
  if (profile.protocol === 'anthropic-messages') {
    headers.set('x-api-key', key);
    headers.set('anthropic-version', '2023-06-01');
  } else headers.set('authorization', 'Bearer ' + key);
  let verified = false;
  try {
    const response = await request(profile.catalogUrl, {
      headers,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const body = JSON.parse(await limitedBody(response, 256 * 1024));
      verified = profile.single
        ? body?.id === profile.wireModel
        : Array.isArray(body?.data) &&
          body.data.some((item: { id?: unknown } | null) => item?.id === profile.wireModel);
    } else await response.body?.cancel();
  } catch {
    /* Only a fixed diagnostic crosses the credential boundary. */
  }
  await requireManager(scope);
  const state = verified ? 'verified' : 'untested';
  const changed =
    await prisma.$executeRaw`UPDATE workbench_model_connections SET state=${state},checked_at=now(),verification_id=NULL
    WHERE workspace_id=${scope.workspaceId} AND id=${pin.id} AND revision=${pin.revision} AND verification_id=${verificationId} AND state<>'disabled'`;
  if (!changed) throw stale();
  if (!verified) throw new WorkbenchProblem(422, '服务端没有确认该密钥对指定模型的访问权限。');
  return {
    id: pin.id,
    revision: pin.revision,
    state,
    protocol: profile.protocol,
    wireModel: profile.wireModel,
  };
}
