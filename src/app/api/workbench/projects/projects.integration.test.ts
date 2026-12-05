import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { PrismaClient } from '@prisma/client';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';

let db: PrismaClient;
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return db;
  },
}));
vi.mock('@/lib/auth/access', () => ({
  getAuthSession: async (h: Headers) => {
    const session = await db.authSession.findUnique({
      where: { id: 'session-' + h.get('test-user') },
      include: { user: true },
    });
    return session && { user: session.user, session };
  },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'test-user': 'author' }) }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
const runtime = vi.hoisted(() => ({ getReconciledStatus: vi.fn(), start: vi.fn() }));
vi.mock('@/lib/services/preview', () => ({ previewManager: runtime }));
const project = 'studio-project',
  owner = 'author',
  member = 'recipient',
  other = 'third',
  admin = 'outsider-admin';
const item = randomUUID(),
  draft = randomUUID(),
  receipt = 'receipt_' + randomUUID(),
  mission = randomUUID(),
  generation = randomUUID();
const html = '<html><body><h1>门店周报</h1><p>本周 18 笔</p></body></html>',
  sourceText = '{"orders":18}';
const url = 'http://localhost:4311';
let list: typeof import('@/app/api/workbench/projects/route');
let handoffs: typeof import('@/app/api/workbench/projects/handoffs/route');
let artifact: typeof import('@/app/api/workbench/projects/artifact/route');
let preview: typeof import('@/app/api/workbench/projects/preview/route');
function req(actor: string, params: Record<string, string>, body?: object) {
  return new NextRequest('http://localhost/api/workbench/projects?' + new URLSearchParams(params), {
    headers: { 'test-user': actor, 'content-type': 'application/json', 'x-shopgate-request': 'same-origin' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  });
}
const area = { workspace_id: project, project_id: project };
const open = (actor: string, id: string) => handoffs.GET(req(actor, { ...area, id }));
const send = (actor: string, command: object) => handoffs.POST(req(actor, area, command));
async function ok(res: Promise<Response>) {
  const response = await res,
    value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(200);
  return value;
}
describe.runIf(process.env.SHOPGATE_PROJECT_STUDIO_TEST_POSTGRES === '1')(
  'project studio on isolated PostgreSQL',
  () => {
    let fixtureDb: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    let dir: string, file: string;
    beforeAll(async () => {
      await mkdir('tmp', { recursive: true });
      dir = await mkdtemp(join(process.cwd(), 'tmp/studio-test-'));
      fixtureDb = await openWorkbenchDatabase([
        '20261204010600_workbench_library',
        '20261204010900_workbench_project_snapshots',
      ], { legacy: true });
      db = new PrismaClient({ datasourceUrl: fixtureDb.url });
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      vi.stubEnv('PROJECTS_DIR', join(dir, 'workspaces'));
      [list, handoffs, artifact, preview] = await Promise.all([
        import('@/app/api/workbench/projects/route'),
        import('@/app/api/workbench/projects/handoffs/route'),
        import('@/app/api/workbench/projects/artifact/route'),
        import('@/app/api/workbench/projects/preview/route'),
      ]);
      const { digest } = await import('@/lib/workbench/projects/results');
      const profile = await db.permissionProfile.create({
        data: {
          key: 'studio-fixture',
          name: '工作室测试',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.deliver',
              'project.read',
              'project.update',
              'project.source.read',
              'project.create',
            ].map((permissionKey) => ({ permissionKey, effect: 'allow' })),
          },
        },
      });
      for (const id of [owner, member, other, admin]) {
        await db.authUser.create({
          data: {
            id,
            name: id,
            email: id + '@example.invalid',
            role: id === admin ? 'admin' : 'member',
            permissionProfileId: profile.id,
          },
        });
        await db.authSession.create({
          data: {
            id: 'session-' + id,
            userId: id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000),
          },
        });
      }
      await db.project.create({
        data: {
          id: project,
          name: '门店周报',
          ownerId: owner,
          previewPort: 4311,
          previewUrl: url,
          memberships: {
            create: [
              { userId: member, role: 'viewer' },
              { userId: other, role: 'editor' },
            ],
          },
        },
      });
      await db.project.create({ data: { id: 'second-project', name: '另一项目', ownerId: other } });
      await db.userRequest.create({
        data: { id: 'request', projectId: project, instruction: '经营周报', status: 'completed' },
      });
      const hash = (o: unknown) => 'sha256:' + hashPiAgentProvenance(o);
      const f = {
        path: 'data_file/final/report.json',
        role: 'subject',
        bytes: Buffer.byteLength(sourceText),
        sha256: digest(sourceText),
      };
      file = join(dir, 'workspaces', project, f.path);
      await mkdir(join(dir, 'workspaces', project, 'data_file/final'), { recursive: true });
      await writeFile(file, sourceText);
      const files = [f, { ...f, path: '.data-agent/profile.json' }],
        specHash = hash({});
      await db.agentMission.create({
        data: {
          id: mission,
          generationId: generation,
          projectId: project,
          requestId: 'request',
          status: 'completed',
          candidateVersion: 2,
          spec: {},
          specHash,
          activeSlot: null,
          completedAt: new Date(),
        },
      });
      const payload = {
        schemaVersion: 1,
        missionId: mission,
        generationId: generation,
        projectId: project,
        requestId: 'request',
        candidateVersion: 2,
        missionSpecSha256: specHash,
        artifacts: { subjectManifestSha256: hash(files), items: files, issues: [] },
        decision: { verdict: 'accepted' },
        validation: { runId: 'request' },
        preview: { url, port: 4311, httpStatus: 200, responseSha256: digest(html) },
      };
      await db.agentEvidenceReceipt.create({
        data: {
          id: receipt,
          missionId: mission,
          candidateVersion: 2,
          receiptType: 'acceptance',
          verdict: 'accepted',
          subjectHash: hash(files),
          receiptHash: hash(payload),
          payload,
        },
      });
      await db.agentMission.update({ where: { id: mission }, data: { acceptedReceiptId: receipt } });
      for (const id of [item, draft]) {
        await db.$executeRaw`INSERT INTO workbench_library_items (workspace_id,id,kind,filename,latest_version,published_version)
        VALUES (${project},${id},'document','report.txt',2,${id === item ? 1 : null}::int)`;
        for (const v of [1, 2])
          await db.$executeRaw`INSERT INTO workbench_library_versions (workspace_id,item_id,version,title,body,author)
        VALUES (${project},${id},${v},'交付文档',${'内容-' + v},${owner})`;
      }
      for (const action of ['review', 'publish'])
        await db.$executeRaw`INSERT INTO workbench_library_decisions
      (workspace_id,item_id,version,action,actor) VALUES (${project},${item},1,${action},${owner})`;
    }, 60000);
    afterAll(async () => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await db?.$disconnect();
      await fixtureDb?.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it('lists owned projects or the selected membership only, including for a platform administrator', async () => {
      expect(
        (await ok(list.GET(req(owner, { workspace_id: 'account:' + owner })))).rows.map(
          (p: { id: string }) => p.id,
        ),
      ).toEqual([project]);
      expect((await ok(list.GET(req(member, { workspace_id: project })))).rows).toHaveLength(1);
      expect((await list.GET(req(member, { ...area, project_id: 'second-project' }))).status).toBe(404);
      expect((await list.GET(req(admin, area))).status).toBe(404);
      expect((await list.GET(req(member, { ...area, workspace_id: 'account:' + member }))).status).toBe(404);
      expect((await list.GET(req(owner, {}))).status).toBe(422);
    });
    it('opens only receipt-bound bytes and refuses a changed workspace file', async () => {
      const view = await ok(list.GET(req(member, area)));
      expect(view.result).toMatchObject({
        receiptId: receipt,
        generation,
        requestId: 'request',
        version: 2,
        previewAvailable: true,
      });
      expect(view.result.files.map((f: { path: string }) => f.path)).toEqual(['data_file/final/report.json']);
      const request = () => artifact.GET(req(member, { ...area, revision: receipt, index: '0' }));
      expect((await ok(request())).content).toBe(sourceText);
      await writeFile(file, '{"orders":25}');
      try {
        expect((await request()).status).toBe(409);
      } finally {
        await writeFile(file, sourceText);
      }
      expect((await artifact.GET(req(member, { ...area, revision: receipt, index: '1' }))).status).toBe(404);
    });
    it('requires a current receipt, process, membership and exact HTTP digest for inert preview', async () => {
      runtime.getReconciledStatus.mockResolvedValue({ status: 'running', url, port: 4311 });
      const get = vi.fn(async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
      vi.stubGlobal('fetch', get);
      const params = { ...area, revision: receipt };
      try {
        expect((await preview.GET(req(admin, params))).status).toBe(404);
        expect(get).not.toHaveBeenCalled();
        const res = await preview.GET(req(member, params));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-security-policy')).toContain('sandbox;');
        expect(await res.text()).toContain('本周 18 笔');
        get.mockResolvedValue(new Response('changed', { headers: { 'content-type': 'text/html' } }));
        expect((await preview.GET(req(member, params))).status).toBe(409);
        runtime.getReconciledStatus.mockResolvedValue({ status: 'stopped', url: null, port: null });
        expect((await preview.GET(req(member, params))).status).toBe(409);
        expect(runtime.start).not.toHaveBeenCalled();
        const newer = await db.userRequest.create({
          data: { projectId: project, instruction: '新版本', status: 'pending' },
        });
        try {
          runtime.getReconciledStatus.mockClear();
          expect((await preview.GET(req(member, params))).status).toBe(409);
          expect(runtime.getReconciledStatus).not.toHaveBeenCalled();
        } finally {
          await db.userRequest.delete({ where: { id: newer.id } });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it('renders the scoped studio and legacy archive entrypoints without contacting a preview or submitting a generation', async () => {
      const Studio = (await import('@/app/workbench/projects/page')).default;
      const network = vi.fn(() => {
        throw Error('Unexpected outbound request');
      });
      vi.stubGlobal('fetch', network);
      try {
        const page = async (opts: Record<string, string>) =>
          renderToStaticMarkup(await Studio({ searchParams: Promise.resolve(opts) }));
        const main = await page(area);
        expect(main).toContain('已验收成果');
        expect(main).toContain('data_file/final/report.json');
        expect(main).toContain('/' + project + '/chat?workspace_id=' + project);
        expect(main).toContain('/history?workspace_id=' + project + '&amp;project=' + project + '&amp;tab=files');
        const editor = await page({ ...area, tab: 'editor' });
        expect(editor).toContain('项目对话');
        expect(network).not.toHaveBeenCalled();
        expect(runtime.start).not.toHaveBeenCalled();
        expect(await db.userRequest.count({ where: { projectId: project } })).toBe(1);
        const sharing = await page({ ...area, tab: 'handoffs' });
        expect(sharing).toContain('已发布项目文档');
        expect(sharing).toContain('交付文档');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('pins only published documents, rechecks recipients and expiry, and revokes without transferring a file', async () => {
      const cmd = { action: 'create', id: randomUUID(), item_id: item, version: 1, recipient: member, days: 7 };
      for (const bad of [{ item_id: draft }, { version: 2 }, { recipient: admin }])
        expect((await send(owner, { ...cmd, ...bad })).status).toBe(404);
      expect((await send(member, { ...cmd, recipient: owner })).status).toBe(403);
      await ok(send(owner, cmd));
      await ok(send(owner, cmd));
      const pinned = await ok(open(member, cmd.id));
      expect(pinned.version).toBe(1);
      expect(pinned.href).toContain('version=1');
      expect(pinned).not.toHaveProperty('body');
      expect((await open(other, cmd.id)).status).toBe(404);
      const key = { projectId_userId: { projectId: project, userId: member } };
      await db.projectMembership.delete({ where: key });
      try {
        expect((await open(member, cmd.id)).status).toBe(404);
      } finally {
        await db.projectMembership.create({ data: { projectId: project, userId: member, role: 'viewer' } });
      }
      expect((await send(other, { action: 'revoke', id: cmd.id })).status).toBe(404);
      await ok(send(owner, { action: 'revoke', id: cmd.id }));
      expect((await open(member, cmd.id)).status).toBe(404);
      const expiring = { ...cmd, id: randomUUID() };
      await ok(send(owner, expiring));
      await db.$executeRaw`UPDATE workbench_project_snapshots SET created_at=CURRENT_TIMESTAMP-interval '2 days',
      expires_at=CURRENT_TIMESTAMP-interval '1 day' WHERE project_id=${project} AND id=${expiring.id}`;
      expect((await open(member, expiring.id)).status).toBe(404);
    });
  },
);
