import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../scripts/checks/isolated-postgres.mjs';
import { workspaceFiles, fileLinks } from '../files/store';
import { readInbox, inboxLink } from '../inbox';
import { policyView } from './store';
import { spaceUsage, recentRange } from './usage';
import { tickChatRetention } from './retention';
vi.mock('@/lib/auth/access', () => ({ getAuthSession: async () => null }));
let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_t, k) {
        const v = Reflect.get(db, k);
        return typeof v === 'function' ? v.bind(db) : v;
      },
    },
  ),
}));
describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'space policy on fully migrated PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      fixture = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: fixture.url });
      await db.authUser.create({
        data: { id: 'governor', name: '负责人', email: 'governor@example.invalid' },
      });
    }, 60000);
    afterAll(async () => {
      await db?.$disconnect();
      await fixture?.close();
    });
    it('serializes concurrent monthly reservations, freezes rates, and accounts for partially metered calls', async () => {
      const ws = 'budget-team',
        actor = 'governor',
        agent = 'analyst';
      const rates = JSON.stringify({ demo: { input: 2, output: 4, cached: 1 } });
      await db.$executeRaw`INSERT INTO workbench_space_policies(workspace_id,revision,monthly_tokens,rates,updated_by)
      VALUES(${ws},1,100,${rates}::jsonb,${actor})`;
      await db.$executeRaw`INSERT INTO workbench_agents(workspace_id,id,created_by,draft) VALUES(${ws},${agent},${actor},'{}'::jsonb)`;
      await db.$executeRaw`INSERT INTO workbench_agent_releases(workspace_id,agent_id,version,draft_revision,definition,published_by)
      VALUES(${ws},${agent},1,1,'{"budget":{"inputTokens":50,"outputTokens":30}}'::jsonb,${actor})`;
      const start = (
        id: string,
      ) => db.$executeRaw`INSERT INTO workbench_agent_operations(id,workspace_id,operation_id,actor_id,agent_id,version,input_hash)
      VALUES(${id},${ws},${id},${actor},${agent},1,'hash')`;
      const ids = [randomUUID(), randomUUID()];
      const both = await Promise.allSettled(ids.map(start));
      expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const id = ids[both.findIndex((r) => r.status === 'fulfilled')];
      expect((await policyView(ws)).tokens).toBe(80);
      await db.$executeRaw`UPDATE workbench_agent_operations SET state='complete',tokens=48 WHERE id=${id}`;
      await db.usageEvent.create({
        data: {
          idempotencyKey: id,
          occurredAt: new Date(),
          metric: 'agent.requests.daily',
          sourceType: 'workbench_agent',
          sourceId: id,
          quantity: 1n,
          metadata: {
            calls: [
              {
                model: 'demo',
                stage: 'execution',
                usageReported: true,
                inputTokens: 8,
                outputTokens: 4,
                cachedInputTokens: 2,
              },
              { model: 'other', stage: 'planning', usageReported: true, inputTokens: 32, outputTokens: 2, cachedInputTokens: 0 },
              { model: 'other', stage: 'execution', usageReported: true, inputTokens: 2, outputTokens: 0 },
              { model: 'other', stage: 'execution', usageReported: false, inputTokens: 0, outputTokens: 0 },
            ],
          },
        },
      });
      await db.$executeRaw`UPDATE workbench_space_policies SET revision=2,rates='{}'::jsonb WHERE workspace_id=${ws}`;
      const usage = await spaceUsage(ws, recentRange());
      expect(usage.cache).toEqual({ hits: 2, knownInput: 40, knownCalls: 2, percent: 5 });
      expect((await spaceUsage('other', recentRange())).cache.percent).toBeNull();
      expect(usage.breakdown[0]).toMatchObject({
        cached: 2,
        cacheInputs: 8,
        priced: 1,
        estimatedYuan: 0.00003,
      });
      expect((await policyView(ws)).tokens).toBe(48);
      expect((await policyView('other')).tokens).toBe(0);
    });
    it('reserves image costs before dispatch and rejects oversize storage without losing a receipt', async () => {
      const ws = 'image-governance';
      await db.$executeRaw`INSERT INTO workbench_space_policies(workspace_id,revision,monthly_image_cents,storage_bytes,updated_by)
      VALUES(${ws},1,5,4,'governor')`;
      const put = (
        data: Uint8Array,
      ) => db.$executeRaw`INSERT INTO workbench_image_references(id,workspace_id,actor_id,mime,width,height,content,digest)
      VALUES(${randomUUID()},${ws},'governor','image/png',1,1,${data},${randomUUID()})`;
      await put(new Uint8Array(4));
      await expect(put(new Uint8Array(1))).rejects.toThrow('storage');
      const id = randomUUID();
      await db.$executeRaw`INSERT INTO workbench_image_plans(id,workspace_id,actor_id,series_id,purpose,instructions,prompt,size,reference_ids,model,estimate_cents,cap_cents)
      VALUES(${id},${ws},'governor',${id},'listing','测试','测试','1024x1024',ARRAY[]::text[],'test',5,10)`;
      await expect(
        db.$executeRaw`UPDATE workbench_image_plans SET confirmed_at=now(),state='running' WHERE id=${id}`,
      ).rejects.toThrow('image budget');
      expect((await policyView(ws)).images).toBe(0);
    });
    it('scopes personal follow-up items and links to all pages of failed conversations', async () => {
      await db.authUser.update({ where: { id: 'governor' }, data: { role: 'admin' } });
      const ws = 'account:governor';
      for (let i = 0; i < 21; i++) {
        const id = randomUUID();
        await db.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title,turn_count)
        VALUES(${ws},'governor',${id},'x',1,'助手',${'提问 ' + i},1)`;
        await db.$executeRaw`INSERT INTO workbench_chat_turns(id,workspace_id,actor_id,chat_id,seq,request_id,question,context,status,finished_at)
        VALUES(${randomUUID()},${ws},'governor',${id},1,${randomUUID()},'test','{}','failed',now())`;
      }
      const scope = { workspaceId: ws, actorId: 'governor' };
      const a = await readInbox(scope, 1),
        b = await readInbox(scope, 2);
      expect(a.more).toBe(true);
      expect(a.rows).toHaveLength(20);
      expect(b.rows).toHaveLength(1);
      expect(new Set([...a.rows, ...b.rows].map((r) => r.id)).size).toBe(21);
      expect(inboxLink(ws, a.rows[0])).toContain('chat_id=' + a.rows[0].id);
      await expect(readInbox({ ...scope, workspaceId: 'account:other' }, 1)).rejects.toThrow('找不到');
    });
    it('lists private files by account and space, including the second page', async () => {
      const ws = 'file-permissions',
        scope = { workspaceId: ws, actorId: 'governor' };
      await db.authUser.create({
        data: { id: 'other-file-owner', name: '同事', email: 'other-file-owner@example.invalid' },
      });
      await db.$executeRaw`INSERT INTO workbench_chat_files(id,workspace_id,actor_id,name,mime,content,excerpt,clipped,digest)
      SELECT gen_random_uuid()::text,${ws},'governor','商品-'||n||'.csv','text/csv',decode('61','hex'),'a',false,'d'
      FROM generate_series(1,21)n`;
      for (const [space, owner] of [
        [ws, 'other-file-owner'],
        ['other-space', 'governor'],
      ]) {
        await db.$executeRaw`INSERT INTO workbench_chat_files(id,workspace_id,actor_id,name,mime,content,excerpt,clipped,digest)
        VALUES(${randomUUID()},${space},${owner},'商品-保密.csv','text/csv',decode('61','hex'),'a',false,'d')`;
      }
      const first = await workspaceFiles(scope, '商品', 'chat', 1),
        second = await workspaceFiles(scope, '商品', 'chat', 2);
      expect(first.rows).toHaveLength(20);
      expect(first.more).toBe(true);
      expect(second.rows).toHaveLength(1);
      expect(second.more).toBe(false);
      expect([...first.rows, ...second.rows].map((f) => f.name)).not.toContain('商品-保密.csv');
      expect(fileLinks(ws, second.rows[0]).download).toContain('workspace_id=file-permissions&download=1');
    });
    it('expires only inactive private chats under an explicit policy and records its revision', async () => {
      const ws = 'retention-team';
      await db.$executeRaw`INSERT INTO workbench_space_policies(workspace_id,revision,private_chat_days,updated_by) VALUES(${ws},1,7,'governor')`;
      const shared = randomUUID(),
        old = randomUUID(),
        active = randomUUID();
      for (const id of [shared, old, active])
        await db.$executeRaw`INSERT INTO workbench_chats(workspace_id,actor_id,id,agent_id,version,agent_name,title,shared_id,updated_at)
      VALUES(${ws},'governor',${id},'x',1,'助手','历史任务',${id === shared ? randomUUID() : null},now()-interval '20 days')`;
      await db.$executeRaw`INSERT INTO workbench_chat_continuations(id,request_id,workspace_id,actor_id,chat_id,question)
      VALUES(${randomUUID()},${randomUUID()},${ws},'governor',${active},'待处理')`;
      expect(await tickChatRetention()).toBe(1);
      expect(await tickChatRetention()).toBe(0);
      const log = await db.$queryRaw<
        { chat_id: string; revision: number }[]
      >`SELECT chat_id,revision FROM workbench_retention_receipts`;
      expect(log).toEqual([{ chat_id: old, revision: 1 }]);
    });
  },
);
