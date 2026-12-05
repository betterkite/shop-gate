import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { createAgentExecutor } from '@/lib/workbench/agents/runtime';
import { NativeTextProvider } from '@/lib/workbench/agents/native-provider';
import { decideTurn } from '@/lib/workbench/chat/events/store';
import { makeChatDocumentTool } from '@/lib/workbench/chat/document-tool';
import { pdfFixture, workbookFixture } from '@/lib/workbench/documents/report-fixtures.test-support';
import { PrismaClient } from '@prisma/client';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../../scripts/checks/isolated-postgres.mjs';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { readShared } from '@/lib/workbench/chat/controls';
import { createChatTick } from '@/lib/workbench/chat/runtime';
import { getChat, tickContinuations } from '@/lib/workbench/chat/store';
import { chatFileHref, toRef, type ChatAttachment } from '@/lib/workbench/chat/file-contracts';
import { POST as uploadReference } from '@/app/api/workbench/images/references/route';
import { GET as readImage } from '@/app/api/workbench/images/assets/[id]/route';
import { POST as ask } from '../route';
import { POST as change } from '../controls/route';
import { GET as choices, POST as upload } from './route';
import { DELETE as remove, GET as content } from './[id]/route';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const member = Reflect.get(db, key);
        return typeof member === 'function' ? member.bind(db) : member;
      },
    },
  ),
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (headers: Headers) => {
    const userId = headers.get('fixture-user');
    return userId
      ? { user: { id: userId, role: 'member' }, session: { id: 'session-' + userId, userId } }
      : null;
  },
}));
const workspace = 'files-team';
const alice = { workspaceId: workspace, actorId: 'alice' };
const root = 'http://localhost';
function request(path: string, actor: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (actor) headers.set('fixture-user', actor);
  return new Request(root + path, { ...init, headers });
}
const qs = '?workspace_id=' + workspace;
const post = (actor: string, body: object, suffix = '') =>
  request('/api/workbench/chat' + (suffix ? '/controls' : '') + qs + suffix, actor, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
async function document(name: string, text: string, actor = 'alice'): Promise<ChatAttachment> {
  const res = await upload(
    request('/api/workbench/chat/files' + qs, actor, {
      method: 'POST',
      headers: { 'X-Chat-Filename': encodeURIComponent(name) },
      body: text,
    }),
  );
  expect(res.status).toBe(201);
  return res.json();
}

describe.runIf(process.env.SHOPGATE_CHAT_TEST_POSTGRES === '1')(
  'private chat attachments and continuation promotion in isolated PostgreSQL',
  () => {
    let testDatabase: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    let agentId: string;
    beforeAll(async () => {
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      testDatabase = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: testDatabase.url });
      const profile = await db.permissionProfile.create({
        data: {
          name: '对话附件',
          key: 'chat-files',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.deliver',
              'workbench.run',
              'project.read',
              'project.update',
              'agent.run',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['alice', 'bob']) {
        await db.authUser.create({
          data: { id, name: id, email: id + '@fixture.invalid', permissionProfileId: profile.id },
        });
        await db.authSession.create({
          data: {
            id: 'session-' + id,
            userId: id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        });
      }
      await db.project.create({
        data: {
          id: workspace,
          name: '附件工作空间',
          ownerId: 'alice',
          memberships: { create: { userId: 'bob', role: 'editor' } },
        },
      });
      const agent = await createAgent(alice, {
        name: '文件助手',
        purpose: '附件验收',
        prompt: '处理材料',
        model: PI_AGENT_DEFAULT_MODEL,
        capabilities: [],
        maxTurns: 1,
      });
      await publishAgent(alice, agent.id, agent.revision);
      agentId = agent.id;
    }, 60000);
    afterAll(async () => {
      try {
        await db?.$disconnect();
      } finally {
        await testDatabase?.close();
        vi.unstubAllEnvs();
      }
    });

    it('scopes listing, preview, original download and removal to the signed-in owner and workspace', async () => {
      const markdown = '# 报告\\n<script>example</script>\\n';
      const [a, b] = await Promise.all([document('日报.md', markdown), document('日报.md', markdown)]);
      expect(a).toEqual(b);
      const link = chatFileHref(workspace, a);
      expect((await content(request(link, ''), params(a.id))).status).toBe(401);
      expect((await content(request(link, 'bob'), params(a.id))).status).toBe(404);
      expect((await content(request(chatFileHref('account:alice', a), 'alice'), params(a.id))).status).toBe(
        404,
      );
      const preview = await content(request(link, 'alice'), params(a.id));
      expect(preview.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(preview.headers.get('content-security-policy')).toContain('sandbox');
      expect(await preview.text()).toBe(markdown);
      const download = await content(request(chatFileHref(workspace, a, true), 'alice'), params(a.id));
      expect(download.headers.get('content-disposition')).toContain(
        "filename*=UTF-8''" + encodeURIComponent(a.name),
      );
      expect(await download.text()).toBe(markdown);
      const list = await choices(request('/api/workbench/chat/files' + qs, 'bob'));
      expect((await list.json()).files).toEqual([]);
      expect((await remove(request(link, 'bob', { method: 'DELETE' }), params(a.id))).status).toBe(404);
      expect((await remove(request(link, 'alice', { method: 'DELETE' }), params(a.id))).status).toBe(204);
    });

    it('previews located text, preserves the private original, and signals an empty PDF before saving', async () => {
      for (const [name, bytes, location] of [
        ['book.xlsx',workbookFixture(),'工作表「订单」第 310 行'],
        ['invoice.pdf',pdfFixture(['','order-778']),'第 2 页'],
      ] as const) {
        const response = await upload(request('/api/workbench/chat/files'+qs,'alice',{
          method:'POST',headers:{'X-Chat-Filename':name},body:new Uint8Array(bytes),
        }));
        expect(response.status, name + ' · ' + (response.ok ? '' : await response.clone().text())).toBe(201);
        const doc:ChatAttachment = await response.json();
        const preview = await content(request(chatFileHref(workspace,doc),'alice'),params(doc.id));
        expect(preview.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(await preview.text()).toContain(location);
        const raw = await content(request(chatFileHref(workspace,doc,true),'alice'),params(doc.id));
        expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
        expect((await content(request(chatFileHref(workspace,doc),'bob'),params(doc.id))).status).toBe(404);
      }
      const res = await upload(request('/api/workbench/chat/files'+qs,'alice',{
        method:'POST',headers:{'X-Chat-Filename':'scan.pdf'},body:new Uint8Array(pdfFixture([''])),
      }));
      expect(res.status).toBe(422);
      expect((await res.json()).message).toContain('文字层');
    });

    it('uses a controlled PI transport to look up the approved CSV tail and persist a verifiable private citation', async () => {
      const csv = 'sku,count\n' + 'a,1\n'.repeat(1800) + 'ORD-990,18';
      const doc = await document('受权长表.csv',csv);
      const agent = await createAgent(alice,{name:'查表',purpose:'查询行',prompt:'使用附件工具',model:PI_AGENT_DEFAULT_MODEL,capabilities:[],maxTurns:2});
      await publishAgent(alice,agent.id,agent.revision);
      const started = await ask(post('alice',{action:'start',agent_id:agent.id,version:1,question:'末行是什么？',request_id:randomUUID(),attachments:[toRef(doc)]}));
      expect(started.status).toBe(200);
      const {chatId,turnId} = await started.json();
      const bodies:string[] = [];
      const execute = createAgentExecutor(() => new OpenAICompatibleProvider({apiKey:'offline-fixture', maxRetries:0, fetchImpl:async (_url,init) => {
        const body = String(init?.body);
        const payload = JSON.parse(body);
        bodies.push(body);
        const result = payload.messages.find((m:{role:string}) => m.role==='tool');
        const delta = result ? {content: result.content.includes('ORD-990,18') ? 'ORD-990,18（第 1802 行）' : '缺少原件数据'} :
          {tool_calls:[{index:0,id:'lookup',function:{name:'read_turn_attachment',arguments:JSON.stringify({fileId:doc.id,tail:true})}}]};
        const frame = {id:'controlled',model:payload.model,choices:[{index:0,delta,finish_reason:result?'stop':'tool_calls'}],usage:{prompt_tokens:12,completion_tokens:5,total_tokens:17}};
        return new Response('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
      }}));
      await createChatTick(execute)();
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toContain('read_turn_attachment');
      expect(bodies[0]).not.toContain('ORD-990');
      expect((await getChat(alice,chatId)).turns[0]).toMatchObject({status:'completed',answer:'ORD-990,18（第 1802 行）'});
      const receipts = await db.$queryRaw<{payload:{sources:unknown[]}}[]>`SELECT payload FROM workbench_chat_events WHERE turn_id=${turnId} AND kind='tool'`;
      expect(receipts.flatMap(row=>row.payload.sources)).toContainEqual(expect.objectContaining({
        title:'受权长表.csv · 第 1802 行',href:chatFileHref(workspace,doc),excerpt:'ORD-990,18',
        sha256:createHash('sha256').update(csv).digest('hex'),digestOf:'content',
      }));
    });

    it('rejects cross-owner, cross-space, unselected, revoked and stale-lease document lookups', async () => {
      const [selected,unselected,foreign] = await Promise.all([document('selected.txt','visible'),document('other.txt','unselected'),document('their.txt','foreign','bob')]);
      const res = await ask(post('alice',{action:'start',agent_id:agentId,version:1,question:'权限核对',request_id:randomUUID(),attachments:[toRef(selected)]}));
      expect(res.status).toBe(200);
      const {turnId} = await res.json();
      const claimId = randomUUID();
      const ctx = {signal:new AbortController().signal,runId:'local',toolCallId:'lookup',turn:1,operationId:'local'};
      const read = (fileId:string, scope=alice, claim=claimId) => makeChatDocumentTool({...scope,turnId,claimId:claim}).execute({fileId},ctx);
      await db.$executeRaw`UPDATE workbench_chat_turns SET claim_id=${claimId},status='running',available_at=now()+interval '120 seconds' WHERE id=${turnId}`;
      try {
        expect(await read(selected.id)).toMatchObject({ok:true,data:{hits:[{location:'第 1 行',text:'visible'}]}});
        for (const attempt of [() => read(unselected.id), () => read(foreign.id), () => read(selected.id,{...alice,actorId:'bob'}),
          () => read(selected.id,{...alice,workspaceId:'account:alice'}), () => read(selected.id,alice,randomUUID())])
          await expect(attempt()).rejects.toMatchObject({status:404});
        await db.authUser.update({where:{id:'alice'},data:{banned:true}});
        try { await expect(read(selected.id)).rejects.toMatchObject({status:403}); }
        finally { await db.authUser.update({where:{id:'alice'},data:{banned:false}}); }
      } finally {
        await db.$executeRaw`UPDATE workbench_chat_turns SET claim_id=NULL,status='completed',answer='核对完毕',finished_at=now() WHERE id=${turnId}`;
      }
      await expect(read(selected.id)).rejects.toMatchObject({status:404});
    });

    it('sends thumbnails only on an explicitly authorized native vision attempt and leaves replay data text-only', async () => {
      const model = 'openai-responses:fixture-vision';
      const prev = process.env.SHOPGATE_WORKBENCH_VISION_MODELS;
      vi.stubEnv('SHOPGATE_WORKBENCH_VISION_MODELS',model);
      try {
        const original = await sharp({create:{width:32,height:20,channels:3,background:'#f00'}}).png().toBuffer();
        const uploaded = await uploadReference(request('/api/workbench/images/references'+qs,'alice',{
          method:'POST',headers:{'content-type':'image/png'},body:new Uint8Array(original),
        }));
        expect(uploaded.status).toBe(201);
        const {id} = await uploaded.json();
        const agent = await createAgent(alice,{name:'看图',purpose:'读图',prompt:'描述图片',model,capabilities:[],maxTurns:1});
        await publishAgent(alice,agent.id,agent.revision);
        const wire:string[] = [];
        const tick = createChatTick(createAgentExecutor(() => new NativeTextProvider('openai-responses','fixture-vision','offline-fixture',async (_url,init) => {
          wire.push(String(init?.body));
          return Response.json({id:'r',model:'fixture-vision',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'完成'}]}],
            usage:{input_tokens:30,output_tokens:1,total_tokens:31}});
        })));
        for (const consent of [false,true]) {
          const start = {action:'start',agent_id:agent.id,version:1,question:'检查参考图',request_id:randomUUID(),
            attachments:[{id,kind:'reference',...(consent && {readPixels:true})}]};
          const res = await ask(post('alice',start));
          expect(res.status).toBe(200);
          const {chatId,turnId} = await res.json();
          await tick();
          expect((await getChat(alice,chatId)).turns[0].status).toBe('completed');
          const images = JSON.parse(wire.at(-1)!).input.flatMap((m:{content:unknown}) => Array.isArray(m.content) ? m.content.filter(block=>block.type==='input_image') : []);
          expect(images).toHaveLength(consent ? 1 : 0);
          if (consent) {
            expect(images[0].image_url).toMatch(/^data:image\/jpeg;base64,/);
            const pixels = Buffer.from(images[0].image_url.split(',')[1],'base64');
            expect((await sharp(pixels).metadata()).width).toBe(32);
            const [record] = await db.$queryRaw<{context:string;events:string}[]>`SELECT t.context,(SELECT jsonb_agg(e.payload)::text FROM workbench_chat_events e WHERE e.turn_id=t.id) AS events FROM workbench_chat_turns t WHERE id=${turnId}`;
            expect(record.events).toContain('thumbnails');
            expect(record.context + record.events).not.toContain(pixels.toString('base64'));
            const redo = await decideTurn({...alice,id:turnId,chatId},{action:'redo',reason:'再次检查',requestId:randomUUID()});
            await tick();
            expect((await getChat(alice,chatId)).turns.find(t=>t.id===redo.turnId)?.status).toBe('completed');
            expect(wire.at(-1)).not.toContain('input_image');
          }
        }
      } finally {
        if (prev === undefined) delete process.env.SHOPGATE_WORKBENCH_VISION_MODELS;
        else process.env.SHOPGATE_WORKBENCH_VISION_MODELS = prev;
      }
    });

    it('freezes ordered private document and reference selections on immediate and queued turns; protects files through reuse and sharing', async () => {
      const doc = await document('库存.csv', 'sku,库存\nA,7\nB,8\n' + 'C,9\n'.repeat(1000));
      const json = await document('摘要.json', '{"count":12}');
      const foreign = await document('他人文件.txt', 'other tenant material', 'bob');
      const pixels = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#517fa1' } })
        .png()
        .toBuffer();
      const uploaded = await uploadReference(
        request('/api/workbench/images/references' + qs, 'alice', {
          method: 'POST',
          headers: { 'content-type': 'image/png' },
          body: new Uint8Array(pixels),
        }),
      );
      expect(uploaded.status).toBe(201);
      const { id } = await uploaded.json();
      const catalog: ChatAttachment[] = (
        await (await choices(request('/api/workbench/chat/files' + qs, 'alice'))).json()
      ).files;
      const image = catalog.find((i) => i.id === id)!;
      expect(image).toMatchObject({ kind: 'reference', width: 3, height: 2 });
      const href = chatFileHref(workspace, image, true);
      expect((await readImage(request(href, 'bob'), params(id))).status).toBe(404);
      const thumbnail = await readImage(request(href, 'alice'), params(id));
      expect(thumbnail.headers.get('content-type')).toBe(image.mime);
      expect((await thumbnail.arrayBuffer()).byteLength).toBe(image.sizeBytes);

      const start = {
        action: 'start',
        agent_id: agentId,
        version: 1,
        question: '整理材料',
        request_id: randomUUID(),
        attachments: [toRef(doc), toRef(image)],
      };
      expect((await ask(post('alice', { ...start, attachments: [toRef(foreign)] }))).status).toBe(404);
      expect(
        (await ask(post('alice', { ...start, attachments: [{ ...toRef(doc), excerpt: '伪造内容' }] })))
          .status,
      ).toBe(422);
      const res = await ask(post('alice', start));
      expect(res.status).toBe(200);
      const { chatId, turnId } = await res.json();
      expect(await (await ask(post('alice', start))).json()).toEqual({ chatId, turnId });
      expect(
        (await ask(post('alice', { ...start, attachments: start.attachments.toReversed() }))).status,
      ).toBe(409);
      const [first] = await db.$queryRaw<
        { context: string }[]
      >`SELECT context FROM workbench_chat_turns WHERE id=${turnId}`;
      expect(first.context.length).toBeLessThanOrEqual(8000);
      const materials = JSON.parse(first.context).attachments;
      expect(materials[0].excerpt).toContain('sku,库存');
      expect(materials[0].truncated).toBe(true);
      expect(materials[1]).toMatchObject({ kind: 'reference', referenceId: id });
      expect(first.context).not.toContain('base64');
      const path = '&chat_id=' + chatId;
      const queue = {
        action: 'queue',
        requestId: randomUUID(),
        question: '再统计',
        attachments: [toRef(json), toRef(doc)],
      };
      const [q1, q2] = await Promise.all([
        change(post('alice', queue, path)),
        change(post('alice', queue, path)),
      ]);
      expect(q1.status).toBe(200);
      expect(await q1.json()).toEqual(await q2.json());
      expect((await change(post('alice', { ...queue, attachments: [] }, path))).status).toBe(409);
      expect(
        (
          await change(
            post('alice', { ...queue, requestId: randomUUID(), attachments: [toRef(foreign)] }, path),
          )
        ).status,
      ).toBe(404);
      expect(
        (await remove(request(chatFileHref(workspace, json), 'alice', { method: 'DELETE' }), params(json.id)))
          .status,
      ).toBe(409);
      const pending = await getChat(alice, chatId);
      expect(pending.continuations?.[0].attachments?.map(toRef)).toEqual(queue.attachments);
      expect(pending.turns[0].attachments?.map(toRef)).toEqual(start.attachments);
      expect(JSON.stringify(pending)).not.toContain('sku,库存');
      expect(await tickContinuations()).toBe(false);
      const tick = createChatTick(async () => ({ text: '已完成' }));
      await tick();
      expect(await tickContinuations()).toBe(true);
      expect(await tickContinuations()).toBe(false);
      const page = await getChat(alice, chatId);
      expect(page.turns[1].attachments?.map(toRef)).toEqual(queue.attachments);
      const [next] = await db.$queryRaw<
        { context: string }[]
      >`SELECT context FROM workbench_chat_turns WHERE id=${page.turns[1].id}`;
      expect(JSON.parse(next.context).attachments[0].excerpt).toBe('{"count":12}');
      await tick();
      const shared = await change(post('alice', { action: 'share', enable: true }, path));
      const link = (await shared.json()).sharedId;
      const published = await readShared({ actorId: 'bob', workspaceId: workspace }, link);
      expect(published.turns).toHaveLength(2);
      expect(JSON.stringify(published)).not.toMatch(/attachments|摘要\.json|库存\.csv|referenceId/);
      expect(
        (await remove(request(chatFileHref(workspace, doc), 'alice', { method: 'DELETE' }), params(doc.id)))
          .status,
      ).toBe(409);
    });
  },
);
