import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db/client';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, getDraft, listAgentReleases, publishAgent, updateAgent } from './registry';
import { createAgentExecutor, executeAgentRelease, resolveAgentRelease, type ExecutionInput } from './runtime';
import * as operations from './operations';
import { recordObservedUsage, stageOutcome, startOperation } from './operations';
import type { AgentDefinition } from './contracts';

vi.mock('@/lib/db/client', async () => {
  const { PrismaClient } = await import('@prisma/client');
  return { prisma: new PrismaClient({ datasourceUrl: process.env.PI_AGENT_TEST_DATABASE_URL || 'postgresql://fixture@127.0.0.1:1/unused' }) };
});
const url = process.env.PI_AGENT_TEST_DATABASE_URL;
const definition: AgentDefinition = { name: '补货助手', model: PI_AGENT_DEFAULT_MODEL, maxTurns: 2,
  purpose: '核对材料', prompt: '仅根据材料回答', capabilities: ['search_context'] };

function transport(replies: ((request: Record<string, unknown>) => object | Promise<object>)[]) {
  const requests: Record<string, unknown>[] = [];
  const fetchImpl: typeof fetch = async (_url, options) => {
    const request = JSON.parse(String(options?.body));
    const reply = replies[requests.length];
    requests.push(request);
    if (!reply) throw new Error('Unexpected extra provider call');
    const response = { id: 'fixture-response-' + requests.length, model: request.model, ...await reply(request) };
    return new Response('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  // A deterministic in-process fetch implementation exercises the actual PI SSE adapter.
  const execute = createAgentExecutor(() => new OpenAICompatibleProvider({ apiKey: 'offline-fixture', fetchImpl, maxRetries: 0 }));
  return { execute, requests };
}
const usage = { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 };
const answer = () => ({ choices: [{ index: 0, delta: { content: '三天' }, finish_reason: 'stop' }], usage });
const tool = () => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1',
  function: { name: 'search_context', arguments: '{"keyword":"补货"}' } }] }, finish_reason: 'tool_calls' }], usage });

describe.skipIf(!url)('workbench agents on isolated PostgreSQL', () => {
  const actorId = 'agent-fixture-' + randomUUID();
  const scope = { actorId, workspaceId: 'account:' + actorId };
  const other = { actorId: 'other', workspaceId: 'account:other' };
  const projectId = 'agent-team-' + randomUUID();
  beforeAll(async () => {
    await prisma.authUser.create({ data: { id: actorId, email: actorId + '@example.invalid', name: '离线验收' } });
    await prisma.project.create({ data: { id: projectId, name: '测试团队', ownerId: actorId } });
  });
  afterAll(async () => { await prisma.$disconnect(); });
  async function fixture(patch: Partial<AgentDefinition> = {}): Promise<ExecutionInput> {
    const agent = await createAgent(scope, { ...definition, ...patch });
    const release = await publishAgent(scope, agent.id, 1);
    return { ...scope, agentId: agent.id, version: release.version, instruction: '补货周期是多少？', context: '补货周期：三天',
      operationId: randomUUID(), signal: new AbortController().signal };
  }

  it('serializes publication, rejects stale drafts and keeps old snapshots immutable and scoped', async () => {
    const shared = { ...scope, workspaceId: projectId };
    const draft = await createAgent(shared, definition);
    const [first, concurrent] = await Promise.all([publishAgent(shared, draft.id, 1), publishAgent(shared, draft.id, 1)]);
    expect(concurrent).toEqual(first);
    const edited = await updateAgent(projectId, draft.id, 1, { ...definition, name: '核对助手', prompt: '列出缺失数据' });
    await expect(updateAgent(projectId, draft.id, 1, definition)).rejects.toMatchObject({ status: 409 });
    const second = await publishAgent(shared, draft.id, edited.revision);
    expect(second.version).toBe(2);
    expect((await resolveAgentRelease(projectId, draft.id, 1)).definition).toEqual(definition);
    expect((await resolveAgentRelease(projectId, draft.id, 2)).definition.prompt).toBe('列出缺失数据');
    expect(await listAgentReleases(projectId, draft.id, 0)).toEqual([
      { agentId: draft.id, version: 2, name: '核对助手', label: '核对助手 · v2' },
      { agentId: draft.id, version: 1, name: '补货助手', label: '补货助手 · v1' },
    ]);
    await expect(prisma.$executeRaw`UPDATE workbench_agent_releases SET version = 3 WHERE workspace_id = ${projectId}
      AND agent_id = ${draft.id} AND version = 2`).rejects.toThrow(/immutable/);
    await expect(getDraft(other.workspaceId, draft.id)).rejects.toMatchObject({ status: 404 });
    await expect(resolveAgentRelease(scope.workspaceId, draft.id, 1)).rejects.toMatchObject({ status: 404 });
    expect(await listAgentReleases(other.workspaceId, undefined, 0)).toEqual([]);
  });

  it('runs a released tool and final answer through PI, bills both turns once and replays after provider shutdown', async () => {
    const input = await fixture();
    const revised = await updateAgent(scope.workspaceId, input.agentId, 1, { ...definition, prompt: '第二版改写', capabilities: [] });
    await publishAgent(scope, input.agentId, revised.revision);
    const adapter = transport([tool, answer]);
    await expect(adapter.execute(input)).resolves.toEqual({ text: '三天' });
    expect(adapter.requests).toHaveLength(2);
    expect(JSON.stringify(adapter.requests[0].messages)).toContain(definition.prompt);
    expect(JSON.stringify(adapter.requests[0].messages)).not.toContain('第二版改写');
    expect(adapter.requests[0].tools).toMatchObject([{ function: { name: 'search_context' } }]);
    expect(JSON.stringify(adapter.requests[1].messages)).toContain('补货周期：三天');
    const replay = createAgentExecutor(() => { throw new Error('Cached results require no credentials'); });
    expect(await replay(input)).toEqual({ text: '三天' });
    await expect(replay({ ...input, context: '四天' })).rejects.toMatchObject({ status: 409 });
    const [op] = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM workbench_agent_operations
      WHERE workspace_id = ${scope.workspaceId} AND operation_id = ${input.operationId}`;
    const events = await prisma.usageEvent.findMany({ where: { sourceId: op.id }, select: { metric: true, quantity: true }, orderBy: { metric: 'asc' } });
    expect(events).toEqual([{ metric: 'agent.requests.daily', quantity: 1n }, { metric: 'llm.total_tokens.monthly', quantity: 24n }]);
    expect(await prisma.quotaReservation.count({ where: { idempotencyKey: { startsWith: 'workbench-agent:' + op.id }, status: 'active' } })).toBe(0);
  });

  it.each(['combined', 'trailing', 'trailing without IDs', 'trailing without final ID'] as const)(
    'validates %s usage through the configured local PI provider and preserves the outcome on replay', async layout => {
      const input = await fixture({ maxTurns: 1, capabilities: [] });
      const frames = layout === 'combined' ? [answer()] : [
        { choices: [{ index: 0, delta: { content: '三天' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage },
      ];
      const fetchImpl = vi.fn(async () => {
        const wire = frames.map((frame, index) => {
          const omitId = layout === 'trailing without IDs' || (layout === 'trailing without final ID' && index === 2);
          return 'data: ' + JSON.stringify({ id: omitId ? undefined : 'offline-response', model: definition.model, ...frame }) + '\n\n';
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of [...wire, 'data: [DONE]\n\n']) controller.enqueue(new TextEncoder().encode(frame));
            controller.close();
          },
        });
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
      });
      vi.stubGlobal('fetch', fetchImpl);
      vi.stubEnv('MODELPORT_API_KEY', 'offline-fixture');
      try {
        const valid = layout === 'combined' || layout === 'trailing';
        for (let attempt = 0; attempt < 2; attempt++) {
          if (valid) await expect(executeAgentRelease(input)).resolves.toEqual({ text: '三天' });
          else await expect(executeAgentRelease(input)).rejects.toMatchObject({ status: 502, operationFinal: true });
        }
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const [op] = await prisma.$queryRaw<{ id: string; tokens: bigint }[]>`SELECT id, tokens FROM workbench_agent_operations
          WHERE workspace_id = ${scope.workspaceId} AND operation_id = ${input.operationId}`;
        expect(op.tokens).toBe(valid ? 12n : 0n);
        expect(await prisma.usageEvent.findMany({ where: { sourceId: op.id, metric: 'llm.total_tokens.monthly' }, select: { quantity: true } }))
          .toEqual(valid ? [{ quantity: 12n }] : []);
      } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
    },
  );

  it('prevents a concurrent dispatch and accepts a final answer on the last permitted turn', async () => {
    const input = await fixture({ maxTurns: 1 });
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const adapter = transport([async () => { entered.resolve(); await resume.promise; return answer(); }]);
    const first = adapter.execute(input);
    await Promise.race([entered.promise, first]);
    try { await expect(adapter.execute(input)).rejects.toMatchObject({ status: 409 }); }
    finally { resume.resolve(); }
    expect(await first).toEqual({ text: '三天' });
    expect(adapter.requests).toHaveLength(1);
  });

  it('stops at the turn cap and replays failure without another provider request', async () => {
    const input = await fixture({ maxTurns: 1 });
    const adapter = transport([tool]);
    await expect(adapter.execute(input)).rejects.toThrow(/轮次/);
    await expect(adapter.execute(input)).rejects.toThrow(/轮次/);
    expect(adapter.requests).toHaveLength(1);
  });

  it('fails closed on missing usage, credentials, revoked workspace or hard quota', async () => {
    const input = await fixture();
    const adapter = transport([() => ({ choices: answer().choices })]);
    await expect(adapter.execute(input)).rejects.toMatchObject({ status: 502 });
    await expect(adapter.execute(input)).rejects.toMatchObject({ status: 502 });
    expect(adapter.requests).toHaveLength(1);
    const noCredential = { ...input, operationId: randomUUID() };
    vi.stubEnv('MODELPORT_API_KEY', '');
    try { await expect(executeAgentRelease(noCredential)).rejects.toMatchObject({ status: 503 }); }
    finally { vi.unstubAllEnvs(); }
    await expect(adapter.execute({ ...noCredential, workspaceId: other.workspaceId })).rejects.toMatchObject({ status: 404 });
    const override = await prisma.userQuotaOverride.create({ data: { userId: actorId, metric: 'llm.total_tokens.monthly',
      limit: 1n, enforcement: 'hard', windowType: 'month' } });
    try {
      await expect(adapter.execute(noCredential)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
      expect(adapter.requests).toHaveLength(1);
    } finally { await prisma.userQuotaOverride.delete({ where: { id: override.id } }); }
  });

  it('recovers a lost outcome acknowledgement without another provider call or token charge', async () => {
    const input = await fixture();
    const adapter = transport([answer]);
    const persist = operations.stageOutcome;
    const ambiguous = vi.spyOn(operations, 'stageOutcome').mockImplementationOnce(async (...args) => {
      await persist(...args);
      throw new Error('Lost database acknowledgement');
    });
    try {
      await expect(adapter.execute(input)).rejects.toThrow('Lost database acknowledgement');
      await expect(adapter.execute(input)).resolves.toEqual({ text: '三天' });
      expect(ambiguous).toHaveBeenCalledTimes(1);
      expect(adapter.requests).toHaveLength(1);
      const opId = ambiguous.mock.calls[0][0];
      expect(await prisma.usageEvent.findMany({ where: { sourceId: opId, metric: 'llm.total_tokens.monthly' }, select: { quantity: true } }))
        .toEqual([{ quantity: 12n }]);
    } finally { ambiguous.mockRestore(); }
  });

  it('binds shared workspace execution to current membership and rejects cancellation before dispatch', async () => {
    const shared = { ...scope, workspaceId: projectId };
    const draft = await createAgent(shared, definition);
    await publishAgent(shared, draft.id, 1);
    const input = { ...shared, agentId: draft.id, version: 1, context: '', instruction: '核对',
      operationId: randomUUID(), signal: new AbortController().signal };
    const adapter = transport([answer]);
    await expect(adapter.execute({ ...input, signal: AbortSignal.abort() })).rejects.toThrow();
    const outsider = await prisma.authUser.create({ data: { id: randomUUID(), email: randomUUID() + '@example.invalid', name: '访客' } });
    await expect(adapter.execute({ ...input, actorId: outsider.id })).rejects.toMatchObject({ status: 404 });
    expect(adapter.requests).toHaveLength(0);
    await expect(adapter.execute(input)).resolves.toEqual({ text: '三天' });
    expect(adapter.requests).toHaveLength(1);
  });

  it('recovers staged accounting and closes orphaned dispatches without ever re-electing a caller', async () => {
    const input = await fixture();
    const staged = await startOperation(input, () => {});
    await stageOutcome(staged.id, '已生成', null, 18n);
    const adapter = transport([]);
    expect(await adapter.execute(input)).toEqual({ text: '已生成' });
    expect(await adapter.execute(input)).toEqual({ text: '已生成' });
    const retry = { ...input, operationId: randomUUID() };
    const orphan = await startOperation(retry, () => {});
    await recordObservedUsage(orphan.id, 7n);
    await prisma.$executeRaw`UPDATE workbench_agent_operations SET started_at = CURRENT_TIMESTAMP - INTERVAL '3 minutes' WHERE id = ${orphan.id}`;
    await expect(adapter.execute(retry)).rejects.toThrow(/中断/);
    await expect(adapter.execute(retry)).rejects.toThrow(/中断/);
    expect(adapter.requests).toHaveLength(0);
    expect(await prisma.usageEvent.findMany({ where: { sourceId: orphan.id, metric: 'llm.total_tokens.monthly' }, select: { quantity: true } }))
      .toEqual([{ quantity: 7n }]);
  });
});
