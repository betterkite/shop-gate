import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { connectionTransport } from './transport';
import { NativeTextProvider } from '@/lib/workbench/agents/native-provider';
import type { PiAgentModelProvider, PiAgentModelRequest } from '@/lib/agent/types';
import type { WorkbenchModel } from '@/lib/workbench/agents/catalog';
import { modelPinsSchema, type ModelPin, type PublicModelSnapshot } from './contracts';
import { modelProfile } from './profile';
import { connectionSecret, requireConnectionActor } from './store';

export async function validateModelPins(workspaceId: string, pins: ModelPin[], db: Pick<typeof prisma, '$queryRaw'> = prisma) {
  for (const pin of modelPinsSchema.parse(pins)) {
    const profile = modelProfile(pin.model);
    const rows = await db.$queryRaw<
      { id: string }[]
    >`SELECT id FROM workbench_model_connections WHERE workspace_id=${workspaceId}
      AND id=${pin.id} AND model_id=${pin.model} AND revision=${pin.revision} AND state='verified'
      AND protocol=${profile.protocol} AND wire_model=${profile.wireModel}`;
    if (!rows.length) throw new WorkbenchProblem(409, '该工作区没有可绑定的已验证模型版本。');
  }
}

export function makeBoundProvider(
  scope: { workspaceId: string; actorId: string },
  model: WorkbenchModel,
  pin: ModelPin,
  request: typeof fetch = fetch,
): PiAgentModelProvider & {
  publicSnapshot: PublicModelSnapshot;
  inputBytes?(request: PiAgentModelRequest): number;
  costInputBytes?(request: PiAgentModelRequest): number;
} {
  if (pin.model !== model) throw new WorkbenchProblem(409, '阶段模型与连接不一致。');
  const profile = modelProfile(model);
  const publicSnapshot = {
    connectionId: pin.id,
    revision: pin.revision,
    service: profile.service,
    workspaceId: scope.workspaceId,
    protocol: profile.protocol,
    wireModel: profile.wireModel,
  };
  let delegate: ReturnType<typeof connectionTransport> | undefined;
  const initial =
    profile.protocol === 'chat-completions'
      ? undefined
      : new NativeTextProvider(profile.protocol, profile.wireModel, '', request);
  return {
    name: profile.protocol === 'chat-completions' ? profile.provider : profile.protocol,
    publicSnapshot,
    ...(profile.protocol === 'chat-completions' && {
      costInputBytes: (input: PiAgentModelRequest) => {
        const serializer = delegate ?? connectionTransport(profile, 'serialization-only', request);
        return serializer.costInputBytes!(input);
      },
    }),
    ...(initial && {
      inputBytes: (input: PiAgentModelRequest) => delegate?.inputBytes?.(input) ?? initial.inputBytes(input),
    }),
    async *complete(input: PiAgentModelRequest) {
      if (input.model !== model) throw new WorkbenchProblem(409, '阶段模型与连接不一致。');
      await requireConnectionActor(scope, 'run');
      const { key } = await connectionSecret(scope.workspaceId, pin, true);
      delegate ??= connectionTransport(profile, key, request);
      for await (const event of delegate.complete(input)) {
        if (
          event.type === 'response_start' &&
          (!/^[a-zA-Z0-9_.:/-]{1,191}$/.test(event.model) ||
            event.model === key ||
            (key.length >= 8 && event.model.includes(key)))
        )
          throw new WorkbenchProblem(502, '模型服务返回的模型标识无效。');
        yield event;
      }
    },
  };
}
