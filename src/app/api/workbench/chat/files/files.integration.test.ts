import { randomUUID } from 'node:crypto';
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
