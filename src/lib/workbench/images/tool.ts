import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PiAgentTool } from '@/lib/agent/types';
import { recheckWorkbenchActor, WorkbenchProblem } from '@/lib/workbench/access';
import { listReferences } from './assets';
import { planHref, planInput } from './contracts';
import { createPlan, listPlans } from './plans';

const input = z.union([z.strictObject({ kind: z.literal('sources') }), planInput]);

export function makeImagePlanTool(workspaceId: string, actorId: string, budgetOperationId?: string): PiAgentTool {
  const scope = { workspaceId, actorId };
  return {
    name: 'prepare_product_image',
    description:
      '列出本人的商品图材料或创建待确认方案。仅选择用户指定的参考图或历史版本，将返回的 confirmationUrl 交给用户打开核价并确认。',
    effect: 'workspace_write',
    idempotency: 'operation_key',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: ['sources', 'generate', 'revise'] },
        purpose: { type: 'string', enum: ['listing', 'detail', 'scene'] },
        referenceIds: { type: 'array', minItems: 0, maxItems: 4, items: { type: 'string', format: 'uuid' } },
        parentId: { type: 'string', format: 'uuid' },
        instructions: { type: 'string', maxLength: 1000 },
      },
    },
    parseInput: (value) => input.parse(value),
    async execute(value, context) {
      try {
        const spec = input.parse(value);
        context.signal.throwIfAborted();
        await recheckWorkbenchActor(workspaceId, actorId, spec.kind === 'sources' ? 'read' : 'edit');
        if (spec.kind === 'sources') {
          const [references, history] = await Promise.all([listReferences(scope), listPlans(scope)]);
          return {
            ok: true,
            data: {
              workspaceUrl: planHref(workspaceId),
              references,
              recentVersions: history.plans
                .filter((p) => p.state === 'complete')
                .map((p) => ({ id: p.id, version: p.version, purpose: p.purpose })),
            },
          };
        }
        const toolKey = createHash('sha256').update(context.operationId).digest('hex');
        const plan = await createPlan(scope, spec, undefined, toolKey, budgetOperationId);
        return {
          ok: true,
          data: {
            planId: plan.id,
            state: plan.state,
            currency: 'CNY',
            estimateCents: plan.estimateCents,
            capCents: plan.capCents,
            budgetMode: plan.provider === 'openai-images' ? 'local_reservation' : 'gateway_charge_ceiling',
            confirmationUrl: planHref(workspaceId, plan.id),
          },
        };
      } catch (e) {
        return {
          ok: false,
          error: {
            code: 'IMAGE_PLAN_UNAVAILABLE',
            message: e instanceof WorkbenchProblem ? e.message : '未能准备商品图方案，请核对所选材料。',
          },
        };
      }
    },
  };
}
