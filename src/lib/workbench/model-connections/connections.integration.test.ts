import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../scripts/checks/isolated-postgres.mjs';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { changeConnection, modelConnections, setting } from './store';
import { makeBoundProvider, validateModelPins } from './runtime';
import type { ModelPin } from './contracts';

let db: PrismaClient;
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, property) {
        const value = Reflect.get(db, property);
        return typeof value === 'function' ? value.bind(db) : value;
      },
    },
  ),
}));
vi.mock('@/lib/auth/authorization', async (original) => ({
  ...(await original<typeof import('@/lib/auth/authorization')>()),
  projectRoleForUser: async (id: string, ws: string) =>
    ws === 'team' && id === 'owner' ? 'owner' : ws === 'team' && id === 'editor' ? 'editor' : null,
}));
vi.mock('@/lib/workbench/access', async (original) => ({
  ...(await original<typeof import('@/lib/workbench/access')>()),
  // Model bindings enforce membership even for a caller whose general workbench grant would allow access.
  recheckWorkbenchActor: async () => {},
}));
const model = 'openai-responses:fixture-model' as const;
const neverFetch: typeof fetch = async () => {
  throw new Error('Unexpected transport');
};
const mockValue = 'fixture-only-value';
async function drain(provider: ReturnType<typeof makeBoundProvider>) {
  const result = [];
  for await (const event of provider.complete({
    model,
    maxTokens: 32,
    messages: [{ role: 'user', content: 'fixture' }],
  }))
    result.push(event);
  return result;
}

describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'workspace model connections on disposable PostgreSQL and in-memory transport',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    const actorId = randomUUID(),
      scope = { workspaceId: 'account:' + actorId, actorId };
    beforeAll(async () => {
      vi.stubEnv('ENCRYPTION_KEY', '31'.repeat(32));
      vi.stubEnv('SHOPGATE_WORKBENCH_OPENAI_RESPONSES_MODELS', 'fixture-model');
      vi.stubEnv('SHOPGATE_LLM_AGENT_ENABLED', 'true');
      cluster = await openWorkbenchDatabase(
        [
          '20261204010100_workbench_agents',
          '20261205213104_workbench_skill_trials_and_model_connections',
          '20261206013104_workbench_model_connection_tests',
        ],
        { legacy: true },
      );
      db = new PrismaClient({ datasourceUrl: cluster.url });
      await db.authUser.create({
        data: { id: actorId, name: 'fixture owner', email: actorId + '@example.invalid' },
      });
    }, 60_000);
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
      vi.unstubAllEnvs();
    });

    it('requires owner confirmation and rejects unapproved services or arbitrary endpoints', async () => {
      const proposal = {
        action: 'save' as const,
        model,
        revision: 0,
        key: mockValue,
        confirmed: true as const,
      };
      expect(setting.safeParse({ ...proposal, confirmed: false }).success).toBe(false);
      expect(setting.safeParse({ ...proposal, baseUrl: 'https://fixture.invalid' }).success).toBe(false);
      expect(setting.safeParse({ ...proposal, model: 'arbitrary' }).success).toBe(false);
      await expect(
        changeConnection({ workspaceId: 'team', actorId: 'editor' }, proposal, neverFetch),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        changeConnection({ workspaceId: 'other', actorId: 'owner' }, proposal, neverFetch),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        changeConnection(scope, { ...proposal, model: 'openai-responses:disabled' }, neverFetch),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('encrypts and scopes the credential, requires the exact catalog model, records a metered protocol test once and invalidates stale pins', async () => {
      const proposal = {
        action: 'save' as const,
        model,
        revision: 0,
        key: mockValue,
        confirmed: true as const,
      };
      await changeConnection(scope, proposal, neverFetch);
      const [saved] = await modelConnections(scope.workspaceId, false);
      expect(JSON.stringify(saved)).not.toContain(mockValue);
      expect(saved).not.toHaveProperty('sealed_key');
      const pin: ModelPin = { id: saved.id, revision: saved.revision, model };
      const [row] = await db.$queryRaw<
        { sealed_key: string }[]
      >`SELECT sealed_key FROM workbench_model_connections WHERE id=${pin.id}`;
      expect(row.sealed_key).toMatch(/^v2:/);
      expect(row.sealed_key).not.toContain(mockValue);
      expect(await modelConnections(scope.workspaceId, true)).toEqual([]);
      await expect(validateModelPins(scope.workspaceId, [pin])).rejects.toMatchObject({ status: 409 });
      const verify = { action: 'verify' as const, id: pin.id, revision: pin.revision };
      await expect(
        changeConnection(scope, verify, async () => Response.json({ id: 'unrelated' })),
      ).rejects.toMatchObject({ status: 422 });
      const catalog: typeof fetch = async (url, init) => {
        expect(String(url)).toBe('https://api.openai.com/v1/models/fixture-model');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + mockValue);
        expect(init?.redirect).toBe('error');
        return Response.json({ id: 'fixture-model' });
      };
      expect(await changeConnection(scope, verify, catalog)).toMatchObject({
        state: 'verified',
        protocol: 'openai-responses',
        wireModel: 'fixture-model',
      });
      await expect(validateModelPins('unrelated', [pin])).rejects.toMatchObject({ status: 409 });
      await expect(
        drain(
          makeBoundProvider({ workspaceId: scope.workspaceId, actorId: 'stranger' }, model, pin, neverFetch),
        ),
      ).rejects.toMatchObject({ status: 404 });
      const agent = await createAgent(scope, {
        name: 'probe fixture',
        purpose: 'connectivity test',
        prompt: 'release-prompt-must-not-be-sent',
        model,
        modelConnections: [pin],
        capabilities: [],
        maxTurns: 1,
      });
      await publishAgent(scope, agent.id, 1);
      expect((await modelConnections(scope.workspaceId, false))[0].testRelease).toMatchObject({
        agentId: agent.id,
        version: 1,
      });
      let sends = 0;
      const inference: typeof fetch = async (url, init) => {
        sends++;
        expect(String(url)).toBe('https://api.openai.com/v1/responses');
        const body = JSON.parse(String(init?.body));
        expect(body).toMatchObject({ model: 'fixture-model', max_output_tokens: 32, store: false });
        expect(JSON.stringify(body)).not.toContain('release-prompt');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + mockValue);
        return Response.json({
          id: 'resp-fixture',
          status: 'completed',
          model: 'fixture-model-revision',
          usage: { input_tokens: 9, output_tokens: 2, total_tokens: 11 },
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
        });
      };
      const test = {
        action: 'test' as const,
        id: pin.id,
        revision: pin.revision,
        agentId: agent.id,
        version: 1,
        requestId: randomUUID(),
      };
      const result = await changeConnection(scope, test, inference);
      expect(result).toMatchObject({
        state: 'tested',
        wireModel: 'fixture-model',
        reportedModel: 'fixture-model-revision',
        protocol: 'openai-responses',
        tokens: 11,
      });
      expect(await changeConnection(scope, test, inference)).toEqual(result);
      expect(sends).toBe(1);
      expect((await modelConnections(scope.workspaceId, false))[0].lastTest).toMatchObject({
        protocol: 'openai-responses',
        wireModel: 'fixture-model',
        reportedModel: 'fixture-model-revision',
        tokens: 11,
      });
      const [{ count }] = await db.$queryRaw<
        { count: number }[]
      >`SELECT count(*)::int AS count FROM workbench_model_connection_tests WHERE connection_id=${pin.id}`;
      expect(count).toBe(1);
      await expect(
        db.$executeRaw`UPDATE workbench_model_connection_tests SET reported_model='changed' WHERE connection_id=${pin.id}`,
      ).rejects.toThrow(/immutable/);
      const [usage] = await db.$queryRaw<
        { metadata: unknown }[]
      >`SELECT e.metadata FROM usage_events e JOIN workbench_agent_operations o ON o.id=e.source_id
      WHERE o.workspace_id=${scope.workspaceId} AND e.metric='agent.requests.daily'`;
      expect(usage.metadata).toMatchObject({
        calls: [
          {
            publicSnapshot: {
              connectionId: pin.id,
              revision: 1,
              protocol: 'openai-responses',
              wireModel: 'fixture-model',
            },
            reportedModel: 'fixture-model-revision',
          },
        ],
      });
      expect(JSON.stringify(usage)).not.toContain(mockValue);
      const bound = makeBoundProvider(scope, model, pin, neverFetch);
      await changeConnection(scope, { ...proposal, revision: 1, key: 'rotated-fixture-value' }, neverFetch);
      await expect(drain(bound)).rejects.toMatchObject({ status: 409 });
      await expect(changeConnection(scope, verify, catalog)).rejects.toMatchObject({ status: 409 });
      await changeConnection(scope, { action: 'disable', id: pin.id, revision: 2 }, neverFetch);
      const [disabled] = await db.$queryRaw<
        { sealed_key: string | null }[]
      >`SELECT sealed_key FROM workbench_model_connections WHERE id=${pin.id}`;
      expect(disabled.sealed_key).toBeNull();
    });

    it('fences an older successful catalog response after a newer denial on the same revision', async () => {
      const race = { workspaceId: 'account:race-owner', actorId: 'race-owner' };
      await changeConnection(
        race,
        { action: 'save', model, revision: 0, key: mockValue, confirmed: true },
        neverFetch,
      );
      const [row] = await modelConnections(race.workspaceId, false);
      const verify = { action: 'verify' as const, id: row.id, revision: row.revision };
      const started = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const older = changeConnection(race, verify, async () => {
        started.resolve();
        await release.promise;
        return Response.json({ id: 'fixture-model' });
      });
      try {
        await Promise.race([started.promise, older]);
        await expect(
          changeConnection(race, verify, async () => new Response(null, { status: 403 })),
        ).rejects.toMatchObject({ status: 422 });
      } finally {
        release.resolve();
      }
      await expect(older).rejects.toMatchObject({ status: 409 });
      expect(await modelConnections(race.workspaceId, true)).toEqual([]);
    });

    it('refuses ciphertext copied from a different workspace before any transport call', async () => {
      const from = { workspaceId: 'team', actorId: 'owner' },
        other = { workspaceId: 'account:copy', actorId: 'copy' };
      await changeConnection(
        from,
        { action: 'save', model, revision: 0, key: mockValue, confirmed: true },
        neverFetch,
      );
      const [pin] = await modelConnections(from.workspaceId, false);
      await db.$executeRaw`INSERT INTO workbench_model_connections (workspace_id,id,model_id,protocol,wire_model,sealed_key,state,updated_by)
      SELECT ${other.workspaceId},id,model_id,protocol,wire_model,sealed_key,'verified','copy' FROM workbench_model_connections WHERE workspace_id='team'`;
      const transport = vi.fn(neverFetch);
      await expect(drain(makeBoundProvider(other, model, pin, transport))).rejects.toMatchObject({
        status: 503,
      });
      expect(transport).not.toHaveBeenCalled();
    });
  },
);
