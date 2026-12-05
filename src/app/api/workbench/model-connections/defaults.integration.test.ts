import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { getAuthSession } from '@/lib/auth/access';
import { DEEPSEEK_MODEL_ID, LOCAL_QWEN_MODEL_ID } from '@/lib/constants/models';
import { POST as createDraft } from '@/app/api/workbench/agents/route';
import { GET as readSettings, POST as writeSettings } from '@/app/api/workbench/model-connections/route';
import { configurationSnapshot } from '@/lib/workbench/agents/configuration';
import { publishAgent, resolveAgentRelease } from '@/lib/workbench/agents/registry';
import { createPlan, getPlan } from '@/lib/workbench/images/plans';
import { imageExecutor } from '@/lib/workbench/images/execution';
import { openAIImages } from '@/lib/workbench/images/openai';
import { imageCredential } from '@/lib/workbench/images/settings';
import { changeConnection, modelConnections } from '@/lib/workbench/model-connections/store';
import { defaultsView, newAgentDefaults, saveDefaults } from '@/lib/workbench/model-defaults/store';
import type { ImageChoice, WorkspaceDefaults } from '@/lib/workbench/model-defaults/contracts';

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
vi.mock('@/lib/auth/access', () => ({ getAuthSession: vi.fn() }));

const blank: WorkspaceDefaults = { revision: 0, compression: 'off', text: null, image: null };
const primary = { actorId: 'owner-a', workspaceId: 'shop-a' };
const other = { actorId: 'owner-b', workspaceId: 'shop-b' };
const model = 'openai-responses:fixture-model' as const;
const fakeValue = 'fixture-marker-never-a-production-key';
const high: ImageChoice = {
  provider: 'openai-images',
  binding: 'TEAM_A',
  model: 'gpt-image-1',
  quality: 'high',
};
const offer = { model: high.model, quality: high.quality, estimateCents: 41, capCents: 49 };
const quote = {
  kind: 'generate' as const,
  purpose: 'listing' as const,
  referenceIds: [],
  instructions: '样品',
};
const draft = {
  name: '工作区助手',
  purpose: '核对材料',
  prompt: '依据材料答复',
  maxTurns: 2,
  capabilities: [],
};

function request(path: string, workspace: string, body?: unknown, query = '') {
  return new Request(
    'http://studio.invalid/api/workbench/' +
      path +
      '?' +
      new URLSearchParams({ workspace_id: workspace }) +
      query,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
}
async function signIn(actorId: string) {
  const user = await db.authUser.findUniqueOrThrow({ where: { id: actorId } });
  const session = await db.authSession.create({
    data: {
      id: randomUUID(),
      userId: actorId,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    },
  });
  vi.mocked(getAuthSession).mockResolvedValue({ user, session });
}

describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'workspace model defaults and frozen image quotes',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase('product');
      db = new PrismaClient({ datasourceUrl: cluster.url });
      const profile = await db.permissionProfile.create({
        data: {
          key: 'defaults-fixture',
          name: '工作区模型',
          grants: {
            create: [
              'workbench.read',
              'workbench.edit',
              'workbench.run',
              'agent.run',
              'project.read',
              'project.update',
            ].map((permissionKey) => ({ permissionKey })),
          },
        },
      });
      for (const id of ['owner-a', 'owner-b', 'editor', 'outside-admin']) {
        await db.authUser.create({
          data: {
            id,
            email: id + '@example.invalid',
            name: id,
            role: id === 'outside-admin' ? 'admin' : 'member',
            permissionProfileId: profile.id,
          },
        });
      }
      await db.project.create({
        data: {
          id: primary.workspaceId,
          ownerId: primary.actorId,
          name: '一组',
          memberships: { create: { userId: 'editor', role: 'editor' } },
        },
      });
      await db.project.create({ data: { id: other.workspaceId, ownerId: other.actorId, name: '二组' } });
    }, 60_000);
    beforeEach(async () => {
      // Only this fixture's disposable database is reachable through the injected client.
      await db.$executeRaw`DELETE FROM workbench_workspace_model_defaults`;
      vi.stubEnv('SHOPGATE_AUTH_MODE', 'local');
      vi.stubEnv('SHOPGATE_LLM_AGENT_ENABLED', 'true');
      vi.stubEnv('SHOPGATE_WORKBENCH_OPENAI_RESPONSES_MODELS', 'fixture-model');
      vi.stubEnv('SHOPGATE_IMAGE_BINDINGS', '{"shop-a":"TEAM_A","shop-b":"TEAM_B"}');
      for (const binding of ['TEAM_A', 'TEAM_B']) {
        for (const [key, value] of Object.entries({
          SERVICE: 'openai-images',
          MODEL: 'gpt-image-1-mini',
          ESTIMATE_CENTS: '9',
          MAX_CENTS: '15',
          WORKSPACE_MONTH_CENTS: '10000',
          USER_MONTH_CENTS: '10000',
          SERVICE_TOKEN: fakeValue + binding,
        }))
          vi.stubEnv('SHOPGATE_IMAGE_' + binding + '_' + key, value);
      }
      vi.stubEnv('SHOPGATE_IMAGE_TEAM_A_OPTIONS', JSON.stringify([offer]));
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          throw Error('Unexpected network dispatch in offline fixture');
        }),
      );
      await signIn(primary.actorId);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
    });

    it('freezes the verified connection and compression in new releases and preserves explicit overrides', async () => {
      vi.stubEnv('ENCRYPTION_KEY', '71'.repeat(32));
      await changeConnection(primary, {
        action: 'save',
        model,
        revision: 0,
        key: fakeValue,
        confirmed: true,
      });
      const [saved] = await modelConnections(primary.workspaceId, false);
      const pin = { id: saved.id, model, revision: saved.revision };
      await expect(saveDefaults(primary, { ...blank, text: pin })).rejects.toMatchObject({ status: 409 });
      await changeConnection(primary, { action: 'verify', id: pin.id, revision: pin.revision }, async () =>
        Response.json({ id: 'fixture-model' }),
      );
      const proposed = { ...blank, text: pin, compression: 'early' as const };
      const response = await writeSettings(
        request('model-connections', primary.workspaceId, proposed, '&defaults=1'),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ...proposed, revision: 1 });
      const view = await readSettings(
        request('model-connections', primary.workspaceId, undefined, '&defaults=1'),
      );
      expect(view.status).toBe(200);
      const panelProps = await view.json();
      expect(panelProps.current.text).toEqual(pin);
      expect(JSON.stringify(panelProps)).not.toContain(fakeValue);
      const audit = await db.$queryRaw<{ record: Record<string, unknown> }[]>`SELECT to_jsonb(d) AS record
      FROM workbench_workspace_model_defaults d WHERE workspace_id=${primary.workspaceId}`;
      expect(audit[0].record).toMatchObject({ updated_by: primary.actorId, revision: 1, text_choice: pin });
      expect(JSON.stringify(audit)).not.toContain(fakeValue);

      const r = await createDraft(request('agents', primary.workspaceId, draft));
      expect(r.status).toBe(200);
      const { agent } = await r.json();
      const published = await publishAgent(primary, agent.id, agent.revision);
      const snapshot = configurationSnapshot(published.definition);
      expect(snapshot.definition).toMatchObject({ model, compression: 'early', modelConnections: [pin] });
      expect(JSON.stringify(snapshot)).not.toContain(fakeValue);
      const override = await createDraft(
        request('agents', primary.workspaceId, { ...draft, model: DEEPSEEK_MODEL_ID, compression: 'off' }),
      );
      expect(override.status).toBe(200);
      const overridden = (await override.json()).agent.definition;
      expect(overridden.model).toBe(DEEPSEEK_MODEL_ID);
      expect(overridden).not.toHaveProperty('modelConnections');

      await expect(saveDefaults(other, proposed)).rejects.toMatchObject({ status: 409 });
      await saveDefaults(other, { ...blank, text: { model: LOCAL_QWEN_MODEL_ID } });
      expect(await newAgentDefaults(other)).toEqual({ model: LOCAL_QWEN_MODEL_ID });
      await changeConnection(primary, { action: 'disable', id: pin.id, revision: pin.revision });
      await expect(newAgentDefaults(primary)).rejects.toMatchObject({ status: 409 });
      await saveDefaults(primary, { ...blank, revision: 1, text: { model: DEEPSEEK_MODEL_ID } });
      expect((await newAgentDefaults(primary)).model).toBe(DEEPSEEK_MODEL_ID);
      expect(
        configurationSnapshot((await resolveAgentRelease(primary.workspaceId, agent.id, 1)).definition),
      ).toEqual(snapshot);
    });

    it('requires the actual workspace owner, rejects caller-invented routes and permits only one concurrent save', async () => {
      for (const id of ['editor', 'outside-admin', 'owner-b']) {
        await signIn(id);
        const r = await writeSettings(
          request('model-connections', primary.workspaceId, blank, '&defaults=1'),
        );
        expect([403, 404]).toContain(r.status);
      }
      await signIn(primary.actorId);
      await expect(saveDefaults(other, { ...blank, image: high })).rejects.toMatchObject({ status: 409 });
      await expect(
        saveDefaults(primary, { ...blank, text: { model: 'openai-responses:unlisted' } }),
      ).rejects.toMatchObject({ status: 409 });
      const bad = await writeSettings(
        request(
          'model-connections',
          primary.workspaceId,
          { ...blank, image: { ...high, capCents: 1, key: fakeValue } },
          '&defaults=1',
        ),
      );
      expect(bad.status).toBe(422);
      expect(await bad.text()).not.toContain(fakeValue);
      const updates = await Promise.allSettled([
        saveDefaults(primary, blank),
        saveDefaults(primary, { ...blank, image: high }),
      ]);
      expect(updates.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      expect(updates.find((x) => x.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
      expect((await defaultsView(other)).current).toEqual(blank);
    });

    it('confirms only the original priced offer and records its actual JSON request after defaults change', async () => {
      await saveDefaults(primary, { ...blank, image: high });
      const first = await createPlan(primary, quote);
      await saveDefaults(primary, { ...blank, revision: 1 });
      expect(await createPlan(primary, quote)).toMatchObject({
        model: 'gpt-image-1-mini',
        quality: 'low',
        estimateCents: 9,
        capCents: 15,
      });
      expect(await createPlan(other, quote)).toMatchObject({ model: 'gpt-image-1-mini', quality: 'low' });
      await expect(getPlan(other, first.id)).rejects.toMatchObject({ status: 404 });
      const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#fff' } })
        .png()
        .toBuffer();
      const transport = vi.fn<typeof fetch>(async () =>
        Response.json({ data: [{ b64_json: png.toString('base64') }] }),
      );
      const execution = imageExecutor(undefined, (cfg) => openAIImages(imageCredential(cfg), transport));
      await expect(
        execution.confirm(primary, first.id, { confirmed: true, capCents: 15 }),
      ).rejects.toMatchObject({ status: 409 });
      vi.stubEnv('SHOPGATE_IMAGE_TEAM_A_OPTIONS', '[]');
      await expect(
        execution.confirm(primary, first.id, { confirmed: true, capCents: 49 }),
      ).rejects.toMatchObject({ status: 409 });
      vi.stubEnv('SHOPGATE_IMAGE_TEAM_A_OPTIONS', JSON.stringify([{ ...offer, estimateCents: 39 }]));
      await expect(
        execution.confirm(primary, first.id, { confirmed: true, capCents: 49 }),
      ).rejects.toMatchObject({ status: 409 });
      expect(transport).not.toHaveBeenCalled();
      vi.stubEnv('SHOPGATE_IMAGE_TEAM_A_OPTIONS', JSON.stringify([offer]));
      const result = await execution.confirm(primary, first.id, { confirmed: true, capCents: 49 });
      expect(result).toMatchObject({
        id: first.id,
        state: 'complete',
        model: high.model,
        quality: high.quality,
        defaultsRevision: 1,
        estimateCents: 41,
        capCents: 49,
      });
      expect(transport).toHaveBeenCalledTimes(1);
      const [, init] = transport.mock.calls[0];
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: high.model,
        quality: 'high',
        size: '1024x1024',
        output_format: 'png',
        n: 1,
      });
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + fakeValue + 'TEAM_A');
      await expect(
        db.$executeRaw`UPDATE workbench_image_plans SET image_quality='low' WHERE id=${first.id}`,
      ).rejects.toThrow();
      expect(JSON.stringify(result)).not.toContain(fakeValue);
      expect(JSON.stringify(await defaultsView(primary))).not.toContain(fakeValue);
      expect(await execution.confirm(primary, first.id, { confirmed: true, capCents: 49 })).toEqual(result);
      expect(transport).toHaveBeenCalledTimes(1);
    });
  },
);
