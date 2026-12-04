import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
let routes: typeof import('@/app/api/workbench/boards/route');
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { readOverviewLocation } from '@/lib/bi/overview-contracts';
import { cardDetailSchema, evidenceHref } from '@/lib/workbench/boards/contracts';
import { exportCard, openCard } from '@/lib/workbench/boards/client';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({ get prisma() { return db; } }));
// Substitute cookie lookup only. Session validity, BI data permissions,
// workbench capabilities, shared membership and SQL all use the real modules.
vi.mock('@/lib/auth/access', () => ({ getAuthSession: async (headers: Headers) => {
  const session = await db.authSession.findUnique({ where: { id: 'session-' + headers.get('test-user') }, include: { user: true } });
  return session && { user: session.user, session };
} }));

const actor = 'board-author', editor = 'board-editor', viewer = 'board-viewer';
const shared = 'board-team', personal = 'account:' + actor;
const dataset = 'board-ledger', version = 3;
const boardId = randomUUID();
const source = { run_id: randomUUID(), result_id: randomUUID(), dataset_id: dataset, dataset_version: version };
const second = randomUUID(), conversation = randomUUID();

function api(workspace: string, user: string, params: Record<string, string> = {}, command?: unknown) {
  const query = new URLSearchParams({ workspace_id: workspace, ...params });
  const request = new NextRequest('http://localhost/api/workbench/boards?' + query, {
    headers: { 'test-user': user, 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
    ...(command !== undefined && { method: 'POST', body: JSON.stringify(command) }),
  });
  return command ? routes.POST(request) : routes.GET(request);
}
async function ok(response: Promise<Response>) {
  const res = await response;
  const payload = await res.json();
  expect(res.status, JSON.stringify(payload)).toBe(200);
  return payload.data;
}
const save = (resultId: string = source.result_id) => ({ action: 'save', board_id: boardId, title: '门店净销售额', ...source, result_id: resultId });

describe.runIf(process.env.SHOPGATE_BOARDS_TEST_POSTGRES === '1')('BI board API on disposable PostgreSQL', () => {
  let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
  let url: string;
  let savedId: string;
  beforeAll(async () => {
    fixtureDb = await openWorkbenchDatabase([
      '20261204010500_workbench_boards',
    ], { legacy: true });
    url = fixtureDb.url;
    db = new PrismaClient({ datasourceUrl: url });
    routes = await import('@/app/api/workbench/boards/route');
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    const profile = await db.permissionProfile.create({ data: { key: 'board-test-roles', name: '经营看板测试',
      grants: { create: ['workbench.read', 'workbench.edit', 'commerce.data.read', 'project.read', 'project.update']
        .map(permissionKey => ({ permissionKey, effect: 'allow' })) } } });
    for (const id of [actor, editor, viewer]) {
      await db.authUser.create({ data: { id, permissionProfileId: profile.id, name: id, email: id + '@example.invalid' } });
      await db.authSession.create({ data: { id: 'session-' + id, userId: id, token: randomUUID(), expiresAt: new Date(Date.now() + 3600000) } });
    }
    await db.project.create({ data: { id: shared, name: '测试门店', ownerId: actor, memberships: {
      create: [{ userId: editor, role: 'editor' }, { userId: viewer, role: 'viewer' }] } } });
    const scope = await db.agentExecutionScope.create({ data: { workspaceId: shared, kind: 'bi_dataset', datasetId: dataset, sharedProjectId: shared } });
    await db.biAgentConversation.create({ data: { id: conversation, actorUserId: actor, executionScopeId: scope.id, title: '门店经营', version: 1 } });
    const question = await db.biAgentRequest.create({ data: { actorUserId: actor, conversationId: conversation, executionScopeId: scope.id,
      instruction: '比较门店的净销售额', idempotencyKey: randomUUID(), pageScope: { module: 'overview' }, datasetVersion: version,
      inputHash: '0'.repeat(64), model: 'fixture', sessionId: 'session-' + actor } });
    await db.agentRun.create({ data: { id: source.run_id, status: 'completed', actorUserId: actor, biRequestId: question.id, executionScopeId: scope.id,
      workspaceKey: 'sha256:' + '0'.repeat(64), provider: 'fixture', model: 'fixture', frameworkVersion: 'test', buildRevision: 'test',
      profileHash: 'test', promptHash: 'test', toolHash: 'test', skillHash: 'test', workspaceHash: 'test' } });
    for (const resultId of [source.result_id, second]) {
      const total = resultId === second ? 0 : 104;
      await db.biAgentResult.create({ data: { id: resultId, runId: source.run_id, operationId: randomUUID(), total,
        metadata: { workspace_id: shared, dataset_id: dataset, version, accounting_revision: version, total,
          summary: { metrics: { net_sales: '0.00', product_cost: null }, quality: {} },
          range: { start: '2026-11-01', end: '2026-11-30', refund_basis: 'payment' } },
        query: { dimension: 'store', metrics: ['net_sales', 'product_cost'] } } });
      for (let offset = 0; offset < total; offset += 100) {
        const rows = Array.from({ length: Math.min(100, total - offset) }, (_, i) => ({
          key: 'k' + (offset + i), name: offset + i === 103 ? '=Z103' : '门店' + (offset + i),
          metrics: { net_sales: '0.00', product_cost: null }, quality: {},
        }));
        await db.biAgentResultPage.create({ data: { resultId, page: 1 + offset / 100, rows, digest: hashPiAgentProvenance(rows) } });
      }
      await db.biAgentResult.update({ where: { id: resultId }, data: { collected: total, complete: true } });
    }
    await db.biAgentAnswer.create({ data: { runId: source.run_id, content: { kind: 'answer', text: '两项指标见原始明细。',
      evidence_ids: [source.result_id, second] } } });
    const created = await ok(api(shared, actor, {}, { ...save(), new_board: { id: boardId, title: '周复盘', visibility: 'workspace' } }));
    savedId = created.card_id;
  }, 60000);
  afterAll(async () => {
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); await db?.$disconnect();
    await fixtureDb?.close();
  });

  it('reopens the original answer and full table through a fresh client, and exports only matching scoped rows', async () => {
    await db.$disconnect(); db = new PrismaClient({ datasourceUrl: url });
    vi.stubGlobal('fetch', async (input: string) => routes.GET(new NextRequest(new URL(input, 'http://localhost'), { headers: { 'test-user': actor } })));
    const reopened = await openCard(shared, boardId, savedId, 6, '');
    expect(reopened).toMatchObject({ total: 104, question_page: 1, card: { ...source, total: 104 }, answer: { text: '两项指标见原始明细。' } });
    expect(reopened.rows.at(-1)).toMatchObject({ key: 'k103', metrics: { net_sales: '0.00', product_cost: null } });
    const href = new URL(evidenceHref(reopened), 'http://localhost');
    expect(readOverviewLocation(href.search)).toMatchObject({ workspaceId: shared, datasetId: dataset, conversationId: conversation,
      assistantViews: [{ result: source.result_id, run: source.run_id, open: true }] });
    const filtered = await openCard(shared, boardId, savedId, 1, '=z');
    expect(filtered.total).toBe(1);
    const csv = await (await exportCard(filtered, '=z', new AbortController().signal)).text();
    expect(csv).toContain('"k103","\'=Z103","0.00","待核算"');
    expect(csv).not.toContain('"k102"');
    const all = await (await exportCard(reopened, '', new AbortController().signal)).text();
    expect(all.trim().split('\r\n')).toHaveLength(105);
    expect((await openCard(shared, boardId, savedId, 1, '%')).total).toBe(0);
    vi.unstubAllGlobals();
  });

  it('shares the board name only, enforces viewer roles and rejects private cross-actor/cross-workspace access', async () => {
    for (const other of [editor, viewer]) {
      expect((await ok(api(shared, other))).boards).toContainEqual({ id: boardId, title: '周复盘', visibility: 'workspace' });
      expect((await ok(api(shared, other, { board_id: boardId }))).cards).toEqual([]);
      for (const size of ['20', '100']) expect((await api(shared, other, { board_id: boardId, card_id: savedId, page_size: size })).status).toBe(404);
    }
    expect((await ok(api(shared, viewer))).can_edit).toBe(false);
    expect((await api(shared, viewer, {}, save())).status).toBe(403);
    expect((await api(shared, editor, {}, save())).status).toBe(404);
    expect((await api(personal, editor, { board_id: boardId })).status).toBe(404);
    expect((await api(personal, actor, { board_id: boardId, card_id: savedId })).status).toBe(404);
    const id = randomUUID(), board = { id, title: '私有', visibility: 'private' };
    expect((await api(personal, actor, {}, { ...save(), board_id: id, new_board: board })).status).toBe(404);
    expect((await ok(api(personal, actor))).boards).not.toContainEqual(board);
    await ok(api(personal, actor, {}, { action: 'create', board }));
    expect((await ok(api(personal, actor))).boards).toContainEqual(board);
    expect((await api(personal, actor, {}, { action: 'create', board: { ...board, id: randomUUID(), visibility: 'workspace' } })).status).toBe(422);
    const privateTeamBoard = { ...board, id: randomUUID() };
    await ok(api(shared, actor, {}, { action: 'create', board: privateTeamBoard }));
    expect((await ok(api(shared, editor))).boards).not.toContainEqual(privateTeamBoard);
    expect((await api(shared, editor, { board_id: privateTeamBoard.id })).status).toBe(404);
  });

  it('keeps personal snapshots in their original workspace and enforces BI permission revocation on reopen', async () => {
    const privateScope = await db.agentExecutionScope.create({ data: { kind: 'bi_dataset', workspaceId: personal,
      ownerUserId: actor, datasetId: dataset } });
    const conv = await db.biAgentConversation.create({ data: { executionScopeId: privateScope.id, actorUserId: actor, title: '个人复盘' } });
    const q = await db.biAgentRequest.create({ data: { conversationId: conv.id, executionScopeId: privateScope.id,
      actorUserId: actor, idempotencyKey: randomUUID(), instruction: '个人分析', inputHash: '1'.repeat(64),
      pageScope: { module: 'overview' }, datasetVersion: version, model: 'fixture' } });
    const original = await db.agentRun.findUniqueOrThrow({ where: { id: source.run_id } });
    const run = await db.agentRun.create({ data: { ...original, id: randomUUID(), runInstanceId: randomUUID(),
      executionScopeId: privateScope.id, biRequestId: q.id, status: 'running' } });
    const template = await db.biAgentResult.findUniqueOrThrow({ where: { id: second } });
    const result = await db.biAgentResult.create({ data: { ...template, id: randomUUID(), runId: run.id,
      metadata: { ...(template.metadata as Prisma.JsonObject), workspace_id: personal }, query: template.query as Prisma.JsonObject } });
    const unrelated = await db.biAgentResult.create({ data: { ...template, id: randomUUID(), runId: run.id, operationId: randomUUID(),
      metadata: result.metadata as Prisma.JsonObject, query: template.query as Prisma.JsonObject } });
    await db.biAgentAnswer.create({ data: { runId: run.id, content: { kind: 'answer', text: '个人依据。',
      evidence_ids: [result.id] } } });
    const id = randomUUID(), personalSave = { ...save(result.id), run_id: run.id, board_id: id,
      new_board: { id, title: '个人分析板', visibility: 'private' } };
    expect((await api(personal, actor, {}, personalSave)).status).toBe(404);
    await db.agentRun.update({ where: { id: run.id }, data: { status: 'completed' } });
    expect((await api(personal, actor, {}, { ...personalSave, result_id: unrelated.id })).status).toBe(404);
    const own = await ok(api(personal, actor, {}, personalSave));
    expect((await ok(api(personal, actor, { board_id: id, card_id: own.card_id }))).answer.text).toBe('个人依据。');
    expect((await api(shared, actor, {}, { ...save(result.id), run_id: run.id })).status).toBe(404);
    expect((await api(personal, editor, { board_id: id, card_id: own.card_id })).status).toBe(404);
    const revoked = await db.userPermissionOverride.create({ data: { userId: actor, permissionKey: 'commerce.data.read', effect: 'deny' } });
    try {
      expect((await api(personal, actor, { board_id: id, card_id: own.card_id })).status).toBe(403);
      expect((await api(shared, actor, { board_id: boardId })).status).toBe(403);
    } finally { await db.userPermissionOverride.delete({ where: { id: revoked.id } }); }
  });

  it('rejects unrelated results and wrong versions, serializes save retries and preserves layout and empty evidence', async () => {
    for (const bad of [{ dataset_id: 'different' }, { dataset_version: version + 1 }, { run_id: randomUUID() }, { result_id: randomUUID() }]) {
      expect((await api(shared, actor, {}, { ...save(), ...bad })).status).toBe(404);
    }
    expect((await api(shared, actor, {}, { ...save(), rows: [{ name: 'foreign' }] })).status).toBe(422);
    const ids = await Promise.all([ok(api(shared, actor, {}, save(second))), ok(api(shared, actor, {}, save(second)))]);
    expect(ids[0]).toEqual(ids[1]);
    const card = { board_id: boardId, card_id: ids[0].card_id };
    const empty = cardDetailSchema.parse(await ok(api(shared, actor, card)));
    expect(empty.total).toBe(0); expect(empty.rows).toEqual([]);
    await ok(api(shared, actor, {}, { action: 'style', ...card, title: '空结果', width: 'full' }));
    await ok(api(shared, actor, {}, { action: 'move', ...card, adjacent_id: savedId, direction: 'up' }));
    const detail = await ok(api(shared, actor, { board_id: boardId }));
    expect(detail.cards).toHaveLength(2); expect(detail.cards[0]).toMatchObject({ id: card.card_id, title: '空结果', width: 'full' });
    expect((await api(shared, actor, {}, { action: 'move', ...card, adjacent_id: savedId, direction: 'up' })).status).toBe(409);
  });
});
