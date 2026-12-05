import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { bindConnection, setConnectionEnabled } from '@/lib/workbench/connections/store';
import { discoverConnection } from '@/lib/workbench/connections/runtime';
import { makeBoundReadTool } from '@/lib/workbench/connections/agent-tool';
import { businessDashboard } from '@/lib/workbench/connections/business-dashboard';
import { decideReview, saveRule } from '@/lib/workbench/connections/business-rules';

const fixture = vi.hoisted(() => ({}) as { db: PrismaClient });
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const value = Reflect.get(fixture.db, key);
        return typeof value === 'function' ? value.bind(fixture.db) : value;
      },
    },
  ),
}));
describe.runIf(process.env.SHOPGATE_CONNECTIONS_TEST_POSTGRES === '1')(
  'managed read rules with real grants, quota, HTTP adapter and receipts',
  () => {
    const s = { workspaceId: 'alpha', actorId: 'owner' },
      editor = { ...s, actorId: 'editor' },
      other = { workspaceId: 'beta', actorId: 'other' };
    const agent = 'operator',
      secret = 'isolated-fixture-token',
      label = 'warehouse-reader';
    const command = (id: string, input: string) => ({ action: 'read', id, input });
    const ctx = (operationId = randomUUID()) => ({
      runId: 'run',
      turn: 1,
      toolCallId: 'call',
      operationId,
      signal: AbortSignal.timeout(5000),
    });
    let db: PrismaClient, cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>, connection: string;
    const transport = vi.fn<typeof fetch>();
    const read = (input: string, c = ctx()) =>
      makeBoundReadTool(s.workspaceId, s.actorId, [connection], agent, 1).execute(
        command(connection, input),
        c,
      );
    const set = (before: 'allow' | 'review' | 'deny', after: 'data' | 'receipt', revision: number) =>
      saveRule(s, { agentId: agent, connectionId: connection, before, after, revision });
    const view = () => businessDashboard(s, agent);
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase(
        [
          '20261204010100_workbench_agents',
          '20261204010300_workbench_connections',
          '20261206014200_workbench_business_tool_rules',
        ],
        { legacy: true },
      );
      db = fixture.db = new PrismaClient({ datasourceUrl: cluster.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'business-fixture',
          name: '经营工具夹具',
          grants: {
            create: ['workbench.read', 'workbench.edit', 'project.read', 'project.update'].map(
              (permissionKey) => ({ permissionKey, effect: 'allow' }),
            ),
          },
        },
      });
      for (const [id, role] of [
        ['owner', 'admin'],
        ['other', 'admin'],
        ['editor', 'member'],
      ]) {
        await db.authUser.create({
          data: { id, name: id, role, permissionProfileId: profile.id, email: id + '@example.invalid' },
        });
      }
      for (const a of [s, other])
        await db.project.create({ data: { id: a.workspaceId, ownerId: a.actorId, name: a.workspaceId } });
      await db.projectMembership.create({
        data: { projectId: s.workspaceId, userId: 'editor', role: 'editor' },
      });
      vi.stubEnv('SHOPGATE_WORKBENCH_RUNNERS', '');
      vi.stubEnv(
        'SHOPGATE_WORKBENCH_CONNECTIONS',
        JSON.stringify([
          {
            id: 'stock',
            adapter: 'data',
            workspaceIds: ['alpha'],
            label: '库存指标',
            identityLabel: label,
            method: 'query_metric',
            endpointRef: 'SHOPGATE_WB_DEST_STOCK',
            credentialRef: 'SHOPGATE_WB_TOKEN_STOCK',
          },
        ]),
      );
      vi.stubEnv('SHOPGATE_WB_DEST_STOCK', 'https://metrics.example.invalid/inventory');
      vi.stubEnv('SHOPGATE_WB_TOKEN_STOCK', secret);
      connection = (await bindConnection(s.workspaceId, s.actorId, 'stock')).id;
      for (const a of [s, other]) {
        for (const name of [agent, 'unselected']) {
          await db.$executeRaw`INSERT INTO workbench_agents(workspace_id,id,created_by,draft) VALUES
          (${a.workspaceId},${name},${a.actorId},'{"name":"经营助手"}'::jsonb)`;
          const pins = a === s && name === agent ? [connection] : [];
          await db.$executeRaw`INSERT INTO workbench_agent_releases(workspace_id,agent_id,version,draft_revision,definition,published_by)
          VALUES (${a.workspaceId},${name},1,1,${JSON.stringify({ name: '经营助手', readConnections: pins })}::jsonb,${a.actorId})`;
        }
      }
      vi.stubGlobal('fetch', transport);
    }, 60_000);
    beforeEach(async () => {
      await db.$executeRaw`DELETE FROM workbench_business_tool_calls`;
      await db.$executeRaw`DELETE FROM workbench_business_tool_reviews`;
      await db.$executeRaw`DELETE FROM workbench_business_tool_rules`;
      await setConnectionEnabled(s.workspaceId, connection, true, s.actorId);
      transport.mockReset().mockImplementation(async (url, init) => {
        expect(new URL(String(url)).origin).toBe('https://metrics.example.invalid');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + secret);
        if (init?.method === 'HEAD') return new Response(null, { status: 200 });
        return Response.json({ text: '商品数 17 · ' + secret });
      });
    });
    afterAll(async () => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await db?.$disconnect();
      await cluster?.close();
    });

    it('intersects the immutable release with the live grant and keeps registration, revocation and identity in the current space', async () => {
      await expect(bindConnection(editor.workspaceId, editor.actorId, 'stock')).rejects.toMatchObject({
        status: 403,
      });
      await expect(setConnectionEnabled('alpha', connection, false, 'editor')).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        saveRule(other, {
          agentId: agent,
          connectionId: connection,
          before: 'allow',
          after: 'data',
          revision: 0,
        }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        saveRule(editor, {
          agentId: agent,
          connectionId: connection,
          before: 'allow',
          after: 'data',
          revision: 0,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(await read('库存')).toMatchObject({ ok: false, error: { code: 'BUSINESS_RULE_DENIED' } });
      expect(transport).not.toHaveBeenCalled();
      await set('allow', 'data', 0);
      await expect(
        discoverConnection({
          ...s,
          connectionId: connection,
          operationId: randomUUID(),
          signal: ctx().signal,
        }),
      ).resolves.toEqual({ method: 'query_metric' });
      const allowed = makeBoundReadTool('alpha', 'owner', [connection], agent, 1);
      expect(await allowed.execute({ action: 'list' }, ctx())).toMatchObject({
        ok: true,
        data: { sources: [{ identityLabel: label, method: 'query_metric' }] },
      });
      const unbound = makeBoundReadTool('alpha', 'owner', [connection], 'unselected', 1);
      expect(await unbound.execute({ action: 'list' }, ctx())).toEqual({ ok: true, data: { sources: [] } });
      expect(await unbound.execute(command(connection, '库存'), ctx())).toMatchObject({
        ok: false,
        error: { code: 'BUSINESS_RULE_DENIED' },
      });
      expect(
        await makeBoundReadTool('beta', 'other', [connection], agent, 1).execute(
          command(connection, '库存'),
          ctx(),
        ),
      ).toMatchObject({ ok: false });
      const op = ctx(),
        first = await read('库存', op);
      expect(first).toMatchObject({ ok: true, data: { text: '商品数 17 · ［已隐藏］' } });
      expect(await read('库存', op)).toEqual(first);
      expect(transport).toHaveBeenCalledTimes(2); // discovery and one read
      const dashboard = await view();
      expect(dashboard.history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 'succeeded',
            actor: 'owner',
            identity: label,
            method: 'query_metric',
          }),
        ]),
      );
      expect(JSON.stringify(dashboard)).not.toMatch(
        /isolated-fixture-token|SHOPGATE_WB_TOKEN|metrics\.example/,
      );
      await set('deny', 'data', 1);
      expect(await read('库存', op)).toMatchObject({ ok: false, error: { code: 'BUSINESS_RULE_DENIED' } });
      expect(transport).toHaveBeenCalledTimes(2);
    });

    it('consumes one verified review for one actor, version, operation and exact input; returns only the configured receipt', async () => {
      await set('review', 'receipt', 0);
      expect(await read('sku=AX')).toMatchObject({ ok: false, error: { code: 'BUSINESS_REVIEW_REQUIRED' } });
      const [ticket] = (await view()).reviews;
      await expect(decideReview(other, ticket.id, 'approve', 'sku=AX')).rejects.toMatchObject({
        status: 409,
      });
      await expect(decideReview(s, ticket.id, 'approve', 'sku=BX')).rejects.toMatchObject({ status: 409 });
      await decideReview(s, ticket.id, 'approve', 'sku=AX');
      const calls = await Promise.all([read('sku=AX'), read('sku=AX')]);
      expect(calls.filter((r) => r.ok)).toHaveLength(1);
      expect(JSON.stringify(calls)).not.toContain('商品数 17');
      expect(transport).toHaveBeenCalledTimes(1);
      const v = await view();
      expect(v.history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: 'receipt', reviewState: 'consumed', reviewer: 'owner' }),
        ]),
      );
      expect(v.reviews).toHaveLength(1);
      await decideReview(s, v.reviews[0].id, 'reject');
      await expect(decideReview(s, v.reviews[0].id, 'approve', 'sku=AX')).rejects.toMatchObject({
        status: 409,
      });
    });

    it('separates provider failure from policy rejection and withholds a live response after revocation', async () => {
      await set('allow', 'data', 0);
      transport.mockResolvedValueOnce(new Response(null, { status: 503 }));
      expect(await read('week')).toMatchObject({ ok: false, error: { code: 'BUSINESS_EXTERNAL_FAILED' } });
      let enter!: () => void, resume!: () => void;
      const started = new Promise<void>((r) => {
          enter = r;
        }),
        held = new Promise<void>((r) => {
          resume = r;
        });
      transport.mockImplementationOnce(async () => {
        enter();
        await held;
        return Response.json({ text: '受限结果' });
      });
      const inFlight = read('month');
      await started;
      try {
        await set('deny', 'data', 1);
      } finally {
        resume();
      }
      const result = await inFlight;
      expect(result).toMatchObject({ ok: false, error: { code: 'BUSINESS_RULE_REVOKED' } });
      expect(JSON.stringify(result)).not.toContain('受限结果');
      expect((await view()).history.map((r) => r.status)).toEqual(
        expect.arrayContaining(['withheld', 'external_failed']),
      );
    });
  },
);
