import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db/client';
import { savePolicy, type RateBook } from '@/lib/workbench/governance/store';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { DEEPSEEK_MODEL_ID, MODELPORT_DEEPSEEK_MODEL_ID, PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, getDraft, listAgentReleases, publishAgent, updateAgent } from './registry';
import { createAgentExecutor, executeAgentRelease, resolveAgentRelease, type ExecutionInput } from './runtime';
import * as operations from './operations';
import { recordObservedUsage, stageOutcome, startOperation } from './operations';
import { NativeTextProvider } from './native-provider';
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
  async function fixture(patch: Partial<AgentDefinition> = {}, owner = scope): Promise<ExecutionInput> {
    const agent = await createAgent(owner, { ...definition, ...patch });
    const release = await publishAgent(owner, agent.id, 1);
    return { ...owner, agentId: agent.id, version: release.version, instruction: '补货周期是多少？', context: '补货周期：三天',
      operationId: randomUUID(), signal: new AbortController().signal };
  }

  async function feeFixture(patch: Partial<AgentDefinition>) {
    const id = 'agent-fee-' + randomUUID();
    await prisma.authUser.create({ data: { id, email: id + '@example.invalid', name: '费用验收' } });
    return fixture(patch, { actorId: id, workspaceId: 'account:' + id });
  }

  function saveRates(owner: typeof scope, revision: number, rates: RateBook) {
    return savePolicy(owner, { revision, rates, monthlyTokens: null, monthlyImageCents: null,
      storageBytes: null, privateChatDays: null });
  }

  it('refuses an unpriced capped turn before dispatch and preserves default execution', async () => {
    const input = await fixture({ budget: { inputTokens: 64000, outputTokens: 128, maxCostCents: 100 } });
    const adapter = transport([answer]);
    await expect(adapter.execute(input)).rejects.toThrow(/冻结费率/);
    expect(adapter.requests).toHaveLength(0);
    await expect(adapter.execute(await fixture())).resolves.toEqual({ text: '三天' });
    expect(adapter.requests).toHaveLength(1);
  });

  it('refuses unmetered formats and tools before opening a transport', async () => {
    const budget = { inputTokens: 64000, outputTokens: 128, maxCostCents: 0 };
    const adapter = transport([]);
    await expect(adapter.execute(await fixture({ budget, model: 'anthropic-messages:fixture' })))
      .rejects.toThrow(/不支持限额运行/);
    await expect(adapter.execute(await fixture({ budget, capabilities: ['search_web'] })))
      .rejects.toThrow(/不支持限额运行/);
    expect(adapter.requests).toHaveLength(0);
  });

  it('keeps an uncertain retry reserved across attempts and clarification operations', async () => {
    const budget = { inputTokens: 64000, outputTokens: 128, maxCostCents: 1 };
    const input = { ...await feeFixture({ budget, stages: { execution: { retries: 1 } } }), chatTurnId: randomUUID() };
    const policy = await saveRates(input, 0, { [PI_AGENT_DEFAULT_MODEL]: { input: 0.1, cached: 0.1, output: 0.1 } });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('busy', { status: 503 }));
    const execute = createAgentExecutor(() => new OpenAICompatibleProvider({ apiKey: 'offline', fetchImpl, maxRetries: 0 }));
    await expect(execute(input)).rejects.toThrow(/余额不足/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await saveRates(input, policy.revision, {});
    await expect(execute({ ...input, operationId: randomUUID() })).rejects.toThrow(/余额不足/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const rows = await prisma.$queryRaw`SELECT c.held_cents,c.actual_cents,b.remaining_cents FROM workbench_agent_turn_charges c
      JOIN workbench_agent_operations o ON o.id=c.operation_id JOIN workbench_agent_turn_budgets b ON b.id=o.turn_budget_id
      WHERE b.agent_id=${input.agentId}`;
    expect(rows).toEqual([{ held_cents: 1, actual_cents: null, remaining_cents: 0 }]);
  });

  it('settles final measured text once with frozen pricing and rounds up to fen', async () => {
    const input = await feeFixture({ budget: { inputTokens: 64000, outputTokens: 128, maxCostCents: 65 } });
    const policy = await saveRates(input, 0, { [PI_AGENT_DEFAULT_MODEL]: { input: 10, cached: 10, output: 10 } });
    const adapter = transport([answer]);
    expect(await adapter.execute(input)).toEqual({ text: '三天' });
    expect(await adapter.execute(input)).toEqual({ text: '三天' });
    expect(adapter.requests).toHaveLength(1);
    expect(await prisma.$queryRaw`SELECT c.held_cents,c.actual_cents,b.remaining_cents FROM workbench_agent_turn_charges c
      JOIN workbench_agent_operations o ON o.id=c.operation_id JOIN workbench_agent_turn_budgets b ON b.id=o.turn_budget_id
      WHERE b.agent_id=${input.agentId}`).toEqual([{ held_cents: 65, actual_cents: 1, remaining_cents: 64 }]);
    // Cache telemetry is absent from this fixture. Unequal cache prices cannot be settled from it.
    await saveRates(input, policy.revision, { [PI_AGENT_DEFAULT_MODEL]: { input: 10, cached: 1, output: 10 } });
    const next = { ...input, operationId: randomUUID() };
    expect(await transport([answer]).execute(next)).toEqual({ text: '三天' });
    expect(await prisma.$queryRaw`SELECT c.actual_cents,b.remaining_cents FROM workbench_agent_turn_charges c
      JOIN workbench_agent_operations o ON o.id=c.operation_id JOIN workbench_agent_turn_budgets b ON b.id=o.turn_budget_id
      WHERE o.workspace_id=${input.workspaceId} AND o.operation_id=${next.operationId}`)
      .toEqual([{ actual_cents: null, remaining_cents: 0 }]);
  });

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

  it('executes the pinned stages after a newer publication, hands off text and settles one attributed charge', async () => {
    const input = await fixture({ maxTurns: 3, stages: {
      planning: { model: DEEPSEEK_MODEL_ID, temperature: 0.2 }, acceptance: { model: MODELPORT_DEEPSEEK_MODEL_ID, maxOutputTokens: 100 },
    }, budget: { inputTokens: 10000, outputTokens: 150 } });
    const revision = await updateAgent(scope.workspaceId, input.agentId, 1, { ...definition, prompt: '仅用于新版本' });
    await publishAgent(scope, input.agentId, revision.revision);
    const reply = (content: string, cached?: number) => () => ({ ...answer(),
      usage: { ...usage, ...(cached !== undefined && { prompt_tokens_details: { cached_tokens: cached } }) },
      choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] });
    const adapter = transport([reply('先找周期', 4), reply('周期是三天', 0), reply('已核对，周期为三天。')]);
    for (let i = 0; i < 2; i++) await expect(adapter.execute(input)).resolves.toEqual({ text: '已核对，周期为三天。' });
    expect(adapter.requests.map(r => r.model)).toEqual([DEEPSEEK_MODEL_ID, PI_AGENT_DEFAULT_MODEL, MODELPORT_DEEPSEEK_MODEL_ID]);
    expect(adapter.requests[0].tools).toBeUndefined();
    expect(adapter.requests[1].tools).toMatchObject([{ function: { name: 'search_context' } }]);
    expect(adapter.requests[2].tools).toBeUndefined();
    expect(JSON.stringify(adapter.requests[1].messages)).toContain('先找周期');
    expect(JSON.stringify(adapter.requests[2].messages)).toContain('周期是三天');
    expect(JSON.stringify(adapter.requests)).not.toContain('仅用于新版本');
    expect(adapter.requests[0].temperature).toBe(0.2);
    expect(adapter.requests.map(r => r.max_tokens)).toEqual([50, 73, 100]);
    const [event] = await prisma.$queryRaw<{ quantity: bigint; metadata: { calls: Record<string, unknown>[] } }[]>`SELECT u.quantity,u.metadata
      FROM usage_events u JOIN workbench_agent_operations op ON op.id = u.source_id
      WHERE op.workspace_id = ${scope.workspaceId} AND op.operation_id = ${input.operationId} AND u.metric = 'llm.total_tokens.monthly'`;
    expect(event).toMatchObject({ quantity: 36n, metadata: { agentId: input.agentId, version: 1, calls: [
      { stage: 'planning', model: DEEPSEEK_MODEL_ID, totalTokens: 12, cachedInputTokens: 4 },
      { stage: 'execution', model: PI_AGENT_DEFAULT_MODEL, totalTokens: 12, cachedInputTokens: 0 },
      { stage: 'acceptance', model: MODELPORT_DEEPSEEK_MODEL_ID, totalTokens: 12 },
    ] } });
    expect(event.metadata.calls[2]).not.toHaveProperty('cachedInputTokens');
  });

  it.each(['openai-responses', 'anthropic-messages'] as const)('settles the actual %s fallback after a rejected primary and a tool round trip', async protocol => {
    const backup = `${protocol}:fixture` as const;
    const input = await fixture({ model: PI_AGENT_DEFAULT_MODEL, stages: { execution: { fallback: backup } } });
    const sent: Record<string, unknown>[] = [];
    const fetchImpl: typeof fetch = async (_url, options) => {
      const body = JSON.parse(String(options?.body));
      sent.push(body);
      if (body.model === PI_AGENT_DEFAULT_MODEL) return new Response('busy', { status: 503 });
      const first = sent.length === 2;
      if (protocol === 'anthropic-messages') return Response.json({ type: 'message', role: 'assistant', id: 'message',
        model: 'fixture-snapshot', stop_reason: first ? 'tool_use' : 'end_turn',
        content: first ? [{ type: 'tool_use', id: 'tool-1', name: 'search_context', input: { keyword: '周期' } }] :
          [{ type: 'text', text: '三天' }], usage: { input_tokens: 7, cache_read_input_tokens: 2, output_tokens: 3 } });
      return Response.json({ id: 'response', model: 'fixture-snapshot', status: 'completed',
        output: first ? [{ type: 'function_call', call_id: 'tool-1', name: 'search_context', arguments: '{"keyword":"周期"}' }] :
          [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '三天' }] }],
        usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12, input_tokens_details: { cached_tokens: 2 } } });
    };
    const execute = createAgentExecutor(model => model === backup ? new NativeTextProvider(protocol, 'fixture', 'fixture-only', fetchImpl) :
      new OpenAICompatibleProvider({ apiKey: 'fixture-only', fetchImpl, maxRetries: 0 }));
    await expect(execute(input)).resolves.toEqual({ text: '三天' });
    await expect(execute(input)).resolves.toEqual({ text: '三天' });
    expect(sent.map(b => b.model)).toEqual([PI_AGENT_DEFAULT_MODEL, 'fixture', 'fixture']);
    expect(JSON.stringify(sent[2])).toContain('补货周期');
    const [event] = await prisma.$queryRaw<{ quantity: bigint; metadata: unknown }[]>`SELECT u.quantity,u.metadata
      FROM usage_events u JOIN workbench_agent_operations o ON o.id = u.source_id
      WHERE o.workspace_id = ${scope.workspaceId} AND o.operation_id = ${input.operationId} AND u.metric = 'llm.total_tokens.monthly'`;
    expect(event).toMatchObject({ quantity: 24n, metadata: { unreportedAttempts: 1, calls: [
      { model: PI_AGENT_DEFAULT_MODEL, usageReported: false },
      { model: backup, reportedModel: 'fixture-snapshot', attempt: 2, turn: 1, cachedInputTokens: 2, totalTokens: 12 },
      { model: backup, reportedModel: 'fixture-snapshot', attempt: 1, turn: 2, cachedInputTokens: 2, totalTokens: 12 },
    ] } });
  });

  it('blocks dispatch before the first model attempt when the released input budget is exhausted', async () => {
    const input = await fixture({ budget: { inputTokens: 1, outputTokens: 64 } });
    const adapter = transport([]);
    await expect(adapter.execute(input)).rejects.toMatchObject({ operationFinal: true, status: 502 });
    await expect(adapter.execute(input)).rejects.toMatchObject({ operationFinal: true, status: 502 });
    expect(adapter.requests).toHaveLength(0);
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
