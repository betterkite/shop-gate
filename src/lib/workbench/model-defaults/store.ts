import { prisma } from '@/lib/db/client';
import { WorkbenchProblem } from '@/lib/workbench/access';
import type { AgentDefinition, AgentScope } from '@/lib/workbench/agents/contracts';
import { validateModelPins } from '@/lib/workbench/model-connections/runtime';
import { modelServiceOptions } from '@/lib/workbench/model-connections/profile';
import {
  modelConnections,
  requireConnectionActor,
  requireManager,
} from '@/lib/workbench/model-connections/store';
import { imageOffers, imageOfferSettings, selectImageOffer } from '@/lib/workbench/images/settings';
import { defaultsSchema, type DefaultsView, type TextChoice, type WorkspaceDefaults } from './contracts';

const empty: WorkspaceDefaults = { revision: 0, text: null, compression: 'off', image: null };
const staleModel = () =>
  new WorkbenchProblem(409, '默认文本模型或连接已失效，请在工作区模型设置中重新选择。');

async function readDefaults(workspaceId: string): Promise<WorkspaceDefaults> {
  const [row] = await prisma.$queryRaw<WorkspaceDefaults[]>`SELECT revision, text_choice AS text,
    compression, image_choice AS image FROM workbench_workspace_model_defaults WHERE workspace_id=${workspaceId}`;
  return row ? defaultsSchema.parse(row) : { ...empty };
}

async function textOptions(workspaceId: string): Promise<DefaultsView['textOptions']> {
  const deployed = modelServiceOptions();
  const verified = await modelConnections(workspaceId, true);
  return [
    ...deployed.map(({ id, name }) => ({ value: { model: id }, label: name + ' · 部署连接' })),
    ...verified.map(({ id, model, revision, wireModel }) => ({
      value: { model, id, revision },
      label: wireModel + ' · 空间连接 r' + revision,
    })),
  ];
}

async function checkText(workspaceId: string, choice: TextChoice) {
  if (!modelServiceOptions().some((option) => option.id === choice.model)) throw staleModel();
  if ('id' in choice) await validateModelPins(workspaceId, [choice]);
}

export async function defaultsView(scope: AgentScope): Promise<DefaultsView> {
  await requireManager(scope);
  const [current, choices] = await Promise.all([
    readDefaults(scope.workspaceId),
    textOptions(scope.workspaceId),
  ]);
  try {
    return {
      current,
      textOptions: choices,
      imageOptions: imageOffers(imageOfferSettings(scope.workspaceId)),
    };
  } catch (error) {
    if (!(error instanceof WorkbenchProblem) || error.status !== 503) throw error;
    return { current, textOptions: choices, imageOptions: [], imageStatus: error.message };
  }
}

export async function saveDefaults(scope: AgentScope, input: unknown): Promise<WorkspaceDefaults> {
  await requireManager(scope);
  const next = defaultsSchema.parse(input);
  if (next.revision === 2147483647) throw new WorkbenchProblem(409, '配置版本已达上限。');
  if (next.text) await checkText(scope.workspaceId, next.text);
  if (next.image) selectImageOffer(imageOfferSettings(scope.workspaceId), next.image);
  const text = next.text && JSON.stringify(next.text);
  const image = next.image && JSON.stringify(next.image);
  const count =
    next.revision === 0
      ? await prisma.$executeRaw`INSERT INTO workbench_workspace_model_defaults
      (workspace_id,revision,text_choice,compression,image_choice,updated_by)
      VALUES (${scope.workspaceId},1,${text}::jsonb,${next.compression},${image}::jsonb,${scope.actorId})
      ON CONFLICT (workspace_id) DO NOTHING`
      : await prisma.$executeRaw`UPDATE workbench_workspace_model_defaults SET revision=revision+1,
      text_choice=${text}::jsonb,compression=${next.compression},image_choice=${image}::jsonb,
      updated_by=${scope.actorId},updated_at=CURRENT_TIMESTAMP
      WHERE workspace_id=${scope.workspaceId} AND revision=${next.revision}`;
  if (count !== 1) throw new WorkbenchProblem(409, '工作区默认配置已更新，请刷新后再保存。');
  return { ...next, revision: next.revision + 1 };
}

export async function newAgentDefaults(
  scope: AgentScope,
): Promise<Partial<Pick<AgentDefinition, 'model' | 'compression' | 'modelConnections'>>> {
  await requireConnectionActor(scope, 'read');
  const { text, compression } = await readDefaults(scope.workspaceId);
  if (text) await checkText(scope.workspaceId, text);
  return {
    ...(compression !== 'off' && { compression }),
    ...(text && { model: text.model }),
    ...(text && 'id' in text && { modelConnections: [text] }),
  };
}

export async function newImageSettings(scope: AgentScope) {
  await requireConnectionActor(scope, 'read');
  const deployment = imageOfferSettings(scope.workspaceId);
  const { image, revision } = await readDefaults(scope.workspaceId);
  return { ...(image ? selectImageOffer(deployment, image) : deployment), defaultsRevision: revision };
}
