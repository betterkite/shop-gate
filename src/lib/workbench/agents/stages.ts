import type { AgentDefinition, AgentStage } from './contracts';
import { limits } from './contracts';

export interface StageRoute {
  stage: AgentStage;
  model: AgentDefinition['model'];
  fallback?: AgentDefinition['model'];
  retries: number;
  temperature?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
  maxTurns: number;
}

export function stageRoutes(definition: AgentDefinition): StageRoute[] {
  const { planning, execution, acceptance } = definition.stages ?? {};
  const routes: StageRoute[] = [];
  if (planning) routes.push({ retries: 0, ...planning, stage: 'planning', maxTurns: 1 });
  routes.push({
    retries: 0,
    ...execution,
    stage: 'execution',
    model: definition.model,
    maxTurns: definition.maxTurns - Number(Boolean(planning)) - Number(Boolean(acceptance)),
  });
  if (acceptance) routes.push({ retries: 0, ...acceptance, stage: 'acceptance', maxTurns: 1 });
  return routes;
}

export function tokenBudget(definition: AgentDefinition) {
  return definition.budget ?? { inputTokens: limits.inputTokens, outputTokens: limits.outputTokens };
}
