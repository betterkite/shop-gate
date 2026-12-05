import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthSession } from '@/lib/auth/access';
import { prisma } from '@/lib/db/client';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { GET, POST } from './route';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { modelOptions } from '@/lib/workbench/agents/catalog';
import { getChat, submitTurn } from '@/lib/workbench/chat/store';
import { chatHandoffInboxRows } from '@/lib/workbench/chat/handoffs/store';
import { type Choices, type Handoff, type Send } from '@/lib/workbench/chat/handoffs/contracts';

vi.mock('@/lib/db/client', async () => {
  const { PrismaClient } = await import('@prisma/client');
  return {
    prisma: new PrismaClient({
      datasourceUrl: process.env.PI_AGENT_TEST_DATABASE_URL || 'postgresql://fixture@127.0.0.1:1/unused',
    }),
  };
});
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));

describe.skipIf(!process.env.PI_AGENT_TEST_DATABASE_URL)(
  'private chat handoffs through the authorized routes',
  () => {
    let ws: string, sender: string, receiver: string, outsider: string, chatId: string, libraryId: string;
    async function signIn(actorId: string) {
      const user = await prisma.authUser.findUniqueOrThrow({ where: { id: actorId } });
      const session = await prisma.authSession.create({
        data: {
          id: randomUUID(),
          userId: actorId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });
      vi.mocked(getAuthSession).mockResolvedValue({ user, session });
    }
    const url = (args: Record<string, string> = {}) =>
      'http://shop.invalid/api/workbench/chat/handoffs?' + new URLSearchParams({ workspace_id: ws, ...args });
    const get = (args: Record<string, string>) => GET(new Request(url(args)));
    const post = (command: object) =>
      POST(
        new Request(url(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }),
      );
    const inbox = (actorId: string) => prisma.$queryRaw<{ id: string }[]>(chatHandoffInboxRows(ws, actorId));
    async function prepare(): Promise<Send> {
      const response = await get({ view: 'choices', chat_id: chatId });
      expect(response.status).toBe(200);
      const choices = (await response.json()) as Choices;
      expect(choices.evidence.map((e) => e.seq)).toEqual([2, 3]);
      expect(choices.members.map((m) => m.id)).toContain(receiver);
      return {
        action: 'send',
        id: randomUUID(),
        chatId,
        recipientId: receiver,
        days: 3,
        goal: '交付新主图',
        nextStep: '分析展示比例',
        acceptance: '提供两个版本',
        evidenceHash: choices.evidenceHash,
        pins: [{ kind: 'library', id: libraryId, version: 1 }],
      };
    }
    beforeEach(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      // All transport stays inside the fixture. There is no worker invocation here.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw Error('unexpected network request');
        }),
      );
      ws = randomUUID();
      sender = randomUUID();
      receiver = randomUUID();
      outsider = randomUUID();
      chatId = randomUUID();
      libraryId = randomUUID();
      for (const [id, name] of [
        [sender, '发起人'],
        [receiver, '接收成员'],
        [outsider, '其他成员'],
      ]) {
        await prisma.authUser.create({ data: { id, name, role: 'member', email: id + '@example.invalid' } });
      }
      await prisma.userPermissionOverride.createMany({
        data: [sender, outsider].map((userId) => ({
          userId,
          permissionKey: 'workbench.deliver',
          effect: 'allow',
        })),
      });
      await prisma.project.create({ data: { id: ws, name: '交接测试空间', ownerId: sender } });
      await prisma.projectMembership.createMany({
        data: [receiver, outsider].map((userId) => ({ userId, projectId: ws, role: 'editor' })),
      });
      await signIn(sender);
      const scope = { actorId: sender, workspaceId: ws };
      const agent = await createAgent(scope, {
        name: '离线交接助手',
        purpose: '检查版本',
        prompt: '读取任务',
        model: modelOptions[0].id,
        maxTurns: 1,
        capabilities: [],
      });
      await publishAgent(scope, agent.id, 1);
      for (let seq = 1; seq <= 3; seq++) {
        const question =
          seq === 1
            ? 'older-private-instruction'
            : 'visible-question-' + seq + ' /workbench/shared-chat?id=private-share-token';
        const { turnId } = await submitTurn(
          scope,
          seq === 1
            ? { action: 'start', agent_id: agent.id, version: 1, request_id: chatId, question }
            : { action: 'ask', chat_id: chatId, after_turn: seq - 1, request_id: randomUUID(), question },
        );
        await prisma.$executeRaw`UPDATE workbench_chat_turns SET status='completed',answer=${'visible-answer-' + seq},finished_at=clock_timestamp(),context='private-runtime-data' WHERE id=${turnId}`;
      }
      await prisma.$executeRaw`INSERT INTO workbench_library_items(workspace_id,id,kind,latest_version,published_version) VALUES (${ws},${libraryId},'note',2,1)`;
      await prisma.$executeRaw`INSERT INTO workbench_library_versions(workspace_id,item_id,version,title,body,author) VALUES
      (${ws},${libraryId},1,'确认书','已发布文档',${sender}),(${ws},${libraryId},2,'草稿','private-draft',${sender})`;
      await prisma.$executeRaw`INSERT INTO workbench_library_decisions(workspace_id,item_id,version,action,actor) VALUES
      (${ws},${libraryId},1,'review',${receiver}),(${ws},${libraryId},1,'publish',${sender})`;
    });
    afterEach(async () => {
      try {
        // A later worker suite must never pick up this fixture’s accepted first turn.
        if (ws)
          await prisma.$executeRaw`DELETE FROM workbench_chats WHERE workspace_id=${ws} AND actor_id IN (${sender},${receiver},${outsider})`;
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });
    it('freezes two excerpts and a reviewed version, and accepts exactly once into the recipient’s own chat', async () => {
      const c = await prepare();
      expect((await post(c)).status).toBe(200);
      expect((await post(c)).status).toBe(200);
      expect((await inbox(receiver)).map((r) => r.id)).toEqual([c.id]);
      expect(await inbox(outsider)).toEqual([]);
      expect((await post({ action: 'accept', id: c.id })).status).toBe(404);
      await signIn(outsider);
      expect((await get({ view: 'detail', id: c.id })).status).toBe(404);
      await signIn(receiver);
      const item = (await (await get({ view: 'detail', id: c.id })).json()) as Handoff;
      expect(item).toMatchObject({
        status: 'pending',
        direction: 'received',
        destinationChatId: null,
        brief: {
          goal: c.goal,
          nextStep: c.nextStep,
          acceptance: c.acceptance,
          pins: [{ version: 1, id: libraryId }],
        },
      });
      const wire = JSON.stringify(item);
      for (const secret of [
        chatId,
        'older-private-instruction',
        'private-runtime-data',
        'private-draft',
        'private-share-token',
      ])
        expect(wire).not.toContain(secret);
      await expect(getChat({ workspaceId: ws, actorId: receiver }, chatId)).rejects.toMatchObject({
        status: 404,
      });
      expect(wire).toContain('链接已省略');
      const accepts = await Promise.all([
        post({ action: 'accept', id: c.id }),
        post({ action: 'accept', id: c.id }),
      ]);
      expect(accepts.map((r) => r.status)).toEqual([200, 200]);
      const [a, b] = await Promise.all(accepts.map((r) => r.json()));
      expect(a.chatId).toBe(b.chatId);
      const child = await getChat({ workspaceId: ws, actorId: receiver }, a.chatId);
      expect(child.chat).toMatchObject({ turnCount: 1, goal: c.goal, acceptance: c.acceptance, version: 1 });
      expect(child.turns).toHaveLength(1);
      expect(child.turns[0].status).toBe('queued');
      expect(child.turns[0].question).toContain('visible-question-2');
      expect(child.turns[0].question).toContain('visible-answer-3');
      expect(child.turns[0].question).toContain('version=1');
      expect(child.turns[0].question).not.toContain(chatId);
      await expect(getChat({ workspaceId: ws, actorId: sender }, a.chatId)).rejects.toMatchObject({
        status: 404,
      });
      expect(await inbox(receiver)).toEqual([]);
      await signIn(sender);
      expect((await (await get({ view: 'detail', id: c.id })).json()).destinationChatId).toBeNull();
    });
    it('rejects stale previews, an unpublished revision, a foreign version and another actor’s private chat', async () => {
      const c = await prepare();
      expect((await post({ ...c, evidenceHash: '0'.repeat(64) })).status).toBe(409);
      expect((await post({ ...c, pins: [{ ...c.pins[0], version: 2 }] })).status).toBe(404);
      expect((await post({ ...c, pins: [{ ...c.pins[0], id: randomUUID() }] })).status).toBe(404);
      expect((await post({ ...c, recipientId: sender })).status).toBe(422);
      await signIn(outsider);
      expect((await get({ view: 'choices', chat_id: chatId })).status).toBe(404);
      expect((await post(c)).status).toBe(404);
      expect(await inbox(receiver)).toEqual([]);
    });
    it('validates an accepted project receipt on both sides and stops import when the recipient loses source-read permission', async () => {
      const c = await prepare();
      const missionId = randomUUID(),
        generationId = randomUUID(),
        requestId = randomUUID(),
        receiptId = 'receipt_' + randomUUID();
      const hash = (value: unknown) => 'sha256:' + hashPiAgentProvenance(value);
      const specHash = hash({}),
        items = [{ path: 'data_file/final/result.txt', role: 'subject', bytes: 0, sha256: hash('') }];
      const payload = {
        schemaVersion: 1,
        missionId,
        generationId,
        projectId: ws,
        requestId,
        candidateVersion: 2,
        missionSpecSha256: specHash,
        artifacts: { subjectManifestSha256: hash(items), items, issues: [] },
        decision: { verdict: 'accepted' },
        validation: { runId: requestId },
        preview: {
          url: 'http://localhost:4311',
          port: 4311,
          httpStatus: 200,
          responseSha256: hash('fixture'),
        },
      };
      await prisma.userRequest.create({
        data: { id: requestId, projectId: ws, instruction: '核对版本', status: 'completed' },
      });
      await prisma.agentMission.create({
        data: {
          id: missionId,
          generationId,
          projectId: ws,
          requestId,
          spec: {},
          specHash,
          status: 'completed',
          candidateVersion: 2,
          activeSlot: null,
          completedAt: new Date(),
        },
      });
      await prisma.agentEvidenceReceipt.create({
        data: {
          id: receiptId,
          missionId,
          candidateVersion: 2,
          receiptType: 'acceptance',
          verdict: 'accepted',
          subjectHash: hash(items),
          receiptHash: hash(payload),
          payload,
        },
      });
      await prisma.agentMission.update({ where: { id: missionId }, data: { acceptedReceiptId: receiptId } });
      const pin = { kind: 'project' as const, id: receiptId, version: 2 };
      expect((await post({ ...c, pins: [{ ...pin, version: 1 }] })).status).toBe(404);
      expect((await post({ ...c, pins: [pin] })).status).toBe(200);
      await signIn(receiver);
      const item = (await (await get({ view: 'detail', id: c.id })).json()) as Handoff;
      expect(item.brief?.pins[0]).toMatchObject({ ...pin, digest: hash(payload) });
      expect(JSON.stringify(item)).not.toContain('localhost:4311');
      await prisma.userPermissionOverride.create({
        data: { userId: receiver, permissionKey: 'project.source.read', effect: 'deny' },
      });
      expect((await get({ view: 'detail', id: c.id })).status).toBe(404);
      expect((await post({ action: 'accept', id: c.id })).status).toBe(404);
      await signIn(sender);
      expect((await post({ action: 'revoke', id: c.id })).status).toBe(200);
    });
    it('revokes or expires pending access without retaining excerpts in the response, and checks live membership', async () => {
      const c = await prepare();
      const expiredId = randomUUID(),
        pendingId = randomUUID();
      for (const id of [c.id, expiredId, pendingId]) expect((await post({ ...c, id })).status).toBe(200);
      expect((await post({ action: 'revoke', id: c.id })).status).toBe(200);
      await prisma.$executeRaw`UPDATE workbench_chat_handoffs SET created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE id=${expiredId}`;
      await signIn(receiver);
      const history = (await (await get({ view: 'history' })).json()) as { rows: Handoff[] };
      const revoked = history.rows.find((x) => x.status === 'revoked')!,
        expired = history.rows.find((x) => x.status === 'expired')!,
        pending = history.rows.find((x) => x.status === 'pending')!;
      for (const item of [expired, revoked]) {
        const r = await (await get({ view: 'detail', id: item.id })).json();
        expect(r).not.toHaveProperty('brief');
        expect((await post({ action: 'accept', id: item.id })).status).toBe(409);
      }
      await prisma.projectMembership.deleteMany({ where: { userId: receiver, projectId: ws } });
      expect(await inbox(receiver)).toEqual([]);
      expect((await post({ action: 'accept', id: pending.id })).status).toBe(404);
    });
  },
);
