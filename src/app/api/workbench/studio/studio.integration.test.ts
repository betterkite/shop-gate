import { createHash, randomUUID } from 'node:crypto';
import { hashPiAgentProvenance } from '@/lib/services/pi-agent-provenance';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { fromTemplate } from '@/lib/workbench/studio/templates';
import type { Source } from '@/lib/workbench/studio/contracts';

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
    return session && { session, user: session.user };
  },
}));
const owner = 'studio-owner',
  editor = 'studio-editor',
  viewer = 'studio-viewer',
  outsider = 'studio-outsider';
const ws = 'studio-origin';
let api: typeof import('./route'), zip: typeof import('./download/route');
function req(actor: string, params: Record<string, string>, body?: unknown) {
  return new Request('http://localhost/api/workbench/studio?' + new URLSearchParams(params), {
    headers: { 'test-user': actor, 'Content-Type': 'application/json', 'x-shopgate-request': 'same-origin' },
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
  });
}
const post = (actor: string, body: unknown, workspace = ws) =>
  api.POST(req(actor, { workspace_id: workspace }, body));
const get = (actor: string, params: Record<string, string>, workspace = ws) =>
  api.GET(req(actor, { workspace_id: workspace, ...params }));
async function ok(res: Promise<Response>) {
  const response = await res,
    value = await response.json();
  expect(response.status, JSON.stringify(value)).toBe(200);
  return value;
}
async function create(source: Source = { kind: 'template', template: 'dashboard' }, workspace = ws) {
  const id = randomUUID();
  await ok(post(owner, { action: 'create', id, title: '周报', source }, workspace));
  return id;
}
describe.runIf(
  process.env.SHOPGATE_STUDIO_TEST_POSTGRES === '1' ||
    process.env.SHOPGATE_PROJECT_STUDIO_TEST_POSTGRES === '1',
)('application studio isolated PostgreSQL routes', () => {
  let fixture: Awaited<ReturnType<typeof openWorkbenchDatabase>>, root: string;
  beforeAll(async () => {
    fixture = await openWorkbenchDatabase(
      ['20261205131050_workbench_app_studio', '20261205131051_workbench_studio_version_sources'],
      { legacy: true },
    );
    db = new PrismaClient({ datasourceUrl: fixture.url });
    root = await mkdtemp(join(tmpdir(), 'shopgate-app-studio-'));
    vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
    vi.stubEnv('PROJECTS_DIR', root);
    [api, zip] = await Promise.all([import('./route'), import('./download/route')]);
    const profile = await db.permissionProfile.create({
      data: {
        key: 'studio-fixture',
        name: '工坊',
        grants: {
          create: [
            'workbench.read',
            'workbench.edit',
            'workbench.deliver',
            'project.read',
            'project.update',
            'project.source.read',
          ].map((permissionKey) => ({ permissionKey, effect: 'allow' })),
        },
      },
    });
    for (const id of [owner, editor, viewer, outsider]) {
      await db.authUser.create({
        data: {
          id,
          email: id + '@example.invalid',
          name: id,
          role: 'member',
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
        id: ws,
        name: '工坊来源',
        ownerId: owner,
        memberships: {
          create: [
            { userId: editor, role: 'editor' },
            { userId: viewer, role: 'viewer' },
          ],
        },
      },
    });
    await db.project.create({ data: { id: 'studio-other', name: '另一个工作空间', ownerId: outsider } });
  }, 120000);
  afterAll(async () => {
    await db?.$disconnect();
    await fixture?.close();
    if (root) await rm(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });
  it('keeps drafts creator-only, publishes one immutable version, restores forward, and revokes ZIP access', async () => {
    const id = await create(),
      v1 = (await ok(get(owner, { id }))).selected;
    expect((await get(editor, { id })).status).toBe(404);
    expect((await get(outsider, {})).status).toBe(404);
    expect((await post(editor, { action: 'publish', id, version: 1, previous: null })).status).toBe(404);
    const { share } = await ok(post(owner, { action: 'publish', id, version: 1, previous: null }));
    const newer = fromTemplate('landing');
    await ok(post(owner, { action: 'save', id, base: 1, title: '新版发布前', bundle: newer }));
    const shared = await ok(get(viewer, { share }));
    expect(shared).toEqual({ title: v1.title, bundle: v1.bundle, version: 1 });
    const listed = await ok(get(viewer, {}));
    expect(listed.rows.find((r: { id: string }) => r.id === id)).toMatchObject({
      title: v1.title,
      version: 1,
      share,
      mine: false,
    });
    expect((await zip.GET(req(viewer, { workspace_id: ws, share }))).headers.get('content-type')).toBe(
      'application/zip',
    );
    expect((await zip.GET(req(viewer, { workspace_id: ws, id, version: '2' }))).status).toBe(404);
    expect((await get(outsider, { share }, 'studio-other')).status).toBe(404);
    expect((await post(owner, { action: 'restore', id, base: 1, version: 1 })).status).toBe(409);
    await ok(post(owner, { action: 'restore', id, base: 2, version: 1 }));
    expect((await ok(get(owner, { id }))).selected).toMatchObject({
      version: 3,
      restoredFrom: 1,
      bundle: v1.bundle,
    });
    expect((await ok(get(owner, { id, version: '2' }))).selected.bundle).toEqual(newer);
    const replacement = await ok(post(owner, { action: 'publish', id, version: 2, previous: share }));
    expect((await get(viewer, { share })).status).toBe(404);
    expect((await post(owner, { action: 'revoke', id, share })).status).toBe(409);
    await ok(post(owner, { action: 'revoke', id, share: replacement.share }));
    expect((await zip.GET(req(viewer, { workspace_id: ws, share: replacement.share }))).status).toBe(404);
  });
  it('serializes simultaneous saves from the same base version', async () => {
    const id = await create();
    const cmd = { action: 'save', id, base: 1, title: '两个标签页', bundle: fromTemplate('blank') };
    const responses = await Promise.all([post(owner, cmd), post(owner, cmd)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const result = await ok(get(owner, { id }));
    expect(result.history).toHaveLength(2);
    expect(result.app.head).toBe(2);
  });
  it('imports the managed project file, rejects symlink aliases and cross-project identifiers', async () => {
    const path = 'data_file/final/weekly.csv',
      content = '日期,订单\n周一,7';
    await mkdir(join(root, ws, 'data_file/final'), { recursive: true });
    await writeFile(join(root, ws, path), content);
    await symlink(join(root, ws, path), join(root, ws, 'data_file/final/alias.csv'));
    const browser = await import('./files/route');
    const listing = await ok(
      browser.GET(req(owner, { workspace_id: ws, project_id: ws, path: 'data_file/final' })),
    );
    expect(listing.rows.map((f: { path: string }) => f.path)).toContain(path);
    expect(listing.rows.map((f: { path: string }) => f.path)).not.toContain('data_file/final/alias.csv');
    expect((await browser.GET(req(outsider, { workspace_id: ws, project_id: ws }))).status).toBe(404);
    const id = await create({ kind: 'project', project_id: ws, paths: [path] });
    const view = await ok(get(owner, { id }));
    expect(view.selected.bundle.files).toContainEqual({ path, content });
    expect(view.app).toMatchObject({ projectId: ws, source: { kind: 'project', paths: [path] } });
    for (const source of [
      { kind: 'project', project_id: ws, paths: ['data_file/final/alias.csv'] },
      { kind: 'template', project_id: 'studio-other', template: 'blank' },
    ])
      expect((await post(owner, { action: 'create', id: randomUUID(), title: '导入', source })).status).toBe(
        404,
      );
  });

  it('creates an owned execution project through the ordinary project API and recovers the same link on retry', async () => {
    const actor = 'studio-provisioner',
      personal = 'account:' + actor;
    const profile = await db.permissionProfile.create({
      data: {
        key: actor,
        name: actor,
        grants: {
          create: ['workbench.read', 'workbench.edit', 'workbench.run', 'project.read', 'project.create'].map(
            (permissionKey) => ({ permissionKey, effect: 'allow' }),
          ),
        },
      },
    });
    await db.authUser.create({
      data: { id: actor, name: actor, email: actor + '@example.invalid', permissionProfileId: profile.id },
    });
    await db.authSession.create({
      data: {
        id: 'session-' + actor,
        userId: actor,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 3600000),
      },
    });
    const id = randomUUID(),
      source: Source = { kind: 'template', template: 'blank' };
    await ok(post(actor, { action: 'create', id, title: '首次构建', source }, personal));
    const command = { action: 'create-project', id, requestId: randomUUID() };
    const other = await post(outsider, command, personal);
    expect(other.ok).toBe(false);
    const simultaneous = await Promise.all([post(actor, command, personal), post(actor, command, personal)]);
    expect(simultaneous.every((response) => [200, 409].includes(response.status))).toBe(true);
    expect(simultaneous.some((response) => response.status === 200)).toBe(true);
    const created = await ok(post(actor, command, personal));
    // Reproduce the durable state after provisioning succeeds but the link write is interrupted.
    await db.$executeRaw`UPDATE workbench_studio_apps SET project_id=NULL WHERE workspace_id=${personal} AND owner_id=${actor} AND id=${id}`;
    expect((await ok(post(actor, command, personal))).projectId).toBe(created.projectId);
    expect((await ok(get(actor, { id }, personal))).app.projectId).toBe(created.projectId);
    expect(await db.project.count({ where: { ownerId: actor } })).toBe(1);
    expect(
      await db.projectMembership.findFirst({ where: { projectId: created.projectId, userId: actor } }),
    ).toMatchObject({ role: 'owner' });
    const { allowed } = await import('@/lib/workbench/projects/access');
    expect(await allowed(req(actor, {}).headers, 'agent.run', created.projectId)).toBe(false);

    await db.permissionProfile.update({
      where: { id: profile.id },
      data: { grants: { create: { permissionKey: 'agent.run', effect: 'allow' } } },
    });
    expect(await allowed(req(actor, {}).headers, 'agent.run', created.projectId)).toBe(true);
    const { recheckWorkbenchActor } = await import('@/lib/workbench/access');
    await expect(recheckWorkbenchActor(created.projectId, actor, 'run')).resolves.toBeUndefined();

    const ownDraft = await create(source, 'account:' + owner);
    expect((await post(owner, { ...command, id: ownDraft }, 'account:' + owner)).status).toBe(403);
    expect((await post(owner, { ...command, id: await create() }, ws)).status).toBe(403);
  }, 60_000);

  it('brings a verified generation back into a linked draft, retaining the previous snapshot and receipt', async () => {
    const personal = 'account:' + owner;
    const id = await create({ kind: 'template', template: 'blank' }, personal);
    await ok(post(owner, { action: 'link', id, project_id: ws }, personal));
    const requestId = randomUUID(),
      generation = randomUUID(),
      mission = randomUUID(),
      receipt = 'receipt_' + randomUUID();
    const path = 'data_file/final/accepted.csv',
      content = '门店,笔数\n北区,12';
    await mkdir(join(root, ws, 'data_file/final'), { recursive: true });
    await writeFile(join(root, ws, path), content);
    const hash = (input: unknown) => 'sha256:' + hashPiAgentProvenance(input);
    const sha = 'sha256:' + createHash('sha256').update(content).digest('hex');
    const items = [{ path, role: 'subject', bytes: Buffer.byteLength(content), sha256: sha }];
    await db.userRequest.create({
      data: { id: requestId, projectId: ws, instruction: '生成门店汇总', status: 'completed' },
    });
    await db.agentMission.create({
      data: {
        id: mission,
        generationId: generation,
        projectId: ws,
        requestId,
        status: 'completed',
        candidateVersion: 1,
        spec: {},
        specHash: hash({}),
        activeSlot: null,
        completedAt: new Date(),
      },
    });
    const payload = {
      schemaVersion: 1,
      missionId: mission,
      generationId: generation,
      projectId: ws,
      requestId,
      candidateVersion: 1,
      missionSpecSha256: hash({}),
      artifacts: { items, subjectManifestSha256: hash(items), issues: [] },
      decision: { verdict: 'accepted' },
      validation: { runId: requestId },
      preview: { url: 'http://localhost:4311', port: 4311, httpStatus: 200, responseSha256: sha },
    };
    await db.agentEvidenceReceipt.create({
      data: {
        id: receipt,
        missionId: mission,
        candidateVersion: 1,
        receiptType: 'acceptance',
        verdict: 'accepted',
        subjectHash: hash(items),
        receiptHash: hash(payload),
        payload,
      },
    });
    await db.agentMission.update({ where: { id: mission }, data: { acceptedReceiptId: receipt } });
    const source = { kind: 'result', project_id: ws, revision: receipt, indices: [0] };
    await ok(post(owner, { action: 'import', id, base: 1, source }, personal));
    const imported = await ok(get(owner, { id }, personal));
    expect(imported.selected).toMatchObject({ version: 2, source });
    expect(imported.selected.bundle.files).toContainEqual({ path, content });
    expect((await ok(get(owner, { id, version: '1' }, personal))).selected.source.kind).toBe('template');
    await writeFile(join(root, ws, path), 'file has changed');
    expect((await post(owner, { action: 'import', id, base: 2, source }, personal)).status).toBe(409);
    expect((await ok(get(owner, { id }, personal))).app.head).toBe(2);
  });
  it('requires membership on every shared read and rejects sharing from a personal workspace', async () => {
    const id = await create(),
      { share } = await ok(post(owner, { action: 'publish', id, version: 1, previous: null }));
    await db.projectMembership.deleteMany({ where: { projectId: ws, userId: viewer } });
    try {
      expect((await get(viewer, { share })).status).toBe(404);
    } finally {
      await db.projectMembership.create({ data: { projectId: ws, userId: viewer, role: 'viewer' } });
    }
    const solo = 'account:' + owner;
    const personal = await create({ kind: 'template', template: 'blank' }, solo);
    expect(
      (await post(owner, { action: 'publish', id: personal, version: 1, previous: null }, solo)).status,
    ).toBe(422);
    expect((await get(editor, { id: personal }, solo)).status).toBe(404);
  });
  it('rejects duplicate scopes, cross-site mutation, excessive body length and anonymous reads', async () => {
    expect(
      (await api.GET(new Request('http://localhost/api/workbench/studio?workspace_id=a&workspace_id=b')))
        .status,
    ).toBe(422);
    const foreign = req(owner, { workspace_id: ws }, {});
    foreign.headers.set('origin', 'https://foreign.invalid');
    expect((await api.POST(foreign)).status).toBe(403);
    const large = req(owner, { workspace_id: ws }, {});
    large.headers.set('content-length', String(4 * 1024 * 1024));
    expect((await api.POST(large)).status).toBe(413);
    expect((await get('missing-user', {})).status).toBe(401);
  });
});
