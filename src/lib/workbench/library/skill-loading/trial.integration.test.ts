import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openWorkbenchDatabase } from '../../../../../scripts/checks/isolated-postgres.mjs';
import { PI_AGENT_DEFAULT_MODEL } from '@/lib/constants/models';
import type { AgentDefinition } from '@/lib/workbench/agents/contracts';
import { createAgent, publishAgent } from '@/lib/workbench/agents/registry';
import { createAgentExecutor } from '@/lib/workbench/agents/runtime';
import { OpenAICompatibleProvider } from '@/lib/agent/providers/openai-compatible';
import { createEvaluationWorker } from '@/lib/workbench/evaluations/runtime';
import { enqueueEvaluation, getReport, listRuns, saveSuite } from '@/lib/workbench/evaluations/store';
import { getLibraryDetail } from '../runtime';
import { fixtureArchive } from './archive.fixture';
import { registerCandidate, listCandidates } from './candidates';
import { loadPublishedSkills, loadSkillInstructions, validateAttachments } from './runtime';
import type { SkillPin } from './contracts';

let db: PrismaClient;
let canEdit = true;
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
vi.mock('@/lib/workbench/access', async (load) => {
  const access = await load<typeof import('@/lib/workbench/access')>();
  return {
    ...access,
    recheckWorkbenchActor: async (_w: string, _a: string, mode: string) => {
      if (mode === 'edit' && !canEdit) throw new access.WorkbenchProblem(403, '无编辑权限');
    },
  };
});
describe.runIf(process.env.SHOPGATE_LIBRARY_TEST_POSTGRES === '1')(
  'private candidate A/B on the evaluation worker',
  () => {
    let cluster: Awaited<ReturnType<typeof openWorkbenchDatabase>>;
    const scope = { workspaceId: 'account:alice', actorId: 'alice' };
    const other = { ...scope, actorId: 'bob' };
    let pin: SkillPin;
    beforeAll(async () => {
      cluster = await openWorkbenchDatabase(
        [
          '20261204010100_workbench_agents',
          '20261204010800_workbench_evaluations',
          '20261205213104_workbench_skill_trials_and_model_connections',
        ],
        { legacy: true },
      );
      db = new PrismaClient({ datasourceUrl: cluster.url });
      for (const id of [scope.actorId, other.actorId]) {
        await db.authUser.create({ data: { id, name: id, email: id + '@example.invalid' } });
      }
      const published = await getLibraryDetail(scope.workspaceId, 'skill-commerce-metrics', false, 1002000);
      pin = { id: published.id, version: published.version, digest: published.packageSha256! };
    }, 60_000);
    afterAll(async () => {
      await db?.$disconnect();
      await cluster?.close();
    });

    it('loads a pinned published package and replaces only the candidate arm on the same case and frozen release', async () => {
      const archive = fixtureArchive([{ path: 'commerce-metrics/SKILL.md', text: 'candidate-only-marker' }]);
      const candidate = await registerCandidate(scope, archive);
      expect(await registerCandidate(scope, archive)).toEqual(candidate);
      expect(await listCandidates(other, 0)).toMatchObject({ items: [] });
      expect(await listCandidates({ ...scope, workspaceId: 'other' }, 0)).toMatchObject({ items: [] });
      const definition: AgentDefinition = {
        name: 'fixture assistant',
        purpose: 'fixture purpose',
        prompt: 'use the selected instructions',
        model: PI_AGENT_DEFAULT_MODEL,
        maxTurns: 1,
        capabilities: ['search_library', 'search_context'],
        skills: [pin],
      };
      const draft = await createAgent(scope, definition);
      await publishAgent(scope, draft.id, 1);
      const suite = await saveSuite(scope.workspaceId, {
        name: 'fixture suite',
        agentId: draft.id,
        baselineVersion: 1,
        cases: [
          {
            title: 'same case',
            instruction: 'compare',
            context: 'fixture context',
            checks: [{ kind: 'equals', value: 'candidate' }],
          },
        ],
      });
      const input = {
        requestKey: randomUUID(),
        revision: 1,
        candidateVersion: null,
        skillCandidateId: candidate.id,
      };
      await expect(enqueueEvaluation(other, suite.id, input)).rejects.toMatchObject({ status: 404 });
      const run = await enqueueEvaluation(scope, suite.id, input);
      expect(await enqueueEvaluation(scope, suite.id, input)).toMatchObject({ id: run.id });
      expect(run.snapshot.releases.map((r) => r.version)).toEqual([1, 1]);
      expect(run.snapshot.skillTrial).toEqual(candidate);
      const seen: string[] = [];
      const execute = createAgentExecutor(
        () =>
          new OpenAICompatibleProvider({
            apiKey: 'offline-fixture',
            maxRetries: 0,
            fetchImpl: async (_url, init) => {
              const body = JSON.parse(String(init?.body));
              const toolNames = (body.tools ?? []).map(
                (tool: { function: { name: string } }) => tool.function.name,
              );
              expect(toolNames).toContain('search_context');
              expect(toolNames).not.toContain('search_library');
              const messages = body.messages as { role: string; content: string }[];
              const sample = messages.find((m) => m.role === 'user' && m.content.includes('fixture context'));
              expect(sample?.content).toContain('compare');
              const instructions =
                messages.find((m) => m.role === 'user' && m.content.includes('已选择的技能说明'))?.content ??
                '';
              seen.push(instructions);
              const text = instructions.includes('candidate-only-marker') ? 'candidate' : 'baseline';
              const chunk = {
                id: 'offline-' + seen.length,
                model: body.model,
                choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
              };
              return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
                headers: { 'content-type': 'text/event-stream' },
              });
            },
          }),
      );
      const tick = createEvaluationWorker(execute, run.id);
      expect(await tick()).toBe(1);
      expect(await tick()).toBe(1);
      expect(await tick()).toBe(0);
      expect(seen[0]).toContain(pin.digest);
      expect(seen[1]).toContain(candidate.digest);
      expect(seen[1]).not.toContain(pin.digest);
      const report = await getReport(scope.workspaceId, suite.id, run.id, scope.actorId);
      expect(report.cells.map((c) => c.score)).toEqual([0, 100]);
      expect(report.differences[0]).toMatchObject({ scoreDelta: 100 });
      expect((await listRuns(scope.workspaceId, suite.id, 0, other.actorId)).items).toEqual([]);
      await expect(getReport(scope.workspaceId, suite.id, run.id, other.actorId)).rejects.toMatchObject({
        status: 404,
      });
      await expect(getReport('other', suite.id, run.id, scope.actorId)).rejects.toMatchObject({
        status: 404,
      });
      await expect(
        loadSkillInstructions(
          { ...scope, agentId: draft.id, version: 1, operationId: 'evaluation:' + run.id + ':1' },
          [],
          { runId: run.id, ordinal: 1 },
        ),
      ).rejects.toMatchObject({ status: 403 });
      const queued = await enqueueEvaluation(scope, suite.id, { ...input, requestKey: randomUUID() });
      const forbidden = vi.fn(async () => ({ text: 'must not dispatch' }));
      const revokedTick = createEvaluationWorker(forbidden, queued.id);
      canEdit = false;
      try {
        expect(await revokedTick()).toBe(1);
        expect(await revokedTick()).toBe(1);
        expect(forbidden).not.toHaveBeenCalled();
        await expect(getReport(scope.workspaceId, suite.id, run.id, scope.actorId)).rejects.toMatchObject({
          status: 403,
        });
        await expect(registerCandidate(scope, archive)).rejects.toMatchObject({ status: 403 });
      } finally {
        canEdit = true;
      }
      await expect(
        db.$executeRaw`UPDATE workbench_skill_candidates SET instructions='different' WHERE id=${candidate.id}`,
      ).rejects.toThrow(/immutable/);
    });

    it('loads the verified built-in image Skill only with its explicit capability', async () => {
      const item = await getLibraryDetail(scope.workspaceId, 'skill-commerce-product-images', false, 1000000);
      const pinned = { id: item.id, version: item.version, digest: item.packageSha256! };
      await expect(loadPublishedSkills(scope, [pinned], false)).resolves.toEqual({ instructions: '', skills: [] });
      const enabled = await loadPublishedSkills(scope, [pinned], true);
      expect(enabled.skills).toEqual([{ ...pinned, skillId: 'commerce-product-images', versionLabel: '1.0.0' }]);
      expect(enabled.instructions).toContain('prepare_product_image');
    });

    it('rejects tampered pins and keeps old releases with no selections empty', async () => {
      await expect(loadSkillInstructions(scope)).resolves.toBe('');
      await expect(loadPublishedSkills(scope)).resolves.toEqual({ instructions: '', skills: [] });
      await expect(loadPublishedSkills(scope, [{ ...pin, digest: '0'.repeat(64) }])).rejects.toMatchObject({
        status: 409,
      });
      await expect(
        validateAttachments(scope.workspaceId, {
          model: PI_AGENT_DEFAULT_MODEL,
          skills: [{ ...pin, digest: '0'.repeat(64) }],
        }),
      ).rejects.toMatchObject({ status: 409 });
    });
  },
);
