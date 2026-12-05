import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/lib/db/client';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, publishAgent, updateAgent } from '@/lib/workbench/agents/registry';
import { createAgentExecutor, type ExecutionInput } from '@/lib/workbench/agents/runtime';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { budget, type SuiteDefinition } from './contracts';
import { enqueueEvaluation, getReport, getSuite, listRuns, listSuites, saveSuite } from './store';
import { createEvaluationWorker } from './runtime';
import { findCompletedTurns, sampleFromTurn } from './chat-samples';

vi.mock('@/lib/db/client', async () => {
  const { PrismaClient } = await import('@prisma/client');
  return { prisma: new PrismaClient({ datasourceUrl: process.env.PI_AGENT_TEST_DATABASE_URL ?? 'postgresql://fixture@127.0.0.1:1/unused' }) };
});

describe.skipIf(!process.env.PI_AGENT_TEST_DATABASE_URL)('version-bound evaluation worker on disposable PostgreSQL', () => {
  let agentId: string;
  const actorId = randomUUID();
  const workspaceId = 'account:' + actorId;
  const scope = { workspaceId, actorId };
  const accepted = (revision = 1, candidateVersion: number | null = null) => ({ revision, candidateVersion, requestKey: randomUUID() });
  function sampleSuite(): SuiteDefinition {
    return { name: '库存诊断', agentId, baselineVersion: 1, cases: [
      { title: '杭州仓', instruction: '核对杭州仓', context: '现有 12 件', checks: [{ kind: 'contains', value: '12 件' }, { kind: 'excludes', value: '保证有货' }] },
      { title: '上海仓', instruction: '核对上海仓', context: '库存未知', checks: [{ kind: 'equals', value: '暂缺数据' }] },
    ] };
  }
  // Exercise the normal PI executor and quotas with a fetch implementation that never opens a socket.
  function offline() {
    const sent: { role: string; content: string }[][] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { model: string; messages: typeof sent[number] };
      sent.push(body.messages);
      const candidate = body.messages.some(m => m.role === 'system' && m.content.includes('发布二'));
      const hangzhou = body.messages.some(m => m.role === 'user' && m.content.includes('杭州仓'));
      const text = hangzhou ? (candidate ? '有 12 件' : '12 件，保证有货') : '暂缺数据';
      const frame = { id: 'offline-' + sent.length, model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } };
      return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    };
    const execute = createAgentExecutor(() => new OpenAICompatibleProvider({ fetchImpl, apiKey: 'offline-fixture', maxRetries: 0 }));
    return { sent, execute };
  }

  beforeAll(async () => {
    await prisma.authUser.create({ data: { id: actorId, name: '评测验收', email: actorId + '@example.invalid' } });
    const definition = { name: '货量助手', purpose: '核对数据', prompt: '发布一', model: PI_AGENT_DEFAULT_MODEL, maxTurns: 1, capabilities: [] };
    const agent = await createAgent(scope, definition);
    agentId = agent.id;
    await publishAgent(scope, agentId, 1);
    await updateAgent(workspaceId, agentId, 1, { ...definition, name: '库存助手', prompt: '发布二' });
    await publishAgent(scope, agentId, 2);
  });
  afterAll(async () => { await prisma.$disconnect(); });

  it('copies only a completed turn belonging to the current actor and workspace into a fixed sample', async () => {
    const other = randomUUID();
    const title = '评测取样-' + randomUUID();
    async function seed(ws: string, owner: string, status: 'completed' | 'failed' | 'queued', answer: string | null) {
      const chat = randomUUID(), turn = randomUUID();
      await prisma.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title)
        VALUES (${ws},${owner},${chat},${agentId},1,'货量助手',${title})`;
      await prisma.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context,status,answer,finished_at)
        VALUES (${turn},${ws},${owner},${chat},1,${randomUUID()},'核对库存','只属于会话的历史材料',${status},${answer},${status === 'queued' ? null : new Date()})`;
      return { chat, turn };
    }
    const longAnswer = '库'.repeat(budget.expected - 1) + '📦五件';
    const mine = await seed(workspaceId, actorId, 'completed', longAnswer);
    const hidden = [
      await seed(workspaceId, other, 'completed', '同空间他人'),
      await seed('account:' + other, actorId, 'completed', '其他空间'),
      await seed(workspaceId, actorId, 'failed', null),
      await seed(workspaceId, actorId, 'queued', null),
    ];
    expect(await findCompletedTurns(scope, title, 0)).toEqual({
      items: [{ id: mine.turn, title, seq: 1, question: '核对库存' }], nextOffset: null,
    });
    for (const item of hidden) await expect(sampleFromTurn(scope, item.turn, true)).rejects.toMatchObject({ status: 404 });
    const draft = await sampleFromTurn(scope, mine.turn);
    expect(draft).toMatchObject({ clipped: true, release: { agentId, version: 1 },
      sample: { instruction: '核对库存', context: '', checks: [{ kind: 'contains', value: '库'.repeat(budget.expected - 1) }] } });
    expect((await sampleFromTurn(scope, mine.turn, true)).sample.context).toBe('只属于会话的历史材料');
    const longContext = '文'.repeat(budget.context - 1) + '📦续';
    await prisma.$executeRaw`UPDATE workbench_chat_turns SET context=${longContext} WHERE id=${mine.turn}`;
    const clippedContext = await sampleFromTurn(scope, mine.turn, true);
    expect(clippedContext.sample.context).toBe('文'.repeat(budget.context - 1));
    const frozen = JSON.stringify({ intent: { goal: '确认库存', acceptance: '说明缺失数据' },
      messages: [{ role: 'user', content: '另一轮私人提问' }], attachments: [{ excerpt: '私人附件原文' }] });
    await prisma.$executeRaw`UPDATE workbench_chat_turns SET context=${frozen} WHERE id=${mine.turn}`;
    expect((await sampleFromTurn(scope, mine.turn)).sample.context).toBe('');
    const approved = await sampleFromTurn(scope, mine.turn, true);
    expect(approved.sample.context).toBe('目标：确认库存\n验收条件：说明缺失数据');
    const suite = await saveSuite(workspaceId, { ...sampleSuite(), cases: [approved.sample] });
    await prisma.$executeRaw`DELETE FROM workbench_chats WHERE workspace_id=${workspaceId} AND actor_id=${actorId} AND id=${mine.chat}`;
    await expect(sampleFromTurn(scope, mine.turn)).rejects.toMatchObject({ status: 404 });
    expect((await getSuite(workspaceId, suite.id)).definition.cases).toEqual([approved.sample]);
  });

  it('freezes identical cases, compares outputs and checks, and preserves history after suite edits', async () => {
    const suite = await saveSuite(workspaceId, sampleSuite());
    const input = accepted(1, 2);
    const [first, duplicate] = await Promise.all([enqueueEvaluation(scope, suite.id, input), enqueueEvaluation(scope, suite.id, input)]);
    expect(first.id).toBe(duplicate.id);
    expect(first.snapshot.maxModelTurns).toBe(4);
    expect(first.snapshot.releases.map(r => r.label)).toEqual(['货量助手 · v1', '库存助手 · v2']);
    await saveSuite(workspaceId, { ...sampleSuite(), cases: [sampleSuite().cases[1]] }, { id: suite.id, revision: 1 });
    expect((await enqueueEvaluation(scope, suite.id, input)).id).toBe(first.id);
    await expect(enqueueEvaluation(scope, suite.id, { ...input, candidateVersion: null })).rejects.toMatchObject({ status: 409 });
    await expect(enqueueEvaluation(scope, suite.id, accepted())).rejects.toMatchObject({ status: 409 });
    const adapter = offline();
    const tick = createEvaluationWorker(adapter.execute, first.id);
    for (let i = 0; i < 4; i++) expect(await tick()).toBe(1);
    expect(await tick()).toBe(0);
    const users = adapter.sent.map(messages => messages.filter(m => m.role === 'user'));
    expect(users).toHaveLength(4);
    expect(users[0]).toEqual(users[1]);
    expect(users[2]).toEqual(users[3]);
    expect(JSON.stringify(users)).not.toContain('保证有货');
    const report = await getReport(workspaceId, suite.id, first.id, actorId);
    expect(report.cells.map(cell => cell.calls)).toEqual(Array.from({ length: 4 }, () => [
      expect.objectContaining({ model: PI_AGENT_DEFAULT_MODEL, stage: 'execution', turn: 1, attempt: 1, inputTokens: 10, outputTokens: 2 }),
    ]));
    expect(report.cells.map(cell => cell.recordedTokens)).toEqual([12, 12, 12, 12]);
    const shared = await getReport(workspaceId, suite.id, first.id, randomUUID());
    expect(shared.cells.every(cell => cell.calls?.length === 0 && cell.recordedTokens === null)).toBe(true);
    expect(report.cells.map(c => c.score)).toEqual([50, 100, 100, 100]);
    expect(report.cells[0]).toMatchObject({ output: '12 件，保证有货', checks: [true, false] });
    expect(report.differences).toEqual([{ scoreDelta: 50, changedChecks: [1], textDifference: { before: '12 件，保证有货', after: '有 12 件' } },
      { scoreDelta: 0, changedChecks: [], textDifference: null }]);
    expect((await listRuns(workspaceId, suite.id, 0)).items).toMatchObject([{ revision: 1, finished: 4, total: 4, errors: 0 }]);
    await expect(prisma.$executeRaw`INSERT INTO workbench_evaluation_cells (run_id, ordinal) VALUES (${first.id}, 4)`)
      .rejects.toThrow(/immutable/);
    await expect(prisma.$executeRaw`UPDATE workbench_evaluation_runs SET revision=2 WHERE id=${first.id}`).rejects.toThrow(/immutable/);
    await expect(prisma.$executeRaw`UPDATE workbench_evaluation_cells SET output='changed' WHERE run_id=${first.id}`).rejects.toThrow(/immutable/);
  });

  it('replays a lost provider acknowledgement under the original operation ID and charges once', async () => {
    const definition = sampleSuite();
    definition.cases = definition.cases.slice(0, 1);
    const suite = await saveSuite(workspaceId, definition);
    const run = await enqueueEvaluation(scope, suite.id, accepted());
    const model = offline();
    const ids: string[] = [];
    const tick = createEvaluationWorker(async input => {
      ids.push(input.operationId);
      const answer = await model.execute(input);
      if (ids.length === 1) throw new Error('Lost acknowledgement after execution committed');
      return answer;
    }, run.id);
    expect(await tick()).toBe(1);
    expect(await tick()).toBe(0);
    await prisma.$executeRaw`UPDATE workbench_evaluation_cells SET available_at = clock_timestamp() - INTERVAL '1 second'
      WHERE run_id=${run.id} AND ordinal=0`;
    expect(await tick()).toBe(1);
    expect(ids).toEqual([`evaluation:${run.id}:0`, `evaluation:${run.id}:0`]);
    expect(model.sent).toHaveLength(1);
    const [event] = await prisma.$queryRaw<{ quantity: bigint; events: number }[]>`SELECT sum(u.quantity)::bigint AS quantity, count(*)::int AS events
      FROM usage_events u JOIN workbench_agent_operations o ON o.id = u.source_id
      WHERE o.workspace_id=${workspaceId} AND o.operation_id=${ids[0]} AND u.metric='llm.total_tokens.monthly'`;
    expect(event).toEqual({ quantity: 12n, events: 1 });
    expect((await getReport(workspaceId, suite.id, run.id)).cells[0].state).toBe('scored');
  });

  it('fences stale workers and recovers expired leases without advancing later cells first', async () => {
    const suite = await saveSuite(workspaceId, sampleSuite());
    const run = await enqueueEvaluation(scope, suite.id, accepted());
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const model = offline();
    const ids: string[] = [];
    const tick = createEvaluationWorker(async (input: ExecutionInput) => {
      const result = await model.execute(input);
      ids.push(input.operationId);
      if (ids.length === 1) { entered.resolve(); await resume.promise; return { text: '过期写入' }; }
      return result;
    }, run.id);
    const original = tick();
    try {
      await Promise.race([entered.promise, original]);
      expect(await tick()).toBe(0);
      await prisma.$executeRaw`UPDATE workbench_evaluation_cells SET available_at = clock_timestamp() - INTERVAL '1 second'
        WHERE run_id=${run.id} AND ordinal=0`;
      expect(await tick()).toBe(1);
    } finally { resume.resolve(); await original; }
    expect(ids[0]).toBe(ids[1]);
    expect(model.sent).toHaveLength(1);
    expect((await getReport(workspaceId, suite.id, run.id)).cells[0].output).toBe('12 件，保证有货');
    await tick();
  });

  it('rejects foreign or unavailable releases, stale edits and cross-workspace history', async () => {
    const suite = await saveSuite(workspaceId, sampleSuite());
    await expect(saveSuite('account:other', sampleSuite())).rejects.toMatchObject({ status: 404 });
    await expect(saveSuite(workspaceId, sampleSuite(), { id: suite.id, revision: 2 })).rejects.toMatchObject({ status: 409 });
    await expect(getSuite('account:other', suite.id)).rejects.toMatchObject({ status: 404 });
    expect((await listSuites('account:other', 0)).items).toEqual([]);
    await expect(enqueueEvaluation(scope, suite.id, accepted(1, 3))).rejects.toMatchObject({ status: 404 });
    await expect(enqueueEvaluation(scope, suite.id, accepted(1, 1))).rejects.toMatchObject({ status: 422 });
    const run = await enqueueEvaluation(scope, suite.id, accepted());
    await expect(getReport('account:other', suite.id, run.id)).rejects.toMatchObject({ status: 404 });
    const adapter = offline();
    await prisma.authUser.update({ where: { id: actorId }, data: { banned: true } });
    try {
      const tick = createEvaluationWorker(adapter.execute, run.id);
      await tick(); await tick();
      expect(adapter.sent).toHaveLength(0);
      expect((await getReport(workspaceId, suite.id, run.id)).cells).toMatchObject([
        { state: 'error', score: null, output: null }, { state: 'error', score: null, output: null },
      ]);
    } finally { await prisma.authUser.update({ where: { id: actorId }, data: { banned: false } }); }
  });

  it('bounds queued runs under concurrency and preserves the underlying model token budget', async () => {
    const suite = await saveSuite(workspaceId, { ...sampleSuite(), cases: [sampleSuite().cases[0]] });
    const attempts = await Promise.allSettled(Array.from({ length: budget.activeRuns + 1 }, () => enqueueEvaluation(scope, suite.id, accepted())));
    const runs = attempts.flatMap(a => a.status === 'fulfilled' ? [a.value] : []);
    expect(runs).toHaveLength(budget.activeRuns);
    expect(attempts.find(a => a.status === 'rejected')).toMatchObject({ reason: { status: 429 } });
    const model = offline();
    const quota = await prisma.userQuotaOverride.create({ data: { userId: actorId, metric: 'llm.total_tokens.monthly', limit: 1n,
      enforcement: 'hard', windowType: 'month' } });
    try {
      for (const run of runs) {
        expect(await createEvaluationWorker(model.execute, run.id)()).toBe(1);
        expect((await getReport(workspaceId, suite.id, run.id)).cells[0]).toMatchObject({ state: 'error', score: null });
      }
      expect(model.sent).toHaveLength(0);
    } finally { await prisma.userQuotaOverride.delete({ where: { id: quota.id } }); }
  });
});
