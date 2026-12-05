import { prisma } from '@/lib/db/client';
import { z } from 'zod';
import { WorkbenchProblem } from '@/lib/workbench/access';
import { resolveAgentRelease } from '@/lib/workbench/agents/registry';
import { minOutputTokens } from '@/lib/workbench/agents/catalog';
import { stageRoutes } from '@/lib/workbench/agents/stages';
import { AgentMeter } from '@/lib/workbench/agents/meter';
import {
  finishOrReplay,
  recordObservedUsage,
  stageOutcome,
  startOperation,
} from '@/lib/workbench/agents/operations';
import type { PiAgentModelRequest } from '@/lib/agent/types';
import type { ModelPin } from './contracts';
import { makeBoundProvider } from './runtime';
import { requireManager } from './store';

const receipt = z.strictObject({
  protocol: z.string(),
  wireModel: z.string(),
  reportedModel: z.string(),
  tokens: z.number().int().nonnegative(),
});
const instruction = 'Reply with OK.';
type Scope = { workspaceId: string; actorId: string };
type Probe = { agentId: string; version: number; requestId: string };

// The ordinary release operation provides actor quotas, workspace admission, attribution and replay.
// Only a fixed prompt goes on the wire. No release prompt, credentials, tools or skill material enter the receipt.
export async function testBoundModel(scope: Scope, pin: ModelPin, input: Probe, fetchImpl: typeof fetch) {
  const release = await resolveAgentRelease(scope.workspaceId, input.agentId, input.version);
  if (
    !release.definition.modelConnections?.some(
      (p) => p.id === pin.id && p.revision === pin.revision && p.model === pin.model,
    )
  )
    throw new WorkbenchProblem(409, '请先发布绑定此连接修订的助手版本。');
  if (release.definition.budget?.maxCostCents !== undefined) throw new WorkbenchProblem(422, '连接探测不支持限额运行。');
  const provider = makeBoundProvider(scope, pin.model, pin, fetchImpl);
  const stages = stageRoutes(release.definition).filter(
    (route) => route.model === pin.model || route.fallback === pin.model,
  );
  if (!stages.length) throw new WorkbenchProblem(409, '此连接未用于所选发布版本的模型阶段。');
  const budget = {
    inputTokens: Math.min(512, release.definition.budget?.inputTokens ?? 512),
    outputTokens: Math.min(
      32,
      release.definition.budget?.outputTokens ?? 32,
      ...stages.map((stage) => stage.maxOutputTokens ?? 32),
    ),
  };
  if (budget.outputTokens < minOutputTokens(pin.model))
    throw new WorkbenchProblem(422, '版本预算低于当前协议的最小输出限制。');
  const meter = new AgentMeter(budget);
  const operationId = 'model-connection:' + pin.id + ':' + pin.revision + ':' + input.requestId;
  const signal = AbortSignal.timeout(20_000);
  const started = await startOperation(
    {
      ...scope,
      agentId: input.agentId,
      version: input.version,
      operationId,
      instruction,
      context: pin.model,
      signal,
    },
    () => {},
    budget,
  );
  if (started.fresh) {
    let result: string | null = null;
    let failure: string | null = null;
    try {
      await requireManager(scope);
      const request: PiAgentModelRequest = {
        model: pin.model,
        messages: [{ role: 'user', content: instruction }],
        maxTokens: budget.outputTokens,
        signal,
      };
      const attempt = {
        model: pin.model,
        provider: provider.name,
        attempt: 1,
        publicSnapshot: provider.publicSnapshot,
      };
      meter.begin(request, 'execution', 1, attempt, provider.inputBytes?.(request));
      let reportedModel = '',
        finished = false,
        answered = false;
      for await (const event of provider.complete(request)) {
        if (event.type === 'response_start') reportedModel = event.model;
        if (event.type === 'text_delta' && event.delta.trim()) answered = true;
        if (event.type === 'usage') {
          meter.observe(event.usage, reportedModel);
          await recordObservedUsage(started.id, meter.total, meter.calls);
        }
        if (event.type === 'finish' && event.reason === 'stop') finished = true;
      }
      if (
        !finished ||
        !answered ||
        !reportedModel ||
        !meter.calls[0]?.usageReported ||
        meter.inputTokens > budget.inputTokens ||
        meter.outputTokens > budget.outputTokens
      )
        throw new Error('incomplete probe');
      result = JSON.stringify({
        protocol: provider.publicSnapshot.protocol,
        wireModel: provider.publicSnapshot.wireModel,
        reportedModel,
        tokens: Number(meter.total),
      });
    } catch {
      failure = '所选连接未能完成指定协议的模型测试。';
    }
    await stageOutcome(started.id, result, failure, meter.total, meter.calls);
  }
  const { text } = await finishOrReplay(started.id);
  const checked = receipt.parse(JSON.parse(text));
  await prisma.$executeRaw`INSERT INTO workbench_model_connection_tests
    (workspace_id,connection_id,revision,operation_id,protocol,wire_model,reported_model,tokens,checked_at)
    SELECT ${scope.workspaceId},${pin.id},${pin.revision},id,${checked.protocol},${checked.wireModel},${checked.reportedModel},${checked.tokens},finished_at
    FROM workbench_agent_operations WHERE id=${started.id} AND workspace_id=${scope.workspaceId} AND state='complete'
    ON CONFLICT(operation_id) DO NOTHING`;
  return { state: 'tested' as const, id: pin.id, revision: pin.revision, ...checked };
}
